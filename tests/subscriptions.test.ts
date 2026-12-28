import test from "node:test";
import assert from "node:assert/strict";
import fs, {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  credentials,
  returnCredentials,
  recoverCredentials,
  runWithCredentials,
  type CredentialOutcome,
} from "../server/execution.ts";
import { parseProvider, preInferenceAuthFailure } from "../server/providers.ts";

function fixture(t: any) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-subscriptions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "login", "claude.json");
  mkdirSync(resolve(root, "login"));
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture",
    claudeCredentialsFile: source,
  };
  const home = resolve(root, "home");
  const target = resolve(home, ".claude", ".credentials.json");
  const auth = (name: string, expiresAt = Date.now() + 3600000) => ({
    claudeAiOauth: {
      accessToken: `fixture-access-${name}`,
      refreshToken: `fixture-refresh-${name}`,
      expiresAt,
    },
    ownerField: "preserve",
  });
  const write = (path: string, value: unknown) => {
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  write(source, auth("initial"));
  return { root, source, config, home, target, auth, write, read };
}

// Pure credential fixtures have no process; production invocations use the
// lifecycle wrapper to persist termination only after their container exits.
function supply(f: ReturnType<typeof fixture>) {
  return credentials(f.config, "claude", f.home, undefined, {
    terminated: true,
  });
}

test("a retained private login cannot override a fresh owner login with equal or shorter expiry", (t) => {
  const f = fixture(t);
  for (const shorter of [false, true]) {
    const old = f.auth("old", Date.now() + 7200000);
    const owner = f.auth(
      "owner",
      old.claudeAiOauth.expiresAt - (shorter ? 3600000 : 0),
    );
    f.write(f.target, old);
    f.write(f.source, owner);
    supply(f);
    assert.deepEqual(f.read(f.source), owner);
    assert.deepEqual(f.read(f.target), { claudeAiOauth: owner.claudeAiOauth });
    returnCredentials(f.config, "claude", f.home);
  }
});

test("a legitimate refresh can change tokens at equal expiry and preserves owner fields", (t) => {
  const f = fixture(t);
  const initial = f.read(f.source);
  supply(f);
  f.write(f.target, f.auth("refreshed", initial.claudeAiOauth.expiresAt));
  assert.equal(returnCredentials(f.config, "claude", f.home), "adopted");
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-refreshed",
  );
  assert.equal(f.read(f.source).ownerField, "preserve");
  assert.equal(returnCredentials(f.config, "claude", f.home), "no_receipt");
});

test("owner login replacement during an invocation prevents obsolete writeback", (t) => {
  const f = fixture(t);
  supply(f);
  f.write(f.target, f.auth("old-run-refreshed", Date.now() + 7200000));
  const owner = f.auth("new-owner", Date.now() + 3600000);
  f.write(f.source, owner);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "shared_login_changed",
  );
  assert.deepEqual(f.read(f.source), owner);
});

test("concurrent invocations still overlap and only write back against their supplied generation", async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const outcomes: CredentialOutcome[] = [];
  const first = runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      started.push("first");
      await gate;
      f.write(f.target, f.auth("first"));
      return "first";
    },
    { report: (outcome) => outcomes.push(outcome) },
  );
  const secondHome = resolve(f.root, "second");
  const second = runWithCredentials(
    f.config,
    "claude",
    secondHome,
    async () => {
      started.push("second");
      await gate;
      f.write(
        resolve(secondHome, ".claude", ".credentials.json"),
        f.auth("second"),
      );
      return "second";
    },
    { report: (outcome) => outcomes.push(outcome) },
  );
  assert.deepEqual(started, ["first", "second"]);
  release();
  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-first",
  );
  assert.ok(outcomes.includes("shared_login_changed"));
});

test("exceptions stop the provider before writeback and preserve the original error", async (t) => {
  const f = fixture(t);
  const original = new Error("fixture provider failed");
  let stopped = false;
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        f.write(f.target, f.auth("fresh"));
        throw original;
      },
      {
        stop: async () => {
          stopped = true;
        },
        report: (outcome) => {
          if (outcome === "adopted") assert.ok(stopped);
        },
      },
    ),
    (error) => error === original,
  );
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-fresh",
  );
});

test("failed-stop retries confirm the previous container before recovery or home reuse", async (t) => {
  const f = fixture(t);
  const original = new Error("fixture provider failed");
  const initial = f.read(f.source);
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        f.write(f.target, f.auth("pending"));
        throw original;
      },
      {
        container: "fixture-previous",
        stop: async () => {
          throw new Error("stop failed");
        },
      },
    ),
    (error) => error === original,
  );
  const pending = f.read(f.target);
  assert.deepEqual(f.read(f.source), initial);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "termination_unconfirmed",
  );
  assert.throws(
    () => credentials(f.config, "claude", f.home),
    /previous.*stopped/,
  );
  let calls = 0;
  const failedStop = async (name: string) => {
    assert.equal(name, "fixture-previous");
    assert.deepEqual(f.read(f.source), initial);
    assert.deepEqual(f.read(f.target), pending);
    throw new Error("still running");
  };
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        calls++;
      },
      { container: "fixture-next", stopContainer: failedStop },
    ),
    /Cannot recover/,
  );
  const outcomes: string[] = [];
  await recoverCredentials({ ...f.config }, (_, o) => outcomes.push(o), {
    stopContainer: failedStop,
  });
  assert.deepEqual(outcomes, ["termination_unconfirmed"]);
  assert.equal(calls, 0);
  assert.deepEqual(f.read(f.source), initial);
  assert.deepEqual(f.read(f.target), pending);
  let stopped = false;
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      calls++;
      assert.ok(stopped);
      assert.equal(
        f.read(f.source).claudeAiOauth.accessToken,
        "fixture-access-final-refresh",
      );
      assert.equal(
        f.read(f.target).claudeAiOauth.accessToken,
        "fixture-access-final-refresh",
      );
    },
    {
      container: "fixture-next",
      stopContainer: async (name) => {
        assert.equal(name, "fixture-previous");
        // A provider can update the home right until its stop completes.
        f.write(f.target, f.auth("final-refresh"));
        stopped = true;
      },
    },
  );
  assert.equal(calls, 1);
});

test("restart recovery stops the receipted container and refuses a version 1 receipt", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        f.write(f.target, f.auth("pending"));
        throw new Error("disconnected");
      },
      { container: "fixture-orphan" },
    ),
    /disconnected/,
  );
  let stopped = false;
  await recoverCredentials(
    { ...f.config },
    (_, outcome) => {
      assert.ok(stopped);
      assert.equal(outcome, "adopted");
    },
    {
      stopContainer: async (name) => {
        assert.equal(name, "fixture-orphan");
        stopped = true;
      },
    },
  );
  supply(f);
  const file = resolve(
    f.root,
    "subscription-receipts",
    readdirSync(resolve(f.root, "subscription-receipts"))[0],
  );
  const legacy = f.read(file);
  legacy.version = 1;
  const shared = f.read(f.source);
  f.write(file, legacy);
  f.write(f.target, f.auth("legacy"));
  await assert.rejects(
    recoverCredentials(f.config, () => assert.fail("nothing is recovered")),
    /Unsupported subscription receipt version/,
  );
  assert.deepEqual(f.read(file), legacy);
  assert.deepEqual(f.read(f.source), shared);
  // The current version always records whether its run has terminated.
  const incomplete = { ...legacy, version: 2 };
  delete incomplete.terminated;
  f.write(file, incomplete);
  await assert.rejects(
    recoverCredentials(f.config, () => assert.fail("nothing is recovered")),
    /Invalid subscription receipt/,
  );
});

test("same-home invocation and recovery cannot stop or reseed an active invocation", async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const first = runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      await gate;
    },
    { container: "fixture-active" },
  );
  const original = f.read(f.target);
  let calls = 0;
  const stopContainer = async () => {
    calls++;
  };
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        calls++;
      },
      { container: "fixture-second", stopContainer },
    ),
    /already in use/,
  );
  await recoverCredentials(
    f.config,
    (_, outcome) => assert.equal(outcome, "termination_unconfirmed"),
    { stopContainer },
  );
  assert.equal(calls, 0);
  assert.deepEqual(f.read(f.target), original);
  release();
  await first;
});

test("recovery after worker replacement accepts only outstanding trusted receipts", async (t) => {
  const f = fixture(t);
  supply(f);
  f.write(f.target, f.auth("pending"));
  await recoverCredentials({ ...f.config }, () => {});
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-pending",
  );
  f.write(f.target, f.auth("unreceipted"));
  await recoverCredentials(f.config, () => {});
  supply(f);
  assert.equal(
    f.read(f.target).claudeAiOauth.accessToken,
    "fixture-access-pending",
  );
});

test("invalid refreshes, redirected paths, and unsupported receipt versions are refused", (t) => {
  const f = fixture(t);
  supply(f);
  const bad = f.auth("bad");
  delete (bad.claudeAiOauth as any).refreshToken;
  f.write(f.target, bad);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "invalid_refresh",
  );
  supply(f);
  rmSync(f.target);
  symlinkSync(f.source, f.target);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "writeback_failed",
  );
  rmSync(f.target);
  const receipt = resolve(
    f.root,
    "subscription-receipts",
    readdirSync(resolve(f.root, "subscription-receipts"))[0],
  );
  const future = { ...f.read(receipt), version: 3 };
  f.write(receipt, future);
  assert.throws(
    () => credentials(f.config, "claude", f.home),
    /writeback failed/,
  );
  assert.deepEqual(f.read(receipt), future);
});

test("failed persistence keeps the receipt without masking the provider error", async (t) => {
  const f = fixture(t);
  const original = new Error("fixture original");
  const outcomes: CredentialOutcome[] = [];
  const rename = fs.renameSync;
  const fault = t.mock.method(
    fs,
    "renameSync",
    (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
      if (to === f.source)
        throw Object.assign(new Error("Fixture writeback denied"), {
          code: "EACCES",
        });
      return rename(from, to);
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      runWithCredentials(
        f.config,
        "claude",
        f.home,
        async () => {
          f.write(f.target, f.auth("pending"));
          throw original;
        },
        { stop: async () => {}, report: (o) => outcomes.push(o) },
      ),
      (e) => e === original,
    );
    assert.ok(outcomes.includes("writeback_failed"));
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  await recoverCredentials(f.config, () => {});
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-pending",
  );
});

const failedAuth = () =>
  JSON.stringify({
    type: "result",
    is_error: true,
    result:
      "Failed to authenticate: OAuth session expired and could not be refreshed",
    duration_api_ms: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
  });

test("credential cleanup runs without a diagnostics callback", async (t) => {
  const f = fixture(t);
  await runWithCredentials(f.config, "claude", f.home, async () => {
    f.write(f.target, f.auth("refreshed"));
  });
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-refreshed",
  );
});

const fast = { pollMs: 10, waitMs: 150 };

test("pre-inference authentication retries at most twice after the shared generation changes", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const outcomes: string[] = [];
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async (attempt) => {
      assert.equal(
        f.read(f.target).claudeAiOauth.accessToken,
        attempt ? `fixture-access-owner-${attempt}` : "fixture-access-initial",
      );
      f.write(f.source, f.auth(`owner-${++calls}`));
      return failedAuth();
    },
    {
      retry: (log) => preInferenceAuthFailure("claude", log),
      report: (o) => outcomes.push(o),
      timing: fast,
    },
  );
  assert.equal(calls, 3);
  assert.equal(outcomes.filter((o) => o === "supplied").length, 3);
  assert.ok(!outcomes.includes("awaiting_refresh"));
});

test("a spent refresh token waits a bounded time for another run's refresh", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const outcomes: string[] = [];
  const started = Date.now();
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      calls++;
      return failedAuth();
    },
    {
      retry: (log) => preInferenceAuthFailure("claude", log),
      report: (o) => outcomes.push(o),
      timing: fast,
    },
  );
  assert.equal(calls, 1);
  assert.ok(Date.now() - started >= fast.waitMs);
  assert.ok(outcomes.includes("awaiting_refresh"));
  calls = 0;
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async (attempt) => {
      calls++;
      if (attempt) {
        assert.equal(
          f.read(f.target).claudeAiOauth.accessToken,
          "fixture-access-concurrent",
        );
        return "recovered";
      }
      setTimeout(() => f.write(f.source, f.auth("concurrent")), 40);
      return failedAuth();
    },
    {
      retry: (log) => preInferenceAuthFailure("claude", log),
      timing: { pollMs: 10, waitMs: 5000 },
    },
  );
  assert.equal(calls, 2);
});

const settle = (ms = 60) => new Promise((done) => setTimeout(done, ms));

// Only Linux can safely read the still-running agent's home via /proc/self/fd.
const liveRefresh = process.platform === "linux";

test("refreshes are adopted live on Linux and at exit elsewhere", async (t) => {
  const f = fixture(t);
  const outcomes: CredentialOutcome[] = [];
  const initial = f.read(f.source);
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      // Partly written or implausible copies are skipped, not rejected.
      writeFileSync(f.target, '{"claudeAiOauth":');
      await settle();
      assert.deepEqual(f.read(f.source), initial);
      const older = f.auth("older", initial.claudeAiOauth.expiresAt - 60_000);
      f.write(f.target, older);
      await settle();
      assert.deepEqual(f.read(f.source), initial);
      f.write(f.target, f.auth("running", Date.now() + 8 * 3600_000));
      await settle();
      assert.equal(
        f.read(f.source).claudeAiOauth.accessToken,
        liveRefresh ? "fixture-access-running" : "fixture-access-initial",
      );
      assert.equal(f.read(f.source).ownerField, "preserve");
      // A second refresh by the same run is followed as well.
      f.write(f.target, f.auth("again", Date.now() + 9 * 3600_000));
      await settle();
      assert.equal(
        f.read(f.source).claudeAiOauth.accessToken,
        liveRefresh ? "fixture-access-again" : "fixture-access-initial",
      );
    },
    { report: (o) => outcomes.push(o), timing: fast },
  );
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-again",
  );
  assert.equal(
    outcomes.filter((o) => o === "adopted_running").length,
    liveRefresh ? 2 : 0,
  );
  assert.equal(outcomes.at(-1), liveRefresh ? "unchanged" : "adopted");
});

test("a running invocation never overwrites a new sign-in or another account", async (t) => {
  const f = fixture(t);
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      const other = f.auth("other-account", Date.now() + 8 * 3600_000);
      (other.claudeAiOauth as any).accountUuid = "other";
      f.write(f.source, {
        ...f.read(f.source),
        claudeAiOauth: {
          ...f.read(f.source).claudeAiOauth,
          accountUuid: "owner",
        },
      });
      f.write(f.target, other);
      await settle();
      assert.equal(
        f.read(f.source).claudeAiOauth.accessToken,
        "fixture-access-initial",
      );
      const owner = f.auth("signed-in");
      f.write(f.source, owner);
      f.write(f.target, f.auth("running", Date.now() + 8 * 3600_000));
      await settle();
      assert.deepEqual(f.read(f.source), owner);
    },
    { timing: fast },
  );
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-signed-in",
  );
});

test(
  "live adoption never follows a symbolic link in the run home",
  { skip: process.platform !== "linux" },
  async (t) => {
    const f = fixture(t);
    const outside = resolve(f.root, "outside");
    f.write(
      resolve(outside, ".credentials.json"),
      f.auth("outside", Date.now() + 8 * 3600_000),
    );
    const directory = resolve(f.home, ".claude");
    await runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        // A linked credential directory, then a linked credential file.
        renameSync(directory, `${directory}-real`);
        symlinkSync(outside, directory);
        await settle();
        rmSync(directory);
        renameSync(`${directory}-real`, directory);
        rmSync(f.target);
        symlinkSync(resolve(outside, ".credentials.json"), f.target);
        await settle();
        assert.equal(
          f.read(f.source).claudeAiOauth.accessToken,
          "fixture-access-initial",
        );
        rmSync(f.target);
        f.write(f.target, { claudeAiOauth: f.read(f.source).claudeAiOauth });
      },
      { timing: fast },
    );
    assert.equal(
      f.read(f.source).claudeAiOauth.accessToken,
      "fixture-access-initial",
    );
  },
);

test(
  "a directory swapped during a live read cannot redirect it",
  { skip: process.platform !== "linux" },
  async (t) => {
    const f = fixture(t);
    const outside = resolve(f.root, "outside");
    f.write(
      resolve(outside, ".credentials.json"),
      f.auth("outside", Date.now() + 9 * 3600_000),
    );
    const directory = resolve(f.home, ".claude");
    let armed = false,
      swapped = false;
    // Swap the credential directory right after the worker checks or opens it.
    const after = (path: unknown) => {
      if (!armed || swapped || !String(path).endsWith("/.claude")) return;
      swapped = true;
      renameSync(directory, `${directory}-real`);
      symlinkSync(outside, directory);
    };
    const open = fs.openSync,
      lstat = fs.lstatSync;
    const mocks = [
      t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
        const fd = open(...args);
        after(args[0]);
        return fd;
      }),
      t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
        const info = lstat(...args);
        after(args[0]);
        return info;
      }),
    ];
    syncBuiltinESMExports();
    try {
      await runWithCredentials(
        f.config,
        "claude",
        f.home,
        async () => {
          f.write(f.target, f.auth("inside", Date.now() + 8 * 3600_000));
          armed = true;
          await settle();
          assert.ok(swapped);
          // Termination writeback would hide a redirected live read.
          assert.equal(
            f.read(f.source).claudeAiOauth.accessToken,
            "fixture-access-inside",
          );
          rmSync(directory);
          renameSync(`${directory}-real`, directory);
        },
        { timing: fast },
      );
    } finally {
      for (const mock of mocks) mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(
      f.read(f.source).claudeAiOauth.accessToken,
      "fixture-access-inside",
    );
  },
);

test("an invocation interrupted while waiting for a refresh never starts", async (t) => {
  const f = fixture(t);
  f.write(f.source, f.auth("due", Date.now() + 60_000));
  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  const first = runWithCredentials(f.config, "claude", f.home, () => hold, {
    timing: fast,
  });
  const waitingHome = resolve(f.root, "waiting");
  let cancelled = false;
  setTimeout(() => {
    cancelled = true;
  }, 30);
  let calls = 0;
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      waitingHome,
      async () => {
        calls++;
      },
      { timing: { pollMs: 10, waitMs: 5000 }, interrupted: () => cancelled },
    ),
    /interrupted/,
  );
  assert.equal(calls, 0);
  assert.equal(
    fs.existsSync(resolve(waitingHome, ".claude", ".credentials.json")),
    false,
  );
  release();
  await first;
});

test("one invocation refreshes a due login while others wait for its refresh", async (t) => {
  const f = fixture(t);
  f.write(f.source, f.auth("due", Date.now() + 60_000));
  let refreshed!: () => void;
  const refresh = new Promise<void>((done) => {
    refreshed = done;
  });
  const order: string[] = [];
  const outcomes: CredentialOutcome[] = [];
  const first = runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      order.push("first");
      await refresh;
      f.write(f.target, f.auth("refreshed", Date.now() + 8 * 3600_000));
      await settle();
      order.push("first-done");
    },
    { timing: { pollMs: 10, waitMs: 5000 } },
  );
  const titleHome = resolve(f.root, "title");
  const second = runWithCredentials(
    f.config,
    "claude",
    titleHome,
    async () => {
      order.push("second");
      assert.equal(
        f.read(resolve(titleHome, ".claude", ".credentials.json")).claudeAiOauth
          .accessToken,
        "fixture-access-refreshed",
      );
    },
    {
      report: (o) => outcomes.push(o),
      timing: { pollMs: 10, waitMs: 5000 },
    },
  );
  await settle(30);
  assert.deepEqual(order, ["first"]);
  refreshed();
  await Promise.all([first, second]);
  assert.deepEqual(
    order,
    liveRefresh
      ? ["first", "second", "first-done"]
      : ["first", "first-done", "second"],
  );
  assert.equal(outcomes[0], "awaiting_refresh");
});

test("waiting for another invocation's refresh is bounded", async (t) => {
  const f = fixture(t);
  f.write(f.source, f.auth("due", Date.now() + 60_000));
  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  const first = runWithCredentials(f.config, "claude", f.home, () => hold, {
    timing: fast,
  });
  const started = Date.now();
  await runWithCredentials(
    f.config,
    "claude",
    resolve(f.root, "second"),
    async () => {
      assert.ok(Date.now() - started >= fast.waitMs);
    },
    { timing: fast },
  );
  release();
  await first;
});

test("a pre-inference authentication failure asks for a new sign-in", () => {
  const result = parseProvider("claude", failedAuth());
  assert.ok(result.failed);
  assert.match(
    result.error!,
    /^The Claude sign-in could not be refreshed\. Sign in again in Settings → Subscriptions\.\nFailed to authenticate: OAuth session expired/,
  );
});

// Captured from Codex 0.163 refreshing against a fixture token endpoint that
// reports a reused refresh token; the refusal appears only on stderr.
const codexLog = [
  { type: "thread.started", thread_id: "fixture-thread" },
  {
    type: "item.completed",
    item: { id: "item_0", type: "error", message: "Model metadata not found" },
  },
  { type: "turn.started" },
  { type: "error", message: "Reconnecting... 1/5 (unauthorized (401))" },
  { type: "turn.failed", error: { message: "unauthorized (401)" } },
]
  .map((e) => JSON.stringify(e))
  .join("\n");
const codexStderr =
  "2026-10-22T11:43:34.632254Z ERROR codex_login::auth::manager: Failed to refresh token: Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.\n";

test("Codex pre-inference refresh failures are recognized only without work", () => {
  assert.ok(preInferenceAuthFailure("codex", codexLog, codexStderr));
  assert.equal(preInferenceAuthFailure("codex", codexLog, ""), false);
  assert.equal(preInferenceAuthFailure("codex", codexLog), false);
  for (const extra of [
    { type: "item.completed", item: { type: "agent_message", text: "hi" } },
    { type: "item.started", item: { type: "command_execution" } },
    { type: "turn.completed", usage: { input_tokens: 1 } },
  ])
    assert.equal(
      preInferenceAuthFailure(
        "codex",
        `${codexLog}\n${JSON.stringify(extra)}`,
        codexStderr,
      ),
      false,
    );
  assert.equal(
    preInferenceAuthFailure("codex", `not json\n${codexLog}`, codexStderr),
    false,
  );
  assert.match(
    parseProvider("codex", codexLog, codexStderr).error!,
    /^The Codex sign-in could not be refreshed\./,
  );
});

function codexFixture(t: any) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-codex-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "login", "auth.json");
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture",
    codexAuthFile: source,
  };
  const home = resolve(root, "home");
  const target = resolve(home, ".codex", "auth.json");
  const jwt = (exp: number) =>
    `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString("base64url")}.sig`;
  const auth = (name: string, exp: number, refreshed = Date.now()) => ({
    auth_mode: "chatgpt",
    tokens: {
      access_token: jwt(exp),
      refresh_token: `fixture-refresh-${name}`,
      account_id: "fixture-account",
    },
    last_refresh: new Date(refreshed).toISOString(),
  });
  const write = (path: string, value: unknown) => {
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  return { root, source, config, home, target, auth, write, read };
}

test("Codex refreshes are adopted mid-run and a due login is refreshed once", async (t) => {
  const f = codexFixture(t);
  f.write(
    f.source,
    f.auth("due", Date.now() + 60_000, Date.now() - 8 * 86_400_000),
  );
  const order: string[] = [];
  const timing = { pollMs: 10, waitMs: 5000 };
  const first = runWithCredentials(
    f.config,
    "codex",
    f.home,
    async () => {
      order.push("first");
      await settle(30);
      f.write(f.target, f.auth("refreshed", Date.now() + 3600_000));
      await settle();
      order.push("first-done");
    },
    { timing },
  );
  const quotaHome = resolve(f.root, "quota");
  const second = runWithCredentials(
    f.config,
    "codex",
    quotaHome,
    async () => {
      order.push("second");
      assert.equal(
        f.read(resolve(quotaHome, ".codex", "auth.json")).tokens.refresh_token,
        "fixture-refresh-refreshed",
      );
    },
    { timing },
  );
  await Promise.all([first, second]);
  assert.deepEqual(
    order,
    liveRefresh
      ? ["first", "second", "first-done"]
      : ["first", "first-done", "second"],
  );
  assert.equal(
    f.read(f.source).tokens.refresh_token,
    "fixture-refresh-refreshed",
  );
});

test("authentication retry refuses missing metrics, inference, tool activity, and cancellation", async (t) => {
  const f = fixture(t);
  assert.ok(preInferenceAuthFailure("claude", failedAuth()));
  for (const malformed of ["null", "[]", '{"message":{"content":{}}}'])
    assert.equal(
      preInferenceAuthFailure("claude", malformed + "\n" + failedAuth()),
      false,
    );
  assert.equal(
    preInferenceAuthFailure(
      "claude",
      '{"message":{"content":[null]}}\n' + failedAuth(),
    ),
    false,
  );
  const base = JSON.parse(failedAuth());
  for (const patch of [
    { duration_api_ms: 1 },
    { usage: undefined },
    { usage: { ...base.usage, input_tokens: 1 } },
    { is_error: false },
  ])
    assert.equal(
      preInferenceAuthFailure("claude", JSON.stringify({ ...base, ...patch })),
      false,
    );
  const tool = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Bash" }] },
  });
  assert.equal(
    preInferenceAuthFailure("claude", tool + "\n" + failedAuth()),
    false,
  );
  let calls = 0;
  let cancelled = false;
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      calls++;
      cancelled = true;
      f.write(f.source, f.auth("owner"));
      return failedAuth();
    },
    { retry: () => true, interrupted: () => cancelled },
  );
  assert.equal(calls, 1);
});
