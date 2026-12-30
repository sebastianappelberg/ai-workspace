import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { createActions } from "../server/actions.ts";
import { Domain } from "../server/domain.ts";
import type { Gateway } from "../server/gateway.ts";
import { createLimitNotices, limitIsNews } from "../server/limit-notices.ts";
import { createPush } from "../server/push.ts";
import { Store } from "../server/store.ts";
import {
  limitNotification,
  heldNotification,
  resetMoment,
  turnNotification,
} from "../shared/notifications.ts";
import type { Job, Provider } from "../shared/types.ts";
import { closeAfterTest, configured, model } from "./fixtures.ts";

const owner = "owner",
  minute = 60_000,
  hour = 60 * minute,
  start = Date.parse("2026-11-19T12:00:00.000Z");
const at = (ms: number) => new Date(start + ms).toISOString();

/** The parts of the application that decide what reaches the owner. */
function setup(t: TestContext, now = start) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const dataDir = mkdtempSync(join(tmpdir(), "limit-notices-"));
  const open = () =>
    closeAfterTest(t, new Store(join(dataDir, "workbench.sqlite")));
  let store = open();
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const browser = createECDH("prime256v1");
  browser.generateKeys();
  store.put("pushSubscriptions", {
    id: "device",
    createdAt: "",
    updatedAt: "",
    ownerId: owner,
    endpoint: "https://fcm.googleapis.com/fcm/send/x",
    p256dh: browser.getPublicKey().toString("base64url"),
    auth: Buffer.alloc(16, 3).toString("base64url"),
    label: "Phone",
  });
  /** Starts the application on the store. */
  const boot = () => {
    const domain = new Domain(store);
    const actions = createActions(store, domain, {} as Gateway);
    // The push service never answers, so notices stay queued to be read.
    const push = createPush(
      store,
      domain,
      { dataDir, origin: "http://localhost" },
      (() => new Promise(() => {})) as unknown as typeof fetch,
    );
    createLimitNotices(store, domain, push.queue);
    return { domain, actions };
  };
  let app = boot();
  configured(store);
  store.put("settings", {
    ...store.require("settings", "settings"),
    capacity: 20,
  });
  const project = app.domain.createProject(owner, "App");
  let n = 0;
  const f = {
    get store() {
      return store;
    },
    project,
    get domain() {
      return app.domain;
    },
    get actions() {
      return app.actions;
    },
    /**
     * Ends the application and starts another on its database `down` later.
     * Only what was saved carries over: its timers and subscribers are gone.
     */
    restart(down = 0) {
      const now = Date.now() + down;
      t.mock.timers.reset();
      store.close();
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      store = open();
      app = boot();
    },
    session: (harness: Provider = "claude", over: object = {}) =>
      app.domain.createSession(owner, {
        projectId: project.id,
        prompt: `Work ${++n}`,
        requestId: `work-${n}`,
        mode: "build",
        typed: true,
        model: model(harness),
        ...over,
      }),
    claim(sessionId: string): Job {
      const job = app.domain.claim();
      assert.equal(job?.session.id, sessionId);
      return job!;
    },
    /** Its provider's limit ends the turn: known when it resets, or not. */
    limit(job: Job, resetAt?: string) {
      app.domain.complete(job.execution.id, job.execution.leaseToken!, {
        status: "paused",
        output: "",
        error: "Provider limit reached",
        retryAt: resetAt ?? new Date(Date.now() + hour).toISOString(),
        ...(resetAt && { resetAt }),
      });
    },
    /** A new session whose turn a limit pauses. */
    pause(resetAt?: string, harness: Provider = "claude") {
      const s = f.session(harness);
      f.limit(f.claim(s.id), resetAt);
      return s;
    },
    /** What was pushed since last asked. */
    pushed: () =>
      store.all("pushes").map((p) => {
        store.remove("pushes", p.id);
        return [p.title, p.timed?.body ?? p.body];
      }),
    tick: (ms: number) => t.mock.timers.tick(ms),
  };
  return f;
}

test("sessions a provider limit pauses together are told once, after a minute, across projects", (t) => {
  const f = setup(t);
  const reset = at(5 * hour);
  const first = f.pause(reset);
  f.tick(30_000);
  const other = f.domain.createProject(owner, "Other");
  const second = f.session("claude", { projectId: other.id });
  f.limit(f.claim(second.id), reset);
  f.pause(reset, "codex");
  assert.deepEqual(f.pushed(), [], "none on its own, and not yet");
  f.tick(29_000);
  assert.deepEqual(f.pushed(), []);
  f.tick(1_000);
  assert.deepEqual(f.pushed(), [
    [
      "Claude limit reached",
      "2 sessions paused. They resume by themselves {when}.",
    ],
  ]);
  f.tick(30_000);
  const [codex] = f.store.all("pushes");
  assert.deepEqual(codex.timed, {
    at: reset,
    body: "1 session paused. It resumes by itself {when}.",
  });
  assert.equal(
    codex.body,
    "1 session paused. It resumes by itself when it resets.",
  );
  assert.equal(codex.tag, "limit:codex");
  assert.equal(codex.sessionId, undefined);
  // Tabs read the same decision, and say nothing about each session.
  const state = f.actions.state(owner);
  assert.deepEqual(
    state.limitNotices.map((n) => [n.provider, n.sessions, n.resetAt]),
    [
      ["claude", 2, reset],
      ["codex", 1, reset],
    ],
  );
  const listed = state.sessions.find((s) => s.id === first.id)!;
  assert.equal(listed.limited, "resumes");
  assert.equal(turnNotification("working", listed), undefined);
});

test("a limit already told stays quiet until its reset moves more than an hour", (t) => {
  const f = setup(t);
  f.pause(at(3 * hour));
  f.tick(minute);
  assert.equal(f.pushed().length, 1);
  // The same limit, and one that resets a little later.
  f.pause(at(3 * hour));
  f.pause(at(4 * hour));
  // Nor does an unknown reset meanwhile say anything new.
  f.pause();
  f.tick(minute);
  assert.deepEqual(f.pushed(), []);
  // A weekly limit after it is news, and counts everything still paused.
  f.pause(at(72 * hour));
  f.tick(minute);
  assert.deepEqual(f.pushed(), [
    [
      "Claude limit reached",
      "5 sessions paused. They resume by themselves, some {when}. The other resets are unknown, so the workbench retries every hour.",
    ],
  ]);
});

test("after a banked reset the next limit is news, and one not told yet stays untold", (t) => {
  const f = setup(t);
  const s = f.pause(at(100 * hour));
  f.tick(minute);
  assert.equal(f.pushed().length, 1);
  f.tick(hour);
  f.domain.limitReset("codex");
  assert.equal(f.store.all("limitNotices").length, 1, "another provider's");
  f.domain.limitReset("claude");
  // It runs again, and hits a limit that resets before the one refilled.
  f.limit(f.claim(s.id), at(5 * hour));
  f.tick(minute);
  assert.equal(f.pushed().length, 1);
  // Refilled before the notice went out, whether or not its reset was known.
  for (const reset of [at(50 * hour), undefined]) {
    f.domain.limitReset("claude");
    f.limit(f.claim(s.id), reset);
    f.domain.limitReset("claude");
    f.tick(minute);
    assert.deepEqual(f.pushed(), []);
  }
});

test("an unknown reset is told at most every 6 hours, and never as a known time", (t) => {
  const f = setup(t);
  const s = f.pause();
  f.tick(minute);
  const text = [
    "Claude limit reached",
    "1 session paused. It resumes by itself: the reset time is unknown, so the workbench retries every hour.",
  ];
  const [notice] = f.store.all("pushes");
  assert.equal(notice.timed, undefined);
  assert.deepEqual(f.pushed(), [text]);
  // Hourly, it resumes by itself and hits the limit again.
  const told: number[] = [];
  for (let i = 1; i <= 13; i++) {
    f.tick(hour);
    f.limit(f.claim(s.id));
    f.tick(minute);
    if (f.pushed().length) told.push(i);
  }
  assert.deepEqual(told, [6, 12]);
});

test("the news rule: known and unknown resets, before and after what was told", () => {
  const news = (last: object | undefined, reset?: string, now = start) =>
    limitIsNews(last as never, reset, now);
  assert.equal(news(undefined, at(hour)), true);
  assert.equal(news(undefined, at(0)), false, "about to resume");
  const known = { sentAt: at(0), resetAt: at(5 * hour) };
  assert.equal(news(known, at(6 * hour)), false);
  assert.equal(news(known, at(6 * hour + 1)), true);
  // The next window's limit, once that one reset.
  assert.equal(news(known, at(10 * hour), start + 5 * hour), true);
  assert.equal(news(known, undefined, start + 5 * hour), false, "within 6 h");
  assert.equal(news(known, undefined, start + 6 * hour), true);
  const weekly = { sentAt: at(0), resetAt: at(100 * hour) };
  assert.equal(news(weekly, undefined, start + 50 * hour), false);
  // Learning a reset soon after saying it is unknown is no news.
  const unknown = { sentAt: at(0) };
  assert.equal(news(unknown, at(5 * hour)), false);
  assert.equal(news(unknown, at(50 * hour)), true);
});

test("a restart neither loses nor repeats a limit's notice", (t) => {
  const f = setup(t);
  const told = [
    ["Claude limit reached", "1 session paused. It resumes by itself {when}."],
  ];
  f.pause(at(5 * hour));
  f.tick(30_000);
  // Nothing pauses after the restart, so only startup can pick the wait up.
  f.restart();
  f.tick(29_000);
  assert.deepEqual(f.pushed(), []);
  f.tick(1_000);
  assert.deepEqual(f.pushed(), told);
  f.restart();
  f.pause(at(5 * hour));
  f.tick(hour);
  assert.deepEqual(f.pushed(), []);
});

test("a limit's notice that fell due while the application was down goes out once it starts", (t) => {
  const f = setup(t);
  f.pause(at(5 * hour));
  f.restart(10 * minute);
  f.tick(1);
  assert.equal(f.pushed().length, 1);
  f.restart();
  f.tick(hour);
  assert.deepEqual(f.pushed(), []);
});

test("nothing is told when no session is still paused on the limit", (t) => {
  const f = setup(t);
  const s = f.pause(at(5 * hour));
  f.domain.archive(s.id, owner, true);
  f.tick(minute);
  assert.deepEqual(f.pushed(), []);
  assert.deepEqual(f.actions.state(owner).limitNotices, []);
  // The next one is still news.
  f.pause(at(5 * hour));
  f.tick(minute);
  assert.equal(f.pushed().length, 1);
});

test("a delivery step a limit pauses joins the notice instead of alerting", (t) => {
  const f = setup(t);
  f.store.put("projects", {
    ...f.project,
    sources: [
      {
        id: "repo",
        name: "owner/app",
        profile: "git_source",
        remote: "https://github.com/owner/app",
      },
    ],
  });
  const s = f.session("claude", {
    sourceId: "repo",
    reviewModel: model("codex"),
  });
  const turn = f.claim(s.id);
  f.domain.complete(turn.execution.id, turn.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    revision: "a".repeat(40),
  });
  f.domain.requestDelivery(s.id, owner);
  f.pushed();
  const review = f.claim(s.id);
  assert.equal(review.execution.kind, "review");
  f.limit(review, at(5 * hour));
  assert.deepEqual(f.pushed(), []);
  f.tick(minute);
  assert.deepEqual(
    f.pushed().map(([title]) => title),
    ["Codex limit reached"],
  );
});

test("a limited run that won't resume by itself alerts on its own", (t) => {
  const f = setup(t);
  // The read-only lock went on while the edit ran.
  const locked = f.session();
  const job = f.claim(locked.id);
  f.store.put("sessions", {
    ...f.store.require("sessions", locked.id),
    readOnly: true,
  });
  f.limit(job, at(5 * hour));
  assert.deepEqual(f.pushed(), [[locked.title, "Paused: resume when ready"]]);
  // Its automation was turned off while it ran, so the run is given up.
  const { automations } = f.actions;
  const a = automations.create(owner, {
    projectId: f.project.id,
    name: "Nightly",
    trigger: { kind: "schedule.fired" },
    schedule: { cron: "*/5 * * * *", tz: "UTC" },
    action: { prompt: "Upgrade", mode: "build", model: model("claude") },
    grant: "build",
  } as never);
  const run = automations.runNow(owner, a.id, "now");
  const work = f.claim(run.sessionId!);
  f.store.put("automations", {
    ...f.store.require("automations", a.id),
    enabled: false,
  });
  f.limit(work, at(5 * hour));
  assert.equal(
    f.store.require("executions", work.execution.id).resumeHeld,
    true,
  );
  assert.deepEqual(
    f.pushed().map(([, body]) => body),
    ["Paused: resume when ready"],
  );
  const listed = f.actions
    .state(owner)
    .sessions.find((s) => s.id === run.sessionId)!;
  assert.equal(
    turnNotification("working", listed),
    "Paused: resume when ready",
  );
  f.tick(minute);
  assert.deepEqual(f.pushed(), [], "neither is part of a limit's notice");
});

test("a limited session that stops resuming by itself alerts then, before or after the notice", (t) => {
  const f = setup(t);
  const listed = (id: string) =>
    f.actions.state(owner).sessions.find((s) => s.id === id)!;
  const lock = (id: string, readOnly = true) => {
    const before = listed(id);
    f.actions.updateSession(owner, id, { readOnly });
    return heldNotification(before, listed(id));
  };
  const alert = "Paused: resume when ready";
  const early = f.pause(at(5 * hour));
  f.tick(30_000);
  assert.equal(lock(early.id), alert, "tabs");
  assert.deepEqual(f.pushed(), [[early.title, alert]]);
  f.tick(30_000);
  assert.deepEqual(f.pushed(), [], "nothing left for the notice");
  // After the notice said it resumes by itself; and once only.
  const late = f.pause(at(5 * hour));
  f.tick(minute);
  assert.equal(f.pushed().length, 1);
  assert.equal(lock(late.id), alert);
  assert.deepEqual(f.pushed(), [[late.title, alert]]);
  f.actions.updateSession(owner, late.id, { title: "Renamed" });
  assert.deepEqual(f.pushed(), []);
  // Its run was given up while it waited.
  const held = f.pause(at(5 * hour));
  const run = f.store.require("sessions", held.id).limitedRun!;
  f.store.put("executions", {
    ...f.store.require("executions", run),
    resumeHeld: true,
  });
  assert.deepEqual(f.pushed(), [[held.title, alert]]);
  // On purpose: Stop, manual control and archiving stay quiet.
  for (const end of [
    (id: string) => f.domain.interrupt(id, owner),
    (id: string) => f.domain.interrupt(id, owner, true),
    (id: string) => f.domain.archive(id, owner, true),
  ]) {
    const s = f.pause(at(5 * hour));
    end(s.id);
    assert.notEqual(f.store.require("sessions", s.id).limited, "held");
    assert.deepEqual(f.pushed(), []);
  }
});

test("known and unknown resets together: neither speaks for the other", (t) => {
  const f = setup(t);
  f.pause(at(5 * hour));
  f.pause();
  f.tick(minute);
  const [notice] = f.store.all("pushes");
  assert.equal(notice.timed?.at, at(5 * hour));
  assert.deepEqual(f.pushed(), [
    [
      "Claude limit reached",
      "2 sessions paused. They resume by themselves, some {when}. The other resets are unknown, so the workbench retries every hour.",
    ],
  ]);
  // A reset that passes as the notice is due leaves only the unknown one.
  f.pause(at(2 * minute), "codex");
  f.pause(undefined, "codex");
  f.tick(minute);
  assert.deepEqual(f.pushed(), [
    [
      "Codex limit reached",
      "1 session paused. It resumes by itself: the reset time is unknown, so the workbench retries every hour.",
    ],
  ]);
});

test("a report-back turn a limit pauses stays quiet and out of the count", (t) => {
  const f = setup(t);
  const s = f.session();
  const opening = f.claim(s.id);
  f.domain.complete(opening.execution.id, opening.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
  });
  f.pushed();
  f.domain.reportToWorkspace(
    owner,
    { sessionId: s.id },
    "### Another session\nOutcome: the turn finished",
  );
  const report = f.claim(s.id);
  assert.equal(report.session.reportTurn, true);
  f.limit(report, at(5 * hour));
  f.tick(minute);
  assert.deepEqual(f.pushed(), []);
  assert.deepEqual(f.actions.state(owner).limitNotices, []);
  f.pause(at(5 * hour));
  f.tick(minute);
  assert.deepEqual(
    f.pushed().map(([, body]) => body),
    ["1 session paused. It resumes by itself {when}."],
  );
});

test("Stop and manual control pause quietly; a lost worker still alerts", (t) => {
  const f = setup(t);
  for (const handoff of [false, true]) {
    const s = f.session();
    const job = f.claim(s.id);
    f.domain.interrupt(s.id, owner, handoff);
    f.domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "paused",
      output: "",
      error: "Stopped",
    });
    assert.deepEqual(f.pushed(), []);
    const listed = f.store.require("sessions", s.id);
    assert.equal(listed.status, "paused");
    assert.equal(turnNotification("working", listed), undefined);
  }
  // Resumed after a Stop, a later pause nobody asked for is news again.
  const s = f.session();
  const stopped = f.claim(s.id);
  f.domain.interrupt(s.id, owner);
  f.domain.complete(stopped.execution.id, stopped.execution.leaseToken!, {
    status: "paused",
    output: "",
  });
  f.domain.resume(s.id, owner);
  const job = f.claim(s.id);
  f.store.put("executions", {
    ...f.store.require("executions", job.execution.id),
    leaseExpiresAt: at(-hour),
  });
  f.domain.recover();
  assert.deepEqual(f.pushed(), [[s.title, "Paused: resume when ready"]]);
});

test("a limit's reset is written in the reader's own time, with its day unless today", async () => {
  const local = (day: number, h: number) =>
    new Date(2026, 10, day, h).toISOString();
  const now = new Date(2026, 10, 19, 12);
  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  assert.equal(resetMoment(local(19, 17), now), `at ${time(local(19, 17))}`);
  const later = resetMoment(local(21, 17), now);
  assert.match(later, /^on .*21.* at /);
  assert.ok(later.endsWith(time(local(21, 17))));

  // The service worker, which can't import it, writes the same.
  const handlers: Record<string, (event: object) => void> = {};
  const shown: { title: string; body: string }[] = [];
  runInNewContext(
    readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"),
    {
      Date,
      self: {
        addEventListener: (name: string, fn: (event: object) => void) =>
          (handlers[name] = fn),
        registration: {
          showNotification: async (title: string, { body }: { body: string }) =>
            void shown.push({ title, body }),
        },
      },
    },
  );
  for (const ahead of [0, 3 * 24 * hour]) {
    const resetAt = new Date(Date.now() + ahead).toISOString();
    const notice = { provider: "claude" as const, sessions: 6, resetAt };
    let done: Promise<void> | undefined;
    handlers.push({
      data: {
        json: () => ({
          ...limitNotification(notice),
          timed: {
            at: resetAt,
            body: limitNotification(notice, "{when}").body,
          },
        }),
      },
      waitUntil: (p: Promise<void>) => (done = p),
    });
    await done;
    assert.deepEqual(
      shown.pop(),
      limitNotification(notice, resetMoment(resetAt)),
    );
  }
});
