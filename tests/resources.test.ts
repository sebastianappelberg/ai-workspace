import test from "node:test";
import assert from "node:assert/strict";
import {
  createSessionActivity,
  defaultLowMemoryWatermark,
  defaultMaxLowMemoryWatermarkBytes,
  evictUnderMemoryPressure,
  hostResources,
  memoryDeficitBytes,
  orderByMemoryPressure,
  parseBytes,
  parseMemoryWatermark,
  runMemoryMaintenance,
  sessionResources,
} from "../server/resources.ts";

test("docker stats rows are grouped by session and role", () => {
  const a = "a".repeat(64),
    b = "b".repeat(64),
    c = "c".repeat(64),
    gone = "d".repeat(64);
  const listed = [
    `${a}\tworkbench-s1-runtime\ts1\t`,
    `${b}\tworkbench-s1-db\ts1\t`,
    `${c}\tworkbench-exec-e1\ts1\tagent`,
    `${gone}\tworkbench-s2-runtime\ts2\t`,
  ].join("\n");
  const stats = [
    JSON.stringify({ ID: a, CPUPerc: "12.5%", MemUsage: "512MiB / 2GiB" }),
    JSON.stringify({
      ID: b.slice(0, 12),
      CPUPerc: "0.25%",
      MemUsage: "64MiB / 1GiB",
    }),
    JSON.stringify({ ID: c, CPUPerc: "80%", MemUsage: "1.5GiB / 2GiB" }),
    "Error response from daemon: No such container",
  ].join("\n");
  const [s1, ...others] = sessionResources(listed, stats);
  assert.equal(others.length, 0);
  assert.equal(s1.sessionId, "s1");
  assert.equal(s1.cpuPercent, 92.75);
  assert.equal(s1.memoryBytes, (512 + 64 + 1536) * 1024 ** 2);
  assert.deepEqual(
    s1.containers.map((x) => x.role),
    ["runtime", "service:db", "agent"],
  );
  assert.equal(s1.containers[0].memoryLimitBytes, 2 * 1024 ** 3);
});
test("memory sizes in docker's binary and decimal units", () => {
  assert.equal(parseBytes("1.5GiB"), 1.5 * 1024 ** 3);
  assert.equal(parseBytes("200kB"), 200_000);
  assert.equal(parseBytes(" 0B "), 0);
  assert.equal(parseBytes("--"), undefined);
});
test("host figures report CPUs and available memory", () => {
  const host = hostResources();
  assert.ok(host.cpus > 0);
  assert.equal(host.load.length, 3);
  assert.ok(host.memoryAvailableBytes > 0);
  assert.ok(host.memoryAvailableBytes <= host.memoryTotalBytes);
});

test("low-memory watermark defaults scale with host memory and parse overrides", () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  assert.equal(defaultLowMemoryWatermark(0), 0);
  assert.equal(defaultLowMemoryWatermark(-1), 0);
  assert.equal(defaultLowMemoryWatermark(Number.NaN), 0);
  assert.equal(defaultLowMemoryWatermark(4 * GiB), Math.floor(4 * GiB * 0.2));
  assert.equal(
    defaultLowMemoryWatermark(8 * GiB),
    defaultMaxLowMemoryWatermarkBytes,
  );
  assert.equal(
    defaultLowMemoryWatermark(32 * GiB),
    defaultMaxLowMemoryWatermarkBytes,
  );

  assert.equal(parseMemoryWatermark(undefined), undefined);
  assert.equal(parseMemoryWatermark("off"), 0);
  assert.equal(parseMemoryWatermark("1536m"), 1536 * MiB);
  assert.equal(parseMemoryWatermark("1536MiB"), 1536 * MiB);
  assert.equal(parseMemoryWatermark("2g"), 2 * GiB);
  assert.equal(parseMemoryWatermark("2GiB"), 2 * GiB);
  assert.equal(parseMemoryWatermark("500MB"), 500 * 1e6);
  assert.equal(parseMemoryWatermark("2GB"), 2 * 1e9);

  for (const bad of ["", "0m", "200", "2 g", "2GB --flag", "-1g", "1.5g"])
    assert.throws(
      () => parseMemoryWatermark(bad),
      /MEMORY_LOW_WATERMARK must be/,
    );

  assert.equal(
    memoryDeficitBytes({
      memoryTotalBytes: 8 * GiB,
      memoryAvailableBytes: 2 * GiB,
    }),
    0,
  );
  assert.equal(
    memoryDeficitBytes({
      memoryTotalBytes: 8 * GiB,
      memoryAvailableBytes: 1 * GiB,
    }),
    0.5 * GiB,
  );
  assert.equal(
    memoryDeficitBytes(
      { memoryTotalBytes: 8 * GiB, memoryAvailableBytes: 1 * GiB },
      0,
    ),
    0,
  );
  assert.equal(
    memoryDeficitBytes(
      { memoryTotalBytes: 8 * GiB, memoryAvailableBytes: 1 * GiB },
      2 * GiB,
    ),
    1 * GiB,
  );
});

test("memory-pressure ordering prefers heaviest sessions and falls back to LRU", () => {
  const ordered = orderByMemoryPressure(
    [
      { id: "recent-missing", lastUsedAt: "2026-12-25T12:00:00Z" },
      { id: "old-missing", lastUsedAt: "2026-12-25T10:00:00Z" },
      { id: "medium", lastUsedAt: "2026-12-25T11:30:00Z" },
      { id: "heavy", lastUsedAt: "2026-12-25T12:30:00Z" },
      { id: "tie-older", lastUsedAt: "2026-12-25T09:00:00Z" },
      { id: "tie-newer", lastUsedAt: "2026-12-25T11:00:00Z" },
    ],
    [
      { sessionId: "medium", memoryBytes: 400 },
      { sessionId: "heavy", memoryBytes: 900 },
      { sessionId: "tie-older", memoryBytes: 400 },
      { sessionId: "tie-newer", memoryBytes: 400 },
    ],
  );
  assert.deepEqual(
    ordered.map((x) => x.id),
    [
      "heavy",
      "tie-older",
      "tie-newer",
      "medium",
      "old-missing",
      "recent-missing",
    ],
  );
});

test("evictUnderMemoryPressure respects watermarks, skips ineligible/failed sessions, and stops once recovered", async () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const total = 8 * GiB; // default watermark = 1.5 GiB

  // Above watermark: no-op.
  const none: string[] = [];
  assert.deepEqual(
    await evictUnderMemoryPressure({
      candidates: [{ id: "a", lastUsedAt: "2026-12-25T10:00:00Z" }],
      sessions: [{ sessionId: "a", memoryBytes: 512 * MiB }],
      host: () => ({ memoryTotalBytes: total, memoryAvailableBytes: 2 * GiB }),
      evict: async (c) => {
        none.push(c.id);
        return true;
      },
    }),
    [],
  );
  assert.deepEqual(none, []);

  // Watermark disabled ("off" -> 0): no-op.
  assert.deepEqual(
    await evictUnderMemoryPressure({
      candidates: [{ id: "a", lastUsedAt: "2026-12-25T10:00:00Z" }],
      host: () => ({
        memoryTotalBytes: total,
        memoryAvailableBytes: 256 * MiB,
      }),
      watermarkBytes: 0,
      evict: async () => true,
    }),
    [],
  );

  // Deficit 600 MiB: skips busy/failed, evicts heaviest until estimated reclaimed >= deficit.
  const attempted: string[] = [];
  const evicted = await evictUnderMemoryPressure({
    candidates: [
      { id: "light", lastUsedAt: "2026-12-25T09:00:00Z" },
      { id: "busy", lastUsedAt: "2026-12-25T10:00:00Z" },
      { id: "fail", lastUsedAt: "2026-12-25T11:00:00Z" },
      { id: "heavy1", lastUsedAt: "2026-12-25T12:00:00Z" },
      { id: "heavy2", lastUsedAt: "2026-12-25T12:10:00Z" },
    ],
    sessions: [
      { sessionId: "busy", memoryBytes: 900 * MiB },
      { sessionId: "fail", memoryBytes: 800 * MiB },
      { sessionId: "heavy1", memoryBytes: 400 * MiB },
      { sessionId: "heavy2", memoryBytes: 300 * MiB },
      { sessionId: "light", memoryBytes: 100 * MiB },
    ],
    host: () => ({
      memoryTotalBytes: total,
      memoryAvailableBytes: 1536 * MiB - 600 * MiB,
    }),
    canEvict: (c) => c.id !== "busy",
    evict: async (c) => {
      attempted.push(c.id);
      return c.id !== "fail";
    },
  });
  assert.deepEqual(attempted, ["fail", "heavy1", "heavy2"]);
  assert.deepEqual(
    evicted.map((x) => x.id),
    ["heavy1", "heavy2"],
  );

  // Live host recovery stops LRU fallback even when sessions have memoryBytes 0.
  let available = 1 * GiB;
  const recovered: string[] = [];
  await evictUnderMemoryPressure({
    candidates: [
      { id: "old", lastUsedAt: "2026-12-25T09:00:00Z" },
      { id: "new", lastUsedAt: "2026-12-25T12:00:00Z" },
    ],
    host: () => ({ memoryTotalBytes: total, memoryAvailableBytes: available }),
    evict: async (c) => {
      recovered.push(c.id);
      available = 2 * GiB;
      return true;
    },
  });
  assert.deepEqual(recovered, ["old"]);

  // Stops immediately when stopping() turns true.
  let stop = false;
  const halted: string[] = [];
  await evictUnderMemoryPressure({
    candidates: [
      { id: "a", lastUsedAt: "2026-12-25T09:00:00Z" },
      { id: "b", lastUsedAt: "2026-12-25T10:00:00Z" },
    ],
    sessions: [
      { sessionId: "a", memoryBytes: 100 * MiB },
      { sessionId: "b", memoryBytes: 100 * MiB },
    ],
    host: () => ({ memoryTotalBytes: total, memoryAvailableBytes: 1 * GiB }),
    stopping: () => stop,
    evict: async (c) => {
      halted.push(c.id);
      stop = true;
      return true;
    },
  });
  assert.deepEqual(halted, ["a"]);
});

test("runMemoryMaintenance stops previews last when not under pressure", async () => {
  const GiB = 1024 ** 3;
  const events: string[] = [];
  let lists = 0;
  const result = await runMemoryMaintenance({
    listEnvironments: async () => {
      events.push(`list(${++lists})`);
      return [{ id: "s1", working: false, lastUsedAt: "2026-12-25T10:00:00Z" }];
    },
    host: () => ({ memoryTotalBytes: 8 * GiB, memoryAvailableBytes: 4 * GiB }),
    stopUnusedPreviews: async () => {
      events.push("stopUnusedPreviews");
    },
    sleepNormalIdle: async (envs) => {
      events.push("sleepNormalIdle");
      return envs.map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt }));
    },
    pressureCandidates: (envs) =>
      envs.map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt })),
    sessions: () => [{ sessionId: "s1", memoryBytes: 512 * 1024 ** 2 }],
    canEvict: () => true,
    evict: async (c) => {
      events.push(`evict(${c.id})`);
      return true;
    },
    maintainStorage: () => {
      events.push("maintainStorage");
    },
  });
  assert.deepEqual(events, [
    "list(1)",
    "sleepNormalIdle",
    "maintainStorage",
    "stopUnusedPreviews",
  ]);
  assert.equal(result.previewsStopped, false);
  assert.deepEqual(result.evicted, []);
});

test("runMemoryMaintenance refreshes environment listing after preview stops and skips newly busy sessions", async () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const events: string[] = [];
  let lists = 0;
  const activity = createSessionActivity();
  let finishMidEvictOp!: () => void;
  let midEvictOp: Promise<void> | undefined;
  const result = await runMemoryMaintenance({
    listEnvironments: async () => {
      const n = ++lists;
      events.push(`list(${n})`);
      if (n === 1) {
        return [
          {
            id: "started-during-stop",
            working: false,
            lastUsedAt: "2026-12-25T09:00:00Z",
          },
          {
            id: "started-mid-evict",
            working: false,
            lastUsedAt: "2026-12-25T10:00:00Z",
          },
          { id: "heavy", working: false, lastUsedAt: "2026-12-25T11:00:00Z" },
        ];
      }
      return [
        {
          id: "started-during-stop",
          working: true,
          lastUsedAt: "2026-12-25T09:00:00Z",
        },
        {
          id: "started-mid-evict",
          working: false,
          lastUsedAt: "2026-12-25T10:00:00Z",
        },
        { id: "heavy", working: false, lastUsedAt: "2026-12-25T11:00:00Z" },
      ];
    },
    host: () => ({
      memoryTotalBytes: 8 * GiB,
      memoryAvailableBytes: 1536 * MiB - 400 * MiB,
    }),
    stopUnusedPreviews: async () => {
      events.push("stopUnusedPreviews");
    },
    sleepNormalIdle: async (envs) => {
      events.push(
        `sleepNormalIdle(${envs
          .filter((e) => !e.working)
          .map((e) => e.id)
          .join(",")})`,
      );
      // Simulate an operation starting right before eviction checks canEvict.
      midEvictOp = activity.trackOperation(
        "started-mid-evict",
        () => new Promise<void>((resolve) => (finishMidEvictOp = resolve)),
      );
      return envs
        .filter((e) => !e.working)
        .map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt }));
    },
    pressureCandidates: (envs) =>
      envs
        .filter((e) => !e.working)
        .map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt })),
    sessions: () => [
      { sessionId: "started-during-stop", memoryBytes: 900 * MiB },
      { sessionId: "started-mid-evict", memoryBytes: 800 * MiB },
      { sessionId: "heavy", memoryBytes: 500 * MiB },
    ],
    canEvict: (c) => !activity.busy(c.id),
    evict: async (c) => {
      events.push(`evict(${c.id})`);
      return true;
    },
    maintainStorage: () => {
      events.push("maintainStorage");
    },
  });
  assert.equal(activity.busy("started-mid-evict"), true);
  assert.equal(activity.operationsCount, 1);
  finishMidEvictOp();
  await midEvictOp;
  assert.equal(activity.busy("started-mid-evict"), false);
  assert.equal(activity.operationsCount, 0);
  assert.deepEqual(events, [
    "list(1)",
    "stopUnusedPreviews",
    "list(2)",
    "sleepNormalIdle(started-mid-evict,heavy)",
    "evict(heavy)",
    "maintainStorage",
  ]);
  assert.equal(result.previewsStopped, true);
  assert.deepEqual(
    result.evicted.map((x) => x.id),
    ["heavy"],
  );
});

test("createSessionActivity keeps sessions busy across overlapping RPCs and operations including failures", async () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const activity = createSessionActivity();
  const deferred = <T = void>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  // Overlapping RPCs: stays busy until the last one settles (even if it fails).
  const rpc1 = deferred<string>();
  const rpc2 = deferred<string>();
  const pRpc1 = activity.trackRpc("s1", () => rpc1.promise);
  const pRpc2 = activity.trackRpc("s1", () => rpc2.promise);
  assert.equal(activity.busy("s1"), true);
  assert.equal(activity.busy("s2"), false);

  rpc1.resolve("ok");
  assert.equal(await pRpc1, "ok");
  assert.equal(activity.busy("s1"), true);

  const runPressure = () =>
    runMemoryMaintenance({
      listEnvironments: async () => [
        { id: "s1", lastUsedAt: "2026-12-25T10:00:00Z" },
      ],
      host: () => ({
        memoryTotalBytes: 8 * GiB,
        memoryAvailableBytes: 1536 * MiB - 400 * MiB,
      }),
      stopUnusedPreviews: async () => {},
      sleepNormalIdle: async (envs) => envs,
      pressureCandidates: (envs) => envs,
      sessions: () => [{ sessionId: "s1", memoryBytes: 500 * MiB }],
      canEvict: (c) => !activity.busy(c.id),
      evict: async () => true,
    });

  // Protected while the second RPC is still active.
  assert.deepEqual((await runPressure()).evicted, []);

  rpc2.reject(new Error("rpc failed"));
  await assert.rejects(pRpc2, /rpc failed/);
  assert.equal(activity.busy("s1"), false);
  // Once all RPCs settle, the session can be evicted again.
  assert.deepEqual(
    (await runPressure()).evicted.map((x) => x.id),
    ["s1"],
  );

  // Overlapping operations + non-session operation: tracks count and cleans up failures.
  const opNonSession = deferred();
  const op1 = deferred();
  const op2 = deferred();
  const pNon = activity.trackOperation(undefined, () => opNonSession.promise);
  const pOp1 = activity.trackOperation("s1", () => op1.promise);
  const pOp2 = activity.trackOperation("s1", () => op2.promise);
  assert.equal(activity.operationsCount, 3);
  assert.equal(activity.busy("s1"), true);
  assert.equal(activity.busy("s2"), false);

  op1.reject(new Error("op failed"));
  await assert.rejects(pOp1, /op failed/);
  assert.equal(activity.operationsCount, 2);
  assert.equal(activity.busy("s1"), true);

  op2.resolve();
  await pOp2;
  assert.equal(activity.operationsCount, 1);
  assert.equal(activity.busy("s1"), false);

  opNonSession.resolve();
  await pNon;
  assert.equal(activity.operationsCount, 0);

  // Synchronous throws clean up immediately.
  await assert.rejects(
    activity.trackOperation("s1", () => {
      throw new Error("sync op error");
    }),
    /sync op error/,
  );
  await assert.rejects(
    activity.trackRpc("s1", () => {
      throw new Error("sync rpc error");
    }),
    /sync rpc error/,
  );
  assert.equal(activity.operationsCount, 0);
  assert.equal(activity.busy("s1"), false);
});

test("runMemoryMaintenance stops previews before evicting when memory drops during normal sleeps", async () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;

  // Subcase A: preview stop relieves pressure so no idle environment is evicted.
  {
    let available = 4 * GiB;
    const events: string[] = [];
    const result = await runMemoryMaintenance({
      listEnvironments: async () => {
        events.push("list");
        return [
          { id: "heavy", working: false, lastUsedAt: "2026-12-25T11:00:00Z" },
        ];
      },
      host: () => ({
        memoryTotalBytes: 8 * GiB,
        memoryAvailableBytes: available,
      }),
      stopUnusedPreviews: async () => {
        events.push("stopUnusedPreviews");
        available = 2 * GiB;
      },
      sleepNormalIdle: async (envs) => {
        events.push("sleepNormalIdle");
        available = 1 * GiB;
        return envs.map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt }));
      },
      pressureCandidates: (envs) =>
        envs.map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt })),
      sessions: () => [{ sessionId: "heavy", memoryBytes: 500 * MiB }],
      canEvict: () => true,
      evict: async (c) => {
        events.push(`evict(${c.id})`);
        return true;
      },
      maintainStorage: () => {
        events.push("maintainStorage");
      },
    });
    assert.deepEqual(events, [
      "list",
      "sleepNormalIdle",
      "stopUnusedPreviews",
      "maintainStorage",
    ]);
    assert.equal(result.previewsStopped, true);
    assert.deepEqual(result.evicted, []);
  }

  // Subcase B: still under pressure after preview stop; refreshes listing and evicts remaining heaviest idle session.
  {
    let available = 4 * GiB;
    let lists = 0;
    const events: string[] = [];
    const result = await runMemoryMaintenance({
      listEnvironments: async () => {
        const n = ++lists;
        events.push(`list(${n})`);
        return [
          {
            id: "started-during-stop",
            working: n > 1,
            lastUsedAt: "2026-12-25T10:00:00Z",
          },
          { id: "heavy", working: false, lastUsedAt: "2026-12-25T11:00:00Z" },
        ];
      },
      host: () => ({
        memoryTotalBytes: 8 * GiB,
        memoryAvailableBytes: available,
      }),
      stopUnusedPreviews: async () => {
        events.push("stopUnusedPreviews");
      },
      sleepNormalIdle: async (envs) => {
        events.push("sleepNormalIdle");
        available = 1 * GiB;
        return envs
          .filter((e) => !e.working)
          .map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt }));
      },
      pressureCandidates: (envs) =>
        envs
          .filter((e) => !e.working)
          .map((e) => ({ id: e.id, lastUsedAt: e.lastUsedAt })),
      sessions: () => [
        { sessionId: "started-during-stop", memoryBytes: 900 * MiB },
        { sessionId: "heavy", memoryBytes: 600 * MiB },
      ],
      canEvict: () => true,
      evict: async (c) => {
        events.push(`evict(${c.id})`);
        available += c.memoryBytes;
        return true;
      },
      maintainStorage: () => {
        events.push("maintainStorage");
      },
    });
    assert.deepEqual(events, [
      "list(1)",
      "sleepNormalIdle",
      "stopUnusedPreviews",
      "list(2)",
      "evict(heavy)",
      "maintainStorage",
    ]);
    assert.equal(result.previewsStopped, true);
    assert.deepEqual(
      result.evicted.map((x) => x.id),
      ["heavy"],
    );
  }
});
