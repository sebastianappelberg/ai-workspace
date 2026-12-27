// The server's recovery tick fires Workspace schedules: wired as
// server/index.ts wires it, on the application's own Domain.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { startLeaseRecovery } from "../server/recovery.ts";
import { ensureWorkspace } from "../server/workspace-project.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import { closeAfterTest, config, configured } from "./fixtures.ts";

const owner = "local-owner";
const created = Date.parse("2026-11-18T17:21:51.518Z");
const slot = "2026-11-19T06:00:00.000Z";

/** "Stockholm philosophy daily review", as the owner's proposal created it. */
async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: created });
  const store = closeAfterTest(t, new Store());
  const app = createApp(store, config, { call: async () => ({}) });
  configured(store);
  const workspace = ensureWorkspace(store, owner);
  const response = await app.request(`${config.origin}/api/automations`, {
    method: "POST",
    headers: {
      origin: config.origin,
      "content-type": "application/json",
      cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`,
    },
    body: JSON.stringify({
      projectId: workspace.id,
      name: "Stockholm philosophy daily review",
      trigger: { kind: "schedule.fired" },
      schedule: { cron: "0 7 * * *", tz: "Europe/Stockholm" },
      action: {
        prompt: "Review today's philosophy events in Stockholm",
        model: { harness: "claude", model: "haiku", effort: "high" },
      },
      grant: "read",
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const { id } = (await response.json()) as { id: string };
  const automation = store.require("automations", id);
  assert.equal(automation.schedule?.lastSlot, new Date(created).toISOString());
  const runs = () => store.all("runs", { automationId: id });
  const state = async () =>
    (await (
      await app.request(`${config.origin}/api/state`, {
        headers: {
          cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`,
        },
      })
    ).json()) as {
      automationsAttention: { automationId: string; message: string }[];
    };
  return { store, app, id, runs, state };
}

test("the server's recovery fires a Workspace schedule's first slot once", async (t) => {
  const { store, app, id, runs } = await fixture(t);
  t.mock.timers.setTime(Date.parse(slot) + 3000);
  const stop = startLeaseRecovery(app.domain);
  t.after(stop);
  assert.equal(store.require("automations", id).schedule?.lastSlot, slot);
  const [run] = runs();
  assert.equal(run?.status, "started", run?.reason);
  assert.equal(run.signal.dedupeKey, `${id}:${slot}`);
  assert.ok(run.sessionId);
  // Later ticks the same morning fire nothing more.
  t.mock.timers.tick(60_000);
  assert.equal(runs().length, 1);
});

test("recovery on a Domain without the schedule tick says so instead of nothing", async (t) => {
  const { store, runs } = await fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  t.mock.timers.setTime(Date.parse(slot) + 3000);
  // What server/index.ts did: recovery on a second Domain of its own.
  const stop = startLeaseRecovery(new Domain(store));
  t.after(stop);
  t.mock.timers.tick(15_000);
  assert.equal(runs().length, 0);
  const said = errors.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(
    said.filter((m) => /no schedule tick is installed/.test(m)).length,
    1,
    said.join("\n"),
  );
});

test("the server starts recovery on the application's own Domain", () => {
  const index = readFileSync(
    new URL("../server/index.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(index, /new Domain\(/);
  assert.match(index, /\{ domain \} = app/);
  assert.match(index, /startLeaseRecovery\(domain\)/);
});

test("a slot that can't fire leaves one skipped run with its reason and keeps the others firing", async (t) => {
  const { store, app, id, runs } = await fixture(t);
  const errors = t.mock.method(console, "error", () => {});
  const broken = store.put("automations", {
    ...store.require("automations", id),
    id: "broken-schedule",
    name: "Broken",
    schedule: {
      cron: "0 7 * * *",
      tz: "Nowhere/Invalid",
      lastSlot: new Date(created).toISOString(),
    },
  });
  t.mock.timers.setTime(Date.parse(slot) + 3000);
  const stop = startLeaseRecovery(app.domain);
  t.after(stop);
  t.mock.timers.tick(15_000);
  assert.equal(runs()[0]?.status, "started");
  const skipped = store.all("runs", { automationId: broken.id });
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].status, "skipped");
  assert.match(skipped[0].reason!, /schedule can't be read/);
  assert.equal(
    errors.mock.calls.filter((c) => /Broken/.test(String(c.arguments[0])))
      .length,
    1,
  );
});

/** One recovery tick at a time: jumping days with it running ticks them all. */
function recoverAt(t: TestContext, domain: Domain, at: string) {
  t.mock.timers.setTime(Date.parse(at));
  startLeaseRecovery(domain)();
}

/** Fires the schedule's first slot, whose turn a provider limit pauses. */
async function limited(t: TestContext) {
  const f = await fixture(t);
  const { store, app, runs } = f;
  recoverAt(t, app.domain, "2026-11-19T06:00:03.000Z");
  const job = app.domain.claim()!;
  const retryAt = "2026-11-19T10:00:00.000Z";
  app.domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "paused",
    output: "",
    error: "Provider limit reached; resume after the limit resets",
    retryAt,
  });
  const [run] = runs();
  assert.equal(store.require("sessions", run.sessionId!).status, "paused");
  assert.equal(run.status, "started", "it resumes by itself");
  const at = (time: string) => recoverAt(t, app.domain, time);
  const run1 = () => store.require("runs", run.id);
  return { ...f, run: run1, retryAt, at };
}

test("archiving a run that a provider limit paused frees its place for the next slot", async (t) => {
  const f = await limited(t);
  f.app.domain.archive(f.run().sessionId!, owner, true);
  f.at("2026-11-19T06:01:00.000Z");
  assert.equal(f.run().status, "needs_owner");
  assert.equal(f.run().reason, "session archived");
  f.at("2026-11-20T06:00:05.000Z");
  const started = f.runs().filter((r) => r.status === "started");
  assert.equal(started.length, 1);
  assert.equal(started[0].signal.dedupeKey, `${f.id}:2026-11-20T06:00:00.000Z`);
});

test("a schedule already stalled behind an archived run is reported, then runs its next slot", async (t) => {
  const f = await limited(t);
  const stuck = f.run();
  f.app.domain.archive(stuck.sessionId!, owner, true);
  // What earlier versions left: the run still active, later slots skipped.
  const skippedAt = "2026-11-21T06:00:03.000Z";
  f.store.put("runs", {
    ...stuck,
    id: "skipped-slot",
    createdAt: skippedAt,
    sessionId: undefined,
    status: "skipped",
    reason: "busy",
  });
  f.store.put("automations", {
    ...f.store.require("automations", f.id),
    schedule: {
      cron: "0 7 * * *",
      tz: "Europe/Stockholm",
      lastSlot: "2026-11-21T06:00:00.000Z",
    },
  });
  f.at("2026-11-21T12:00:00.000Z");
  assert.equal(f.run().status, "needs_owner");
  const [notice] = (await f.state()).automationsAttention;
  assert.deepEqual(notice, {
    automationId: f.id,
    name: "Stockholm philosophy daily review",
    since: skippedAt,
    message:
      "Scheduled runs were skipped: its last run stopped before finishing (session archived)",
  });
  f.at("2026-11-22T06:00:05.000Z");
  assert.equal(f.runs().at(-1)?.status, "started");
  assert.deepEqual((await f.state()).automationsAttention, []);
});

test("a limited run keeps its place while the worker is away, and nothing runs beside it", async (t) => {
  const f = await limited(t);
  // The retry time and the next slot both pass before the worker returns.
  f.at("2026-11-20T06:00:05.000Z");
  assert.equal(f.run().status, "started");
  assert.equal(f.runs().at(-1)?.reason, "busy");
  assert.match(
    (await f.state()).automationsAttention[0].message,
    /waiting to resume after a provider limit/,
  );
  const job = f.app.domain.claim()!;
  assert.equal(job.session.id, f.run().sessionId);
  assert.equal(f.app.domain.claim(), null);
});

test("a run that gave up its place continues only when the owner resumes it", async (t) => {
  const f = await limited(t);
  const sessionId = f.run().sessionId!;
  f.app.domain.archive(sessionId, owner, true);
  f.at("2026-11-20T06:00:05.000Z");
  const next = f.app.domain.claim()!;
  assert.notEqual(next.session.id, sessionId);
  // Restored past its retry time, it doesn't start beside its successor.
  f.app.domain.archive(sessionId, owner, false);
  assert.equal(f.app.domain.claim(), null);
  assert.equal(f.store.require("sessions", sessionId).status, "paused");
  f.app.domain.resume(sessionId, owner);
  const job = f.app.domain.claim()!;
  assert.equal(job.session.id, sessionId);
  assert.equal(job.execution.resumeHeld, undefined);
  f.app.domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal(f.run().status, "succeeded");
});

test("a limited run archived with a follow-up queued doesn't restart beside its successor", async (t) => {
  const f = await limited(t);
  const sessionId = f.run().sessionId!;
  f.app.domain.message(sessionId, owner, {
    content: "Also check the weekend",
    attachments: [],
    requestId: "follow-up",
    mode: "plan",
  });
  f.app.domain.archive(sessionId, owner, true);
  assert.equal(f.run().status, "needs_owner");
  f.at("2026-11-20T06:00:05.000Z");
  const next = f.app.domain.claim()!;
  assert.notEqual(next.session.id, sessionId);
  f.app.domain.archive(sessionId, owner, false);
  assert.equal(f.app.domain.claim(), null);
});

test("a limited turn that later work superseded doesn't hold the place", async (t) => {
  const f = await limited(t);
  const sessionId = f.run().sessionId!;
  const [e] = f.store.all("executions", { sessionId });
  // Its limit would still be days away.
  f.store.put("executions", { ...e, retryAt: "2026-11-25T10:00:00.000Z" });
  // A later turn ran in the session and paused with no retry of its own.
  f.store.put("executions", {
    ...e,
    id: "later-turn",
    status: "paused",
    retryAt: undefined,
  });
  f.at("2026-11-20T06:00:05.000Z");
  assert.equal(f.run().status, "needs_owner");
  assert.equal(f.run().reason, "turn paused");
  assert.equal(f.runs().at(-1)?.status, "started");
});

test("an interrupted run keeps its place until its worker has stopped", async (t) => {
  const f = await fixture(t);
  const { domain } = f.app;
  recoverAt(t, domain, "2026-11-19T06:00:03.000Z");
  const job = domain.claim()!;
  domain.interrupt(job.session.id, owner);
  assert.equal(f.store.require("sessions", job.session.id).status, "paused");
  const [run] = f.runs();
  assert.equal(run.status, "started");
  // A slot due before the worker stops finds the place taken.
  f.store.put("executions", {
    ...f.store.require("executions", job.execution.id),
    leaseExpiresAt: "2026-11-20T07:00:00.000Z",
  });
  recoverAt(t, domain, "2026-11-20T06:00:05.000Z");
  assert.equal(f.runs().at(-1)?.reason, "busy");
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "paused",
    output: "",
    error: "Interrupted",
  });
  assert.equal(f.store.require("runs", run.id).status, "needs_owner");
  recoverAt(t, domain, "2026-11-21T06:00:05.000Z");
  assert.equal(f.runs().at(-1)?.status, "started");
});

test("a limited run resumes by itself and finishes", async (t) => {
  const f = await limited(t);
  t.mock.timers.setTime(Date.parse(f.retryAt) + 60_000);
  const job = f.app.domain.claim()!;
  assert.equal(job.session.id, f.run().sessionId);
  f.app.domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  assert.equal(f.run().status, "succeeded");
});

test("a slot that comes while the last run is still working is skipped without a notice", async (t) => {
  const { app, runs, state } = await fixture(t);
  recoverAt(t, app.domain, "2026-11-19T06:00:03.000Z");
  recoverAt(t, app.domain, "2026-11-20T06:00:05.000Z");
  const [, skipped] = runs();
  assert.equal(skipped.reason, "busy");
  assert.deepEqual((await state()).automationsAttention, []);
});
