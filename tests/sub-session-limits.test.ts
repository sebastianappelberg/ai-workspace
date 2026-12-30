import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createActions } from "../server/actions.ts";
import { createAutomations } from "../server/automations.ts";
import { Domain } from "../server/domain.ts";
import type { Gateway } from "../server/gateway.ts";
import { Store } from "../server/store.ts";
import { createSubSessions } from "../server/sub-sessions.ts";
import type { Job, Model } from "../shared/types.ts";
import { closeAfterTest, configured } from "./fixtures.ts";

const owner = "owner";
const hour = 60 * 60_000;
const opus: Model = { harness: "claude", model: "opus", effort: "high" };

/** A parent whose finished turn awaits one sub-session, on a mocked clock. */
function setup(t: TestContext, mode: "build" | "orchestrate" = "build") {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-11-19T06:00:00.000Z"),
  });
  const domain = new Domain(closeAfterTest(t, new Store()));
  const store = configured(domain.store);
  const tools = createSubSessions(store, domain);
  const actions = createActions(store, domain, {} as Gateway);
  const project = domain.createProject(owner, "App");
  store.put("projects", {
    ...project,
    sources: [
      {
        id: "repo",
        name: "owner/app",
        profile: "git_source",
        remote: "https://github.com/owner/app",
      },
    ],
  });
  const claim = (sessionId: string) => {
    const job = domain.claim();
    assert.equal(job?.session.id, sessionId);
    return job!;
  };
  const finish = (job: Job, result: object = {}) =>
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      ...result,
    });
  const limit = (job: Job, ms: number) =>
    finish(job, {
      status: "paused",
      output: "",
      error: "Provider limit reached",
      retryAt: new Date(Date.now() + ms).toISOString(),
    });
  const call = (job: Job, action: string, input?: unknown) =>
    tools.run(job.execution.id, job.execution.leaseToken!, action, input);
  const start = (job: Job, input: object = {}) =>
    String(call(job, "start", { prompt: "Step", ...input }).result.sessionId);
  const session = (id: string) => store.require("sessions", id);
  const parent = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Build it in steps",
    requestId: "parent",
    mode,
    typed: true,
  });
  const turn = claim(parent.id);
  const child = start(turn);
  call(turn, "await", { sessionIds: [child] });
  finish(turn);
  const waits = () => !!session(parent.id).awaiting;
  /** The parent's one continuation, and how it says the sub-session stands. */
  const woken = () => {
    assert.equal(waits(), false);
    const queued = store.list("executions", {
      sessionId: parent.id,
      status: "queued",
    });
    assert.equal(queued.length, 1);
    return store.require("messages", queued[0].messageId).reports![0].outcome;
  };
  /** The parent's next turn, asked by the owner while the await stands. */
  const ask = () => {
    domain.message(parent.id, owner, {
      content: "Go on",
      attachments: [],
      requestId: `ask-${Date.now()}`,
      mode,
      typed: true,
    });
    return claim(parent.id);
  };
  const pass = (ms: number) => t.mock.timers.setTime(Date.now() + ms);
  return {
    store,
    domain,
    actions,
    project,
    parent,
    child,
    claim,
    finish,
    limit,
    call,
    start,
    session,
    waits,
    woken,
    ask,
    pass,
  };
}

test("a parent waits for a limited sub-session that resumes by itself, and gets its result", (t) => {
  const f = setup(t);
  f.limit(f.claim(f.child), 5 * hour);
  f.domain.recover();
  assert.equal(f.waits(), true);
  // Awaiting it again counts it as working too.
  const turn = f.ask();
  assert.deepEqual(
    f.call(turn, "await", { sessionIds: [f.child] }).result.awaiting,
    [f.child],
  );
  f.finish(turn);
  f.pass(5 * hour);
  f.finish(f.claim(f.child));
  assert.equal(f.woken(), "finished");
});

test("a banked reset ends a sub-session's wait, and only the time it waited counts", (t) => {
  const f = setup(t);
  f.limit(f.claim(f.child), 5 * hour);
  f.pass(hour);
  f.domain.limitReset("codex");
  // Waited 1 hour, not 5: another 5 make exactly 6.
  f.limit(f.claim(f.child), 5 * hour);
  f.domain.recover();
  assert.equal(f.waits(), true);
  f.pass(5 * hour);
  f.finish(f.claim(f.child));
  assert.equal(f.woken(), "finished");
});

test("a limit counts as stopped beyond 6 hours, and stays so as time passes", (t) => {
  const f = setup(t);
  f.limit(f.claim(f.child), 6 * hour);
  f.domain.recover();
  assert.equal(f.waits(), true, "exactly 6 hours still counts as working");
  f.pass(6 * hour);
  f.finish(f.claim(f.child));
  assert.equal(f.woken(), "finished");
  const turn = f.claim(f.parent.id);
  const far = f.start(turn);
  f.call(turn, "await", { sessionIds: [far] });
  f.finish(turn);
  f.limit(f.claim(far), 6 * hour + 1);
  assert.equal(f.woken(), "paused");
  // Five hours later the retry is an hour away, but it still counts as stopped.
  f.pass(5 * hour);
  const later = f.claim(f.parent.id);
  assert.deepEqual(
    f.call(later, "await", { sessionIds: [far] }).result.awaiting,
    [],
  );
});

test("hourly retries add up to at most 6 hours of waiting; working time doesn't count", (t) => {
  const f = setup(t);
  let job = f.claim(f.child);
  for (let n = 1; n <= 6; n++) {
    // It works for two hours, its lease renewed all along.
    f.store.put("executions", {
      ...f.store.require("executions", job.execution.id),
      leaseExpiresAt: new Date(Date.now() + 3 * hour).toISOString(),
    });
    f.pass(2 * hour);
    f.limit(job, hour);
    f.domain.recover();
    assert.equal(f.waits(), true, `after limit ${n}`);
    f.pass(hour);
    job = f.claim(f.child);
  }
  f.limit(job, hour);
  assert.equal(f.woken(), "paused");
  // Someone resuming it starts the count over.
  f.domain.resume(f.child, owner);
  job = f.claim(f.child);
  f.call(f.claim(f.parent.id), "await", { sessionIds: [f.child] });
  f.limit(job, hour);
  assert.equal(f.waits(), true);
});

test("a run limited before its wait was kept counts from when it stopped", (t) => {
  const f = setup(t);
  /** Paused by the version before `limitWaitMs`. */
  const legacy = (id: string, ms: number) => {
    f.limit(f.claim(id), ms);
    const [{ limitWaitMs: _, ...e }] = f.store.all("executions", {
      sessionId: id,
    });
    f.store.put("executions", e);
  };
  legacy(f.child, 5 * hour);
  f.domain.recover();
  assert.equal(f.waits(), true);
  const turn = f.ask();
  const far = f.start(turn);
  assert.deepEqual(
    f.call(turn, "await", { sessionIds: [f.child] }).result.awaiting,
    [f.child],
  );
  f.finish(turn);
  legacy(far, 7 * hour);
  f.pass(5 * hour);
  // Its wait goes on adding up after it resumes by itself.
  f.limit(f.claim(f.child), 2 * hour);
  assert.equal(f.woken(), "paused");
  assert.deepEqual(
    f.call(f.claim(f.parent.id), "await", { sessionIds: [far] }).result
      .awaiting,
    [],
    "7 hours still counts as stopped with 2 hours left",
  );
});

test("runs that can't resume never keep a due one from resuming", (t) => {
  const f = setup(t);
  f.limit(f.claim(f.child), 2 * hour);
  const s = f.session(f.child);
  const [e] = f.store.all("executions", { sessionId: f.child });
  // 600 sessions due earlier: held, archived or under the read-only lock.
  for (let n = 0; n < 600; n++) {
    const id = `stuck-${n}`;
    f.store.put("sessions", {
      ...s,
      id,
      parentId: undefined,
      archivedAt: n % 3 === 1 ? s.createdAt : undefined,
      readOnly: n % 3 === 2,
    });
    f.store.put("executions", {
      ...e,
      id: `run-${n}`,
      sessionId: id,
      retryAt: new Date(Date.now() + hour).toISOString(),
      resumeHeld: n % 3 === 0,
    });
  }
  // Written last, so any scan in stored order reaches it last.
  f.store.db.prepare("DELETE FROM records WHERE id=?").run(e.id);
  f.store.put("executions", e);
  f.pass(2 * hour);
  f.finish(f.claim(f.child));
  assert.equal(f.woken(), "finished");
});

test("the wait adds up over a delivery's steps", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.child));
  const turn = f.claim(f.parent.id);
  f.call(turn, "merge_main", { sessionId: f.child });
  f.call(turn, "await", { sessionIds: [f.child] });
  f.finish(turn);
  f.limit(f.claim(f.child), 4 * hour);
  assert.equal(f.waits(), true);
  f.pass(4 * hour);
  f.finish(f.claim(f.child), {
    mainRevision: "c".repeat(40),
    conflictPaths: [],
  });
  const review = f.claim(f.child);
  assert.equal(review.execution.kind, "review");
  f.limit(review, 3 * hour);
  assert.equal(f.woken(), "paused");
});

const calledOff: Record<
  string,
  (f: ReturnType<typeof setup>) => "paused" | "archived"
> = {
  Stop: (f) => {
    f.domain.interrupt(f.child, owner);
    return "paused";
  },
  "manual control": (f) => {
    f.domain.interrupt(f.child, owner, true);
    return "paused";
  },
  "the read-only lock": (f) => {
    f.actions.updateSession(owner, f.child, { readOnly: true });
    f.domain.recover();
    return "paused";
  },
  archive: (f) => {
    f.domain.archive(f.child, owner, true);
    return "archived";
  },
  resumeHeld: (f) => {
    const [e] = f.store.all("executions", { sessionId: f.child });
    f.store.put("executions", { ...e, resumeHeld: true });
    f.domain.recover();
    return "paused";
  },
};
for (const [how, callOff] of Object.entries(calledOff))
  test(`calling off a limited sub-session's resume by ${how} wakes its parent`, (t) => {
    const f = setup(t);
    f.limit(f.claim(f.child), hour);
    assert.equal(f.waits(), true);
    const outcome = callOff(f);
    assert.equal(f.woken(), outcome);
    f.pass(2 * hour);
    f.finish(f.claim(f.parent.id));
    assert.equal(f.domain.claim(), null, "it doesn't resume by itself");
  });

test("a parent waits until the last of its sub-sessions is called off", (t) => {
  const f = setup(t);
  f.limit(f.claim(f.child), hour);
  const turn = f.ask();
  const other = f.start(turn);
  f.call(turn, "await", { sessionIds: [f.child, other] });
  f.finish(turn);
  const working = f.claim(other);
  f.domain.interrupt(f.child, owner);
  assert.equal(f.waits(), true);
  f.finish(working);
  assert.equal(f.woken(), "paused");
});

test("a Stop that a provider limit overtakes still holds the sub-session", (t) => {
  const f = setup(t);
  const job = f.claim(f.child);
  f.domain.interrupt(f.child, owner);
  assert.equal(f.woken(), "paused");
  f.limit(job, hour);
  f.finish(f.claim(f.parent.id));
  f.pass(2 * hour);
  assert.equal(f.domain.claim(), null);
  f.domain.resume(f.child, owner);
  f.claim(f.child);
});

test("an archived project keeps the await until it is restored", (t) => {
  const f = setup(t);
  f.limit(f.claim(f.child), hour);
  f.domain.archiveProject(f.project.id, owner, true);
  f.pass(2 * hour);
  assert.equal(f.domain.claim(), null);
  assert.equal(f.waits(), true);
  f.domain.archiveProject(f.project.id, owner, false);
  f.finish(f.claim(f.child));
  assert.equal(f.woken(), "finished");
});

test("a limit two levels down holds the whole tree, and calling it off releases it", (t) => {
  const f = setup(t, "orchestrate");
  f.finish(f.claim(f.child));
  const turn = f.claim(f.parent.id);
  const nested = f.start(turn, { mode: "orchestrate" });
  f.call(turn, "await", { sessionIds: [nested] });
  f.finish(turn);
  const coordinating = f.claim(nested);
  const worker = f.start(coordinating);
  f.call(coordinating, "await", { sessionIds: [worker] });
  f.finish(coordinating);
  f.limit(f.claim(worker), hour);
  f.domain.recover();
  assert.ok(f.session(nested).awaiting);
  assert.equal(f.waits(), true);
  f.actions.updateSession(owner, worker, { readOnly: true });
  f.domain.recover();
  assert.equal(f.session(nested).awaiting, undefined);
  assert.equal(f.waits(), true, "the nested orchestrator goes on first");
  // Its own limit counts the same way.
  f.limit(f.claim(nested), hour);
  assert.equal(f.waits(), true);
  f.domain.interrupt(nested, owner);
  assert.equal(f.woken(), "paused");
});

test("an automation's run keeps its place while a limited sub-session is awaited", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.child));
  f.finish(f.claim(f.parent.id));
  const automations = createAutomations(f.store, f.domain);
  const a = automations.create(owner, {
    projectId: f.project.id,
    name: "Coordinate",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "0 0 1 1 *", tz: "UTC" },
    action: { prompt: "Coordinate", mode: "orchestrate" },
    grant: "build",
  } as Parameters<typeof automations.create>[1]);
  const run = automations.runNow(owner, a.id, "run");
  const status = () => f.store.require("runs", run.id).status;
  const turn = f.claim(run.sessionId!);
  const worker = f.start(turn);
  f.call(turn, "await", { sessionIds: [worker] });
  f.finish(turn);
  f.limit(f.claim(worker), hour);
  automations.tick();
  assert.ok(f.session(run.sessionId!).awaiting);
  assert.equal(status(), "started");
  // The automations' own sweep finds a resume that was called off as well.
  f.actions.updateSession(owner, worker, { readOnly: true });
  automations.tick();
  assert.equal(f.session(run.sessionId!).awaiting, undefined);
  assert.equal(status(), "started");
  f.finish(f.claim(run.sessionId!));
  assert.equal(status(), "succeeded");
});

test("resume moves a limited turn to another provider while the parent goes on waiting", (t) => {
  const f = setup(t);
  const limited = f.claim(f.child);
  assert.notEqual(limited.execution.harness, "claude");
  f.limit(limited, 48 * hour);
  assert.equal(f.woken(), "paused");
  const turn = f.claim(f.parent.id);
  const { branch } = f.store.require("environments", f.child);
  assert.equal(
    f.call(turn, "resume", { sessionId: f.child, model: opus }).result.status,
    "queued",
  );
  assert.deepEqual(
    f.call(turn, "await", { sessionIds: [f.child] }).result.awaiting,
    [f.child],
  );
  f.finish(turn);
  assert.deepEqual(f.session(f.child).model, opus);
  const moved = f.claim(f.child);
  assert.equal(moved.execution.id, limited.execution.id);
  assert.equal(moved.execution.harness, "claude");
  assert.equal(moved.execution.model, "opus");
  assert.equal(moved.environment.branch, branch);
  assert.equal(f.waits(), true);
  f.finish(moved);
  assert.equal(f.woken(), "finished");
});

test("resume moves a limited delivery review to another provider under a standing await", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.child));
  const turn = f.claim(f.parent.id);
  f.call(turn, "merge_main", { sessionId: f.child });
  f.call(turn, "await", { sessionIds: [f.child] });
  f.finish(turn);
  f.finish(f.claim(f.child), {
    mainRevision: "c".repeat(40),
    conflictPaths: [],
  });
  const review = f.claim(f.child);
  assert.equal(review.execution.kind, "review");
  assert.notEqual(review.execution.harness, "claude");
  f.limit(review, hour);
  const { model } = f.session(f.child);
  const asked = f.ask();
  f.call(asked, "resume", { sessionId: f.child, reviewModel: opus });
  f.finish(asked);
  assert.equal(f.waits(), true);
  assert.deepEqual(f.session(f.child).reviewModel, opus);
  assert.deepEqual(f.session(f.child).model, model);
  const moved = f.claim(f.child);
  assert.equal(moved.execution.id, review.execution.id);
  assert.equal(moved.execution.harness, "claude");
  assert.equal(moved.delivery?.status, "reviewing");
  assert.equal(f.waits(), true);
});

test("a refused resume leaves the sub-session's models as they were", (t) => {
  const f = setup(t);
  f.limit(f.claim(f.child), hour);
  const turn = f.ask();
  const resume = (input: object) =>
    f.call(turn, "resume", {
      sessionId: f.child,
      model: opus,
      reviewModel: opus,
      ...input,
    });
  f.domain.interrupt(f.child, owner, true);
  const before = f.session(f.child);
  assert.throws(() => resume({}), /Release manual control/);
  assert.throws(() => resume({ model: { harness: "nope", model: "x" } }));
  assert.throws(() => resume({ effort: "high" }));
  assert.deepEqual(f.session(f.child), before);
});
