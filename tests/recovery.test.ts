import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { startLeaseRecovery } from "../server/recovery.ts";
import { superviseService } from "../server/supervisor.ts";
import { stopChild, waitExit } from "../server/child-process.ts";

function fixture() {
  const store = new Store();
  const domain = new Domain(store);
  const project = domain.createProject("owner", "Recovery");
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Continue my work",
    requestId: "first",
    model: { harness: "codex", model: "fixture", effort: "high" },
  });
  const job = domain.claim()!;
  return { store, domain, project, session, job };
}

test("application recovery pauses abandoned turns without a worker and preserves live leases and handoffs", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  const { store, domain, session, job } = fixture();
  const stop = startLeaseRecovery(domain);
  try {
    t.mock.timers.tick(85_000);
    assert.equal(domain.view(session.id, "owner").session.status, "working");
    domain.heartbeat(
      job.execution.id,
      job.execution.leaseToken!,
      "Using Bash",
      "Saved progress",
    );
    t.mock.timers.tick(10_000);
    assert.equal(domain.view(session.id, "owner").session.writer, "agent");
    domain.interrupt(session.id, "owner", true);
    t.mock.timers.tick(90_000);
    const view = domain.view(session.id, "owner");
    assert.equal(view.session.status, "paused");
    assert.equal(view.session.writer, "handoff");
    assert.equal(view.session.activeExecutionId, undefined);
    assert.equal(view.messages.at(-1)?.content, "Saved progress");
    assert.equal(view.messages.at(-1)?.state, "complete");
    assert.equal(view.messages.at(0)?.state, "complete");
    assert.throws(
      () => domain.heartbeat(job.execution.id, job.execution.leaseToken!),
      /no longer valid/,
    );
    assert.throws(
      () => domain.resume(session.id, "owner"),
      /Release manual control/,
    );
    const cursor = store.cursor();
    t.mock.timers.tick(5000);
    assert.equal(
      store.cursor(),
      cursor,
      "already paused turns emit no repeated recovery events",
    );
    stop();
    assert.equal(domain.releaseControl(session.id, "owner").status, "queued");
    const next = domain.claim()!;
    t.mock.timers.tick(100_000);
    assert.equal(
      store.require("executions", next.execution.id).status,
      "running",
      "shutdown stops the sweep",
    );
  } finally {
    stop();
    store.close();
  }
});

test("startup recovery and immediate Resume both recover expired leases without another worker claim", () => {
  for (const startup of [false, true]) {
    const { store, domain, session, job } = fixture();
    let stop = () => {};
    try {
      assert.throws(
        () => domain.resume(session.id, "owner"),
        /Release manual control/,
      );
      store.put("executions", {
        ...store.require("executions", job.execution.id),
        leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
      });
      assert.throws(() => domain.resume(session.id, "someone-else"));
      assert.equal(store.require("sessions", session.id).status, "working");
      if (startup) {
        stop = startLeaseRecovery(domain);
        assert.equal(store.require("sessions", session.id).status, "paused");
      }
      assert.equal(domain.resume(session.id, "owner").status, "queued");
      const resumed = domain.claim()!;
      assert.equal(resumed.execution.id, job.execution.id);
      assert.notEqual(resumed.execution.leaseToken, job.execution.leaseToken);
      assert.throws(
        () => domain.heartbeat(job.execution.id, job.execution.leaseToken!),
        /no longer valid/,
      );
    } finally {
      stop();
      store.close();
    }
  }
});

function service() {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid: 123,
    exitCode: null as number | null,
    signalCode: null,
    exit(code = 1) {
      this.exitCode = code;
      emitter.emit("exit", code, null);
    },
  });
}

test("crash retries back off to a cap, reset after stable operation, and never overlap", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const children: ReturnType<typeof service>[] = [];
  const delays: number[] = [];
  let enabled = true;
  const supervisor = superviseService(
    () => {
      const child = service();
      children.push(child);
      return child as unknown as ChildProcess;
    },
    {
      canRestart: () => enabled,
      expectedExit: () => false,
      onCrash: (_, ms) => delays.push(ms),
      delayMs: 10,
      maxDelayMs: 40,
      stableMs: 100,
    },
  );
  supervisor.start();
  supervisor.start();
  assert.equal(children.length, 1);
  for (const delay of [10, 20, 40, 40]) {
    children.at(-1)!.exit();
    t.mock.timers.tick(delay - 1);
    assert.equal(children.at(-1)!.exitCode, 1);
    t.mock.timers.tick(1);
    assert.equal(children.at(-1)!.exitCode, null);
  }
  t.mock.timers.tick(100);
  enabled = false;
  children.at(-1)!.exit();
  assert.deepEqual(delays, [10, 20, 40, 40, 10]);
  const count = children.length;
  t.mock.timers.tick(1000);
  assert.equal(
    children.length,
    count,
    "a pending retry cannot start during an update or shutdown",
  );
  enabled = true;
  t.mock.timers.tick(10);
  assert.equal(
    children.length,
    count + 1,
    "the retry survives a temporary update or application restart",
  );
  supervisor.cancel();
});

test("planned exits, cancelled retries and a source-change replacement do not start duplicate workers", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const children: ReturnType<typeof service>[] = [];
  const planned = new WeakSet<ChildProcess>();
  const supervisor = superviseService(
    () => {
      const child = service();
      children.push(child);
      return child as unknown as ChildProcess;
    },
    {
      canRestart: () => true,
      expectedExit: (child) => planned.has(child),
      onCrash: () => {},
    },
  );
  const first = supervisor.start();
  planned.add(first);
  children[0].exit(0);
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 1);
  supervisor.start();
  children[1].exit();
  supervisor.start(); // A source change starts the replacement before the retry.
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 3);
  children[2].exit();
  supervisor.cancel();
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 3);
});

test("a real crashed child is replaced and spawn failures retry after close", async () => {
  let starts = 0;
  let stopping = false;
  let current: ChildProcess | undefined;
  const reasons: string[] = [];
  let replacement!: () => void;
  const ready = new Promise<void>((resolve) => {
    replacement = resolve;
  });
  const supervisor = superviseService(
    () => {
      starts++;
      current =
        starts === 1
          ? spawn("workbench-nonexistent-recovery-fixture", [], {
              stdio: "ignore",
            })
          : spawn(
              process.execPath,
              [
                "-e",
                starts === 2
                  ? "process.exit(17)"
                  : "process.on('message', () => process.exit(0)); process.send('ready');",
              ],
              { stdio: ["ignore", "ignore", "ignore", "ipc"] },
            );
      if (starts === 3) current.once("message", replacement);
      return current;
    },
    {
      canRestart: () => true,
      expectedExit: () => stopping,
      onCrash: (reason) => reasons.push(reason),
      delayMs: 10,
      maxDelayMs: 20,
    },
  );
  const deadline = setTimeout(() => replacement(), 5000);
  try {
    supervisor.start();
    await ready;
    assert.equal(starts, 3);
    assert.match(reasons[0], /ENOENT/);
    assert.equal(reasons[1], "17");
  } finally {
    clearTimeout(deadline);
    stopping = true;
    supervisor.cancel();
    if (current) {
      await stopChild(current, { graceMs: 1000 });
      await waitExit(current);
    }
    supervisor.cancel();
  }
});
