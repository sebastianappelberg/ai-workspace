import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Domain } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { createActions } from "../server/actions.ts";
import type { Gateway } from "../server/gateway.ts";
import { createSubSessions } from "../server/sub-sessions.ts";
import { authorityOf } from "../server/authority.ts";
import {
  deliveryNotification,
  mergeNotification,
  turnNotification,
} from "../shared/notifications.ts";
import { subSessionLimits, type Job } from "../shared/types.ts";
import { terminalBlocked } from "../shared/terminal.ts";
import { closeAfterTest, configured } from "./fixtures.ts";
import { deliverySignal, signals } from "../server/signals.ts";
import { putDelivery } from "../server/domain/helpers.ts";
import { contextFor } from "../server/turn-context.ts";
import { foldTree, sessionTree } from "../web/session-tree.ts";

function setup(t: TestContext) {
  const domain = new Domain(closeAfterTest(t, new Store()));
  const store = configured(domain.store);
  const tools = createSubSessions(store, domain);
  const project = domain.createProject("owner", "App");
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
  const parent = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Build the importer in steps",
    requestId: "parent",
    mode: "build",
    typed: true,
  });
  const claim = (sessionId: string) => {
    const job = domain.claim();
    assert.equal(job?.session.id, sessionId);
    return job!;
  };
  const finish = (job: Job, output = "Done") =>
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output,
    });
  const call = (job: Job, action: string, input?: unknown) =>
    tools.run(job.execution.id, job.execution.leaseToken!, action, input);
  const queued = (sessionId: string) =>
    store
      .list("executions", { sessionId, status: "queued" })
      .map((e) => ({ e, m: store.require("messages", e.messageId) }));
  return { store, domain, tools, project, parent, claim, finish, call, queued };
}

test("a Build turn starts a sub-session that acts for the parent and talks to the owner itself", (t) => {
  const f = setup(t);
  const turn = f.claim(f.parent.id);
  const { result, title } = f.call(turn, "start", { prompt: "Step 1" });
  assert.match(title!, /Started sub-session/);
  const child = f.store.require("sessions", String(result.sessionId));
  assert.equal(child.parentId, f.parent.id);
  assert.equal(child.sourceId, "repo");
  // It acts for the parent: the owner's session, so no origin, and the
  // parent agent's message isn't the owner's typing but marked as its own.
  assert.equal(child.origin, undefined);
  const [asked] = f.queued(child.id);
  assert.equal(asked.m.typed, undefined);
  assert.deepEqual(asked.m.fromSession, { sessionId: f.parent.id });
  assert.equal(asked.e.editable, true);
  // The parent's turns see it.
  assert.deepEqual(
    f.tools
      .context(f.store.require("sessions", f.parent.id))
      .subSessions?.map((s) => s.id),
    [child.id],
  );
  assert.deepEqual(f.tools.context(child).parent, {
    id: f.parent.id,
    title: f.parent.title,
  });
  f.finish(turn);
  // Not awaited, its turn wakes nobody; an agent asked, so it ends quietly.
  const work = f.claim(child.id);
  assert.equal(work.session.toParent, undefined);
  f.finish(work, "Step 1 is built");
  assert.equal(
    turnNotification("working", f.store.require("sessions", child.id)),
    undefined,
  );
  assert.equal(f.queued(f.parent.id).length, 0);
});

test("a parent awaits its sub-sessions and continues once, when all have stopped", (t) => {
  const f = setup(t);
  const turn = f.claim(f.parent.id);
  const a = String(
    f.call(turn, "start", { prompt: "Plan A" }).result.sessionId,
  );
  const b = String(
    f.call(turn, "start", { prompt: "Plan B" }).result.sessionId,
  );
  const awaited = f.call(turn, "await", { sessionIds: [a, b] });
  assert.deepEqual(awaited.result.awaiting, [a, b]);
  assert.match(awaited.title!, /Awaiting 2 sub-sessions/);
  assert.equal(
    (
      f.tools.context(f.store.require("sessions", f.parent.id)).subSessions as {
        awaited?: boolean;
      }[]
    ).every((s) => s.awaited),
    true,
  );
  f.finish(turn, "Started both plans");
  // A finishes quietly: the parent's continuation will tell the owner.
  const long = `Plan A is ready.\n\n${"x".repeat(30_000)}\n\nStrict or lenient?`;
  f.finish(f.claim(a), long);
  assert.equal(f.store.require("sessions", a).toParent, true);
  assert.equal(
    turnNotification("working", f.store.require("sessions", a)),
    undefined,
  );
  assert.equal(f.queued(f.parent.id).length, 0, "B still works");
  // B asks a question: it alerts the owner itself, and ends the await.
  const asking = f.claim(b);
  f.domain.complete(asking.execution.id, asking.execution.leaseToken!, {
    status: "succeeded",
    output: "Plan B is ready.\n\nWhich default priority?",
    question: true,
  });
  assert.equal(
    turnNotification("working", f.store.require("sessions", b)),
    "Agent has a question",
  );
  const [next, ...rest] = f.queued(f.parent.id);
  assert.equal(rest.length, 0, "one continuation for both");
  assert.equal(f.store.require("sessions", f.parent.id).awaiting, undefined);
  assert.equal(next.m.report, true);
  assert.equal(next.m.mode, "build");
  assert.equal(next.m.origin, undefined);
  assert.equal(next.m.typed, undefined);
  assert.equal(next.e.editable, true);
  assert.deepEqual(
    next.m.reports?.map((r) => [r.sessionId, r.outcome, r.gist]),
    [
      [a, "finished", "Plan A is ready."],
      [b, "question", "Plan B is ready."],
    ],
  );
  // The reply's end, where its questions are, survives a long reply.
  assert.match(next.m.content, /Strict or lenient\?/);
  assert.match(next.m.content, /operation sessions read returns the whole/);
  assert.match(next.m.content, /Which default priority\?/);
  // The continuation is an ordinary turn of the parent: it alerts the owner.
  const continuing = f.claim(f.parent.id);
  assert.equal(continuing.session.reportTurn, undefined);
  assert.equal(
    contextFor(
      continuing,
      { worker: { status: "ready" } },
      { status: "ready" },
    ).messages.at(-1)?.reportBack,
    true,
  );
  // Reading A returns its whole reply, page by page.
  const read = f.call(continuing, "read", { sessionId: a }).result as {
    untrustedLatestReply: {
      length: number;
      content: string;
      nextOffset?: number;
    };
  };
  assert.equal(read.untrustedLatestReply.length, long.length);
  assert.equal(read.untrustedLatestReply.nextOffset, undefined);
  assert.match(read.untrustedLatestReply.content, /Strict or lenient\?$/);
  f.finish(continuing);
  assert.equal(
    turnNotification("working", f.store.require("sessions", f.parent.id)),
    "Turn finished",
  );
});

test("an await ends on a delivery's outcome or an archive, and Stop cancels it", (t) => {
  const f = setup(t);
  const turn = f.claim(f.parent.id);
  const child = String(
    f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
  );
  const other = String(
    f.call(turn, "start", { prompt: "Step 2" }).result.sessionId,
  );
  f.finish(turn);
  f.finish(f.claim(child));
  f.finish(f.claim(other));
  // Both stopped already: nothing to await.
  f.domain.message(f.parent.id, "owner", {
    content: "Merge step 1, then archive step 2",
    attachments: [],
    requestId: "next",
    mode: "build",
    typed: true,
  });
  const next = f.claim(f.parent.id);
  assert.deepEqual(
    f.call(next, "await", { sessionIds: [child] }).result.awaiting,
    [],
  );
  // A delivery still under way keeps it working.
  const d = f.domain.requestDelivery(child, "owner", undefined, "draft_pr");
  for (const { e } of f.queued(child))
    f.store.put("executions", { ...e, status: "failed" });
  f.store.put("sessions", {
    ...f.store.require("sessions", child),
    status: "idle",
  });
  f.store.put("deliveries", {
    ...f.store.require("deliveries", d.id),
    status: "reviewing",
  });
  assert.deepEqual(
    f.call(next, "await", { sessionIds: [child] }).result.awaiting,
    [child],
  );
  f.finish(next);
  f.store.put("deliveries", {
    ...f.store.require("deliveries", d.id),
    status: "ready",
  });
  f.domain.updateDelivery(d.id, { status: "merged" });
  const [merged] = f.queued(f.parent.id);
  assert.deepEqual(
    merged.m.reports?.map((r) => [r.outcome, r.gist]),
    [["merged", "The draft PR merged"]],
  );
  // Archiving an awaited sub-session ends the await too.
  const archiving = f.claim(f.parent.id);
  f.call(archiving, "message", { sessionId: other, content: "One more" });
  f.call(archiving, "await", { sessionIds: [other] });
  f.call(archiving, "archive", { sessionId: other });
  f.finish(archiving);
  const [archived] = f.queued(f.parent.id);
  assert.deepEqual(
    archived.m.reports?.map((r) => r.outcome),
    ["archived"],
  );
  f.finish(f.claim(f.parent.id));
  // Stop cancels an await: nothing continues it.
  const stopping = (() => {
    f.domain.message(f.parent.id, "owner", {
      content: "Step 1 again",
      attachments: [],
      requestId: "again",
      mode: "build",
      typed: true,
    });
    return f.claim(f.parent.id);
  })();
  const third = String(
    f.call(stopping, "start", { prompt: "Step 3" }).result.sessionId,
  );
  f.call(stopping, "await", { sessionIds: [third] });
  f.finish(stopping);
  const last = f.claim(third);
  f.domain.interrupt(f.parent.id, "owner");
  assert.equal(f.store.require("sessions", f.parent.id).awaiting, undefined);
  f.finish(last);
  assert.equal(f.queued(f.parent.id).length, 0);
  assert.equal(
    turnNotification("working", f.store.require("sessions", third)),
    undefined,
  );
});

test("metrics count what a parent's agent starts and delivers as its own, not the owner's", (t) => {
  const f = setup(t);
  const metrics = (id: string) =>
    f.domain.metrics("owner").sessions.find((s) => s.sessionId === id)!;
  let turn = f.claim(f.parent.id);
  const child = String(
    f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
  );
  f.finish(turn);
  f.finish(f.claim(child));
  for (const action of [
    "open_draft_pr",
    "retry_review",
    "merge_main",
    "review_fix",
  ]) {
    f.domain.message(f.parent.id, "owner", {
      content: action,
      attachments: [],
      requestId: action,
      mode: "build",
      typed: true,
    });
    turn = f.claim(f.parent.id);
    f.call(turn, action, { sessionId: child });
    const [{ e, m }] = f.queued(child);
    assert.deepEqual(m.fromSession, { sessionId: f.parent.id }, action);
    f.finish(turn);
    // Its step stops, and leaves the draft PR open only for the retry.
    f.store.put("executions", { ...e, status: "failed" });
    f.store.put("sessions", {
      ...f.store.require("sessions", child),
      status: "idle",
    });
    for (const d of f.store.all("deliveries", { sessionId: child }))
      f.store.put("deliveries", {
        ...d,
        status: action === "open_draft_pr" ? "blocked" : "closed",
      });
  }
  assert.equal(metrics(child).startedBy, "session");
  assert.deepEqual(metrics(child).ownerMessages, {});
  assert.equal(metrics(f.parent.id).startedBy, "owner");
  assert.deepEqual(metrics(f.parent.id).ownerMessages, { edit: 5 });
  // The owner's own request on the sub-session is still theirs.
  f.domain.requestMerge(child, "owner", "mine");
  assert.deepEqual(metrics(child).ownerMessages, { merge: 1 });
});

test("the owner's own turn in an awaited sub-session tells the owner", (t) => {
  const f = setup(t);
  const turn = f.claim(f.parent.id);
  const child = String(
    f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
  );
  f.call(turn, "await", { sessionIds: [child] });
  f.finish(turn);
  f.domain.message(child, "owner", {
    content: "Rename it",
    attachments: [],
    requestId: "typed",
    mode: "build",
    typed: true,
  });
  f.finish(f.claim(child));
  const owners = f.claim(child);
  assert.equal(owners.session.toParent, undefined);
  f.finish(owners);
  assert.equal(
    turnNotification("working", f.store.require("sessions", child)),
    "Turn finished",
  );
});

/** What the owner is told, by session, as push hears it. */
function told(f: ReturnType<typeof setup>) {
  const seen: { sessionId?: string; kind: string; summary?: string }[] = [];
  signals(f.store).subscribe("told", ({ sessionId, kind, summary }) =>
    seen.push({ sessionId, kind, summary }),
  );
  return (sessionId: string) =>
    seen
      .splice(0)
      .filter((x) => x.sessionId === sessionId)
      .map((x) => [x.kind, x.summary]);
}

test("a parent's turn that finishes while it awaits stays quiet; its continuation alerts", (t) => {
  const f = setup(t);
  const heard = told(f);
  const turn = f.claim(f.parent.id);
  const child = String(
    f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
  );
  f.call(turn, "await", { sessionIds: [child] });
  f.finish(turn);
  assert.deepEqual(heard(f.parent.id), [["turn.finished", undefined]]);
  f.finish(f.claim(child));
  heard(f.parent.id);
  f.finish(f.claim(f.parent.id));
  assert.deepEqual(heard(f.parent.id), [["turn.finished", "Turn finished"]]);
});

test("a waiting parent's reply to the owner's own message alerts, unless it awaits again itself", (t) => {
  const f = setup(t);
  const heard = told(f);
  const turn = f.claim(f.parent.id);
  const child = String(
    f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
  );
  f.call(turn, "await", { sessionIds: [child] });
  f.finish(turn);
  // The sub-session keeps working throughout.
  const work = f.claim(child);
  heard(f.parent.id);
  /** One turn of the waiting parent: what push says, which tabs must share. */
  const reply = (typed: boolean, during?: (job: Job) => void) => {
    f.domain.message(f.parent.id, "owner", {
      content: "How is it going?",
      attachments: [],
      requestId: crypto.randomUUID(),
      mode: "build",
      ...(typed
        ? { typed: true }
        : { intent: "edit", fromSession: { sessionId: "above" } }),
    });
    const job = f.claim(f.parent.id);
    during?.(job);
    f.finish(job);
    const s = f.store.require("sessions", f.parent.id);
    assert.ok(s.awaiting, "the await still stands");
    const [[kind, summary], ...rest] = heard(f.parent.id);
    assert.equal(kind, "turn.finished");
    assert.equal(rest.length, 0);
    assert.equal(turnNotification("working", s), summary);
    return summary;
  };
  assert.equal(reply(true), "Turn finished");
  assert.equal(reply(false), undefined, "nobody typed it");
  assert.equal(
    reply(true, (job) => f.call(job, "await", { sessionIds: [child] })),
    undefined,
    "it replaced the await",
  );
  assert.equal(reply(true), "Turn finished", "the replaced await is earlier");
  // The continuation alerts as ever.
  f.finish(work);
  heard(f.parent.id);
  f.finish(f.claim(f.parent.id));
  assert.deepEqual(heard(f.parent.id), [["turn.finished", "Turn finished"]]);
});

test("only the continuation that completes a job the owner typed alerts, however often it awaits", (t) => {
  const f = setup(t);
  const heard = told(f);
  const finished = (sessionId: string) =>
    heard(sessionId).filter(([kind]) => kind === "turn.finished");
  const start = (job: Job) => {
    const { sessionId } = f.call(job, "start", { prompt: "A step" }).result;
    f.call(job, "await", { sessionIds: [sessionId] });
    return String(sessionId);
  };
  const quiet = [["turn.finished", undefined]],
    loud = [["turn.finished", "Turn finished"]];
  // The owner typed the parent's first message.
  let turn = f.claim(f.parent.id);
  let child = start(turn);
  f.finish(turn);
  assert.deepEqual(finished(f.parent.id), quiet);
  for (let i = 0; i < 2; i++) {
    f.finish(f.claim(child));
    turn = f.claim(f.parent.id);
    child = start(turn);
    heard(f.parent.id);
    f.finish(turn);
    assert.deepEqual(finished(f.parent.id), quiet, "it awaits again");
  }
  // An agent's message in between ends quietly, and the job still alerts.
  f.domain.message(f.parent.id, "owner", {
    content: "Also this",
    attachments: [],
    requestId: "agent",
    mode: "build",
    intent: "edit",
    fromSession: { sessionId: "above" },
  });
  f.finish(f.claim(child));
  const [mine, continuation] = [f.claim(f.parent.id), f.queued(f.parent.id)];
  assert.equal(continuation.length, 1);
  f.finish(mine);
  assert.deepEqual(finished(f.parent.id), quiet, "the job goes on");
  f.finish(f.claim(f.parent.id));
  assert.deepEqual(finished(f.parent.id), loud);

  // One an agent started ends quietly, with or without an await.
  const agents = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "From an agent",
    requestId: "agents",
    mode: "build",
    intent: "edit",
    fromSession: { sessionId: "above" },
  }).id;
  turn = f.claim(agents);
  child = start(turn);
  f.finish(turn);
  f.finish(f.claim(child));
  heard(agents);
  f.finish(f.claim(agents));
  assert.deepEqual(finished(agents), quiet);
});

test("an agent's turn that replaces the await of the owner's job completes it", (t) => {
  for (const stopped of [false, true]) {
    const f = setup(t);
    const heard = told(f);
    const turn = f.claim(f.parent.id);
    const start = () =>
      String(f.call(turn, "start", { prompt: "A step" }).result.sessionId);
    const [a, b] = [start(), start()];
    f.call(turn, "await", { sessionIds: [a, b] });
    f.finish(turn);
    f.finish(f.claim(a));
    const work = f.claim(b);
    f.domain.message(f.parent.id, "owner", {
      content: "Only wait for one",
      attachments: [],
      requestId: "agent",
      mode: "build",
      intent: "edit",
      fromSession: { sessionId: "above" },
    });
    const agents = f.claim(f.parent.id);
    f.call(agents, "await", { sessionIds: [stopped ? a : b] });
    heard(f.parent.id);
    f.finish(agents);
    const ended = heard(f.parent.id);
    if (!stopped) {
      assert.deepEqual(ended, [["turn.finished", undefined]]);
      f.finish(work);
      heard(f.parent.id);
      f.finish(f.claim(f.parent.id));
      assert.deepEqual(heard(f.parent.id), [
        ["turn.finished", "Turn finished"],
      ]);
    } else assert.deepEqual(ended, [["turn.finished", "Turn finished"]]);
  }
});

test("a turn whose awaited work stops before it ends leaves the news to its continuation", (t) => {
  const f = setup(t);
  const heard = told(f);
  const turn = f.claim(f.parent.id);
  const child = String(
    f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
  );
  f.call(turn, "await", { sessionIds: [child] });
  f.finish(f.claim(child));
  heard(f.parent.id);
  f.finish(turn);
  assert.deepEqual(heard(f.parent.id), [["turn.finished", undefined]]);
  f.finish(f.claim(f.parent.id));
  assert.deepEqual(heard(f.parent.id), [["turn.finished", "Turn finished"]]);
});

test("an awaited sub-session's delivery leaves its outcome to the parent, also the last to stop", (t) => {
  const outcomes = {
    // A sub-session's merge alerts nobody, whoever asked for it.
    merged: undefined,
    draft: "Draft PR ready",
    blocked: "Draft PR failed",
    // A failed review stops it from inside its own step's transaction.
    review: "Draft PR failed",
  };
  // What a tab says that last saw the review running. Unless a stopped
  // delivery speaks for it, that is the review's end, as ever.
  const skippedTo = {
    merged: undefined,
    draft: "Review ready",
    blocked: "Draft PR failed",
    review: "Draft PR failed",
  };
  const deliver = (
    outcome: keyof typeof outcomes,
    how: { await?: boolean; owner?: boolean; stop?: boolean },
  ) => {
    const f = setup(t);
    // A merged session that stays open is still in the tabs' list.
    f.store.put("projects", {
      ...f.store.require("projects", f.project.id),
      archiveOnMerge: false,
    });
    const turn = f.claim(f.parent.id);
    const child = String(
      f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
    );
    f.finish(turn);
    f.finish(f.claim(child));
    f.domain.message(f.parent.id, "owner", {
      content: "Deliver it",
      attachments: [],
      requestId: "deliver",
      mode: "build",
      typed: true,
    });
    const asking = f.claim(f.parent.id);
    if (how.owner) f.domain.requestDelivery(child, "owner");
    else f.call(asking, "open_draft_pr", { sessionId: child });
    if (how.await) f.call(asking, "await", { sessionIds: [child] });
    f.finish(asking);
    if (how.stop) f.domain.interrupt(f.parent.id, "owner");
    const [d] = f.store.all("deliveries", { sessionId: child });
    const review = f.claim(child);
    const heard = told(f);
    if (outcome === "review") {
      // Not a verdict it can retry: the owner asked it to stop.
      f.store.put("executions", {
        ...f.store.require("executions", review.execution.id),
        interruptRequested: true,
      });
      f.domain.complete(review.execution.id, review.execution.leaseToken!, {
        status: "failed",
        output: "",
        error: "Crashed",
      });
    } else {
      f.domain.complete(review.execution.id, review.execution.leaseToken!, {
        status: "succeeded",
        output: "Reviewed",
        revision: "a".repeat(40),
        review: { passed: true, findings: [], items: [] },
      });
      heard(child);
      if (outcome === "draft")
        f.store.transaction(() =>
          putDelivery(f.store, {
            ...f.store.require("deliveries", d.id),
            status: "draft",
          }),
        );
      else f.domain.updateDelivery(d.id, { status: outcome });
    }
    const after = f.store.require("deliveries", d.id);
    const s = f.store.require("sessions", child);
    // The await is over by now, as a tab's late snapshot would find it.
    assert.equal(f.store.require("sessions", f.parent.id).awaiting, undefined);
    assert.equal(f.queued(f.parent.id).length, how.await && !how.stop ? 1 : 0);
    const tab =
      outcome === "merged"
        ? mergeNotification(s)
        : deliveryNotification("ready", deliverySignal(f.store, after), s);
    const quiet = how.await && !how.stop && !how.owner;
    const push = heard(child).filter(([kind]) => kind!.startsWith("delivery."));
    assert.equal(push.length, 1, "the signal is raised either way");
    // Automations still read what happened to a merge no push tells.
    if (outcome !== "merged")
      assert.equal(push[0][1], tab, "push and tabs agree");
    else assert.equal(push[0][1], quiet ? undefined : "Merged");
    const actions = createActions(f.store, f.domain, {} as Gateway);
    const skipped = () => {
      const listed = actions
        .state("owner")
        .sessions.find((x) => x.id === child)!;
      return (
        turnNotification("working", listed) ??
        (listed.delivery &&
          deliveryNotification("reviewing", listed.delivery, listed))
      );
    };
    const late = quiet ? undefined : skippedTo[outcome];
    assert.equal(skipped(), late, `${outcome}, a tab that skipped to it`);
    if (outcome === "draft") {
      // GitHub's checks finish after the parent has continued.
      f.domain.updateDelivery(d.id, { status: "owner_review" });
      assert.equal(skipped(), late, "a tab that skipped past the draft");
    }
    return tab;
  };
  for (const [outcome, notice] of Object.entries(outcomes) as [
    keyof typeof outcomes,
    string | undefined,
  ][]) {
    assert.equal(deliver(outcome, { await: true }), undefined, outcome);
    assert.equal(deliver(outcome, {}), notice, `${outcome}, never awaited`);
    assert.equal(
      deliver(outcome, { await: true, stop: true }),
      notice,
      `${outcome}, await cancelled`,
    );
    assert.equal(
      deliver(outcome, { await: true, owner: true }),
      notice,
      `${outcome}, asked for by the owner`,
    );
  }
});

test("CI failing after an awaited merge still alerts", (t) => {
  const f = setup(t);
  const turn = f.claim(f.parent.id);
  const child = String(
    f.call(turn, "start", { prompt: "Step 1" }).result.sessionId,
  );
  f.finish(turn);
  f.finish(f.claim(child));
  const d = f.domain.requestDelivery(child, "owner");
  const ci = {
    revision: "a".repeat(40),
    status: "pending" as const,
    startedAt: "",
    runs: [],
    failures: [],
  };
  const merged = f.store.put("deliveries", {
    ...d,
    status: "merged",
    toParent: true,
    ci,
  } as never);
  const heard = told(f);
  f.store.put("deliveries", {
    ...merged,
    ci: { ...ci, status: "failed" },
  } as never);
  const [[kind, summary]] = heard(child);
  assert.equal(kind, "ci.failed_after_merge");
  assert.ok(summary);
});

test("sub-sessions are scoped to the tree, change only from Build turns, and keep their limits", (t) => {
  const f = setup(t);
  const other = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Unrelated",
    requestId: "other",
  });
  const turn = f.claim(f.parent.id);
  f.finish(f.claim(other.id));
  assert.throws(
    () => f.call(turn, "read", { sessionId: other.id }),
    /Not a sub-session/,
  );
  assert.throws(
    () => f.call(turn, "message", { sessionId: other.id, content: "Hi" }),
    /Not a sub-session/,
  );
  assert.throws(() => f.call(turn, "nope"), /Unknown sessions action/);
  const ids = Array.from({ length: subSessionLimits.open }, (_, i) =>
    String(f.call(turn, "start", { prompt: `Step ${i}` }).result.sessionId),
  );
  assert.throws(
    () => f.call(turn, "start", { prompt: "One more" }),
    /at most 10 open sub-sessions/,
  );
  assert.equal(
    (f.call(turn, "list").result.sessions as unknown[]).length,
    subSessionLimits.open,
  );
  const read = f.call(turn, "read", { sessionId: ids[0] }).result;
  assert.equal(read.id, ids[0]);
  assert.ok(Array.isArray(read.untrustedMessages));
  // Archiving the parent archives its open sub-sessions.
  f.finish(turn);
  // Deepest nesting: a chain of sub-sessions stops at the limit.
  let at = f.store.require("sessions", ids[0]);
  for (let level = 1; level < subSessionLimits.depth; level++)
    at = f.domain.createSession("owner", {
      projectId: f.project.id,
      prompt: `Level ${level + 1}`,
      requestId: `level-${level}`,
      mode: "plan",
      intent: "discuss",
      parentId: at.id,
    });
  assert.throws(
    () =>
      f.domain.createSession("owner", {
        projectId: f.project.id,
        prompt: "Too deep",
        requestId: "deep",
        mode: "plan",
        intent: "discuss",
        parentId: at.id,
      }),
    /at most 3 levels deep/,
  );
  // Running work in the tree must stop before the tree is archived.
  const busy = f.domain.claim()!;
  assert.notEqual(busy.session.id, f.parent.id);
  assert.throws(
    () => f.domain.archive(f.parent.id, "owner", true),
    /Stop its sub-session/,
  );
  f.finish(busy);
  f.domain.archive(f.parent.id, "owner", true);
  for (const id of [...ids, at.id])
    assert.ok(f.store.require("sessions", id).archivedAt, id);
  // Restoring brings back only the parent.
  f.domain.archive(f.parent.id, "owner", false);
  assert.ok(f.store.require("sessions", ids[0]).archivedAt);
});

test("a Plan turn reads, starts and awaits sub-sessions that only plan, and builds or delivers nothing", (t) => {
  const f = setup(t);
  const build = f.claim(f.parent.id);
  const built = String(
    f.call(build, "start", { prompt: "Step 0" }).result.sessionId,
  );
  f.finish(build);
  f.finish(f.claim(built));
  f.domain.message(f.parent.id, "owner", {
    content: "Plan it in two sessions",
    attachments: [],
    requestId: "plan",
    mode: "plan",
    typed: true,
  });
  const turn = f.claim(f.parent.id);
  assert.equal(turn.execution.editable, false);
  assert.deepEqual(
    (f.call(turn, "list").result.sessions as { id: string }[]).map((s) => s.id),
    [built],
  );
  // Starting defaults to plan mode, and plan mode is all it may ask for.
  const child = String(
    f.call(turn, "start", { prompt: "Plan step 1" }).result.sessionId,
  );
  const [asked] = f.queued(child);
  assert.equal(asked.m.mode, "plan");
  assert.equal(asked.e.editable, false);
  assert.throws(
    () => f.call(turn, "start", { prompt: "Build it", mode: "build" }),
    /only in plan mode/,
  );
  f.call(turn, "message", { sessionId: built, content: "Plan the next step" });
  assert.equal(f.queued(built)[0].m.mode, "plan");
  assert.deepEqual(f.queued(built)[0].m.fromSession, {
    sessionId: f.parent.id,
  });
  assert.throws(
    () =>
      f.call(turn, "message", {
        sessionId: built,
        content: "Build it",
        mode: "build",
      }),
    /only in plan mode/,
  );
  for (const action of ["resume", "merge_main", "open_draft_pr", "review_fix"])
    assert.throws(
      () => f.call(turn, action, { sessionId: built }),
      /only from a Build or Orchestrate turn/,
    );
  // It can await what it started: its continuation plans too.
  assert.deepEqual(
    f.call(turn, "await", { sessionIds: [child] }).result.awaiting,
    [child],
  );
  assert.equal(f.store.require("sessions", f.parent.id).awaiting?.mode, "plan");
  // A message that would wake a held delivery resumes it: Build only.
  f.domain.requestDelivery(built, "owner", undefined, "draft_pr");
  f.store.put("sessions", {
    ...f.store.require("sessions", built),
    status: "paused",
  });
  assert.equal(f.domain.deliveryHeld(built), true);
  assert.throws(
    () => f.call(turn, "message", { sessionId: built, content: "Retry" }),
    /resume the sub-session's delivery/,
  );
  // It can stop and archive, which build nothing: here a mistaken start.
  const mistaken = String(
    f.call(turn, "start", { prompt: "test" }).result.sessionId,
  );
  f.call(turn, "stop", { sessionId: mistaken });
  f.call(turn, "archive", { sessionId: mistaken });
  assert.ok(f.store.require("sessions", mistaken).archivedAt);
  // The read-only lock refuses even plan-mode starts.
  f.store.put("sessions", {
    ...f.store.require("sessions", f.parent.id),
    readOnly: true,
  });
  assert.throws(
    () => f.call(turn, "start", { prompt: "Plan step 2" }),
    /without the read-only lock/,
  );
});

test("work for a sub-session carries who the parent acts for, without its report requests", () => {
  assert.deepEqual(
    authorityOf({
      kind: "workspace",
      sessionId: "ws",
      executionId: "e",
      reportBack: { requestedAt: "now" },
    }),
    { kind: "workspace", sessionId: "ws", executionId: "e" },
  );
  assert.deepEqual(
    authorityOf({
      kind: "automation",
      automationId: "a",
      runId: "r",
      grant: "build",
      depth: 1,
      via: { sessionId: "ws", reportBack: { requestedAt: "now" } },
    }),
    {
      kind: "automation",
      automationId: "a",
      runId: "r",
      grant: "build",
      depth: 1,
      via: { sessionId: "ws" },
    },
  );
  assert.equal(authorityOf(undefined), undefined);
});

test("the sidebar lists each sub-session under its parent, oldest first", () => {
  const s = (id: string, createdAt: string, parentId?: string) => ({
    id,
    createdAt,
    ...(parentId && { parentId }),
  });
  assert.deepEqual(
    sessionTree([
      s("b2", "4", "a"),
      s("a", "1"),
      s("c", "2"),
      s("b1", "3", "a"),
      s("d1", "5", "b1"),
      // Its parent is archived, so it isn't listed: the row stands alone.
      s("orphan", "6", "gone"),
    ]).map((r) => `${"-".repeat(r.depth)}${r.session.id}`),
    ["a", "-b1", "--d1", "-b2", "c", "orphan"],
  );
});

test("folding a session hides its subtree and keeps what it hides on its row", () => {
  const s = (id: string, createdAt: string, parentId?: string) => ({
    id,
    createdAt,
    ...(parentId && { parentId }),
  });
  const rows = sessionTree([
    s("a", "1"),
    s("b1", "2", "a"),
    s("d1", "3", "b1"),
    s("b2", "4", "a"),
    s("c", "5"),
  ]);
  const shown = (folded: string[]) =>
    foldTree(rows, new Set(folded)).map(
      (r) =>
        `${r.session.id}:${r.children}${r.hidden ? `[${r.hidden.map((h) => h.id)}]` : ""}`,
    );
  assert.deepEqual(shown([]), ["a:3", "b1:1", "d1:0", "b2:0", "c:0"]);
  assert.deepEqual(shown(["a"]), ["a:3[b1,d1,b2]", "c:0"]);
  assert.deepEqual(shown(["b1"]), ["a:3", "b1:1[d1]", "b2:0", "c:0"]);
  // Folding a session without sub-sessions changes nothing.
  assert.deepEqual(shown(["c"]), ["a:3", "b1:1", "d1:0", "b2:0", "c:0"]);
});

test("sub-sessions inherit the parent review model unless overridden", (t) => {
  const f = setup(t);
  const parentReview = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "medium" as const,
  };
  const explicitReview = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "high" as const,
  };
  f.store.put("sessions", {
    ...f.store.require("sessions", f.parent.id),
    reviewModel: parentReview,
  });
  const turn = f.claim(f.parent.id);
  const inherited = f.call(turn, "start", { prompt: "Inherit review model" });
  const child = f.store.require("sessions", String(inherited.result.sessionId));
  assert.deepEqual(child.reviewModel, parentReview);

  const overridden = f.call(turn, "start", {
    prompt: "Override review model",
    reviewModel: explicitReview,
  });
  const child2 = f.store.require(
    "sessions",
    String(overridden.result.sessionId),
  );
  assert.deepEqual(child2.reviewModel, explicitReview);
});

test("a sub-session's reviews are balanced like its parent's", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));
  f.store.put("settings", {
    ...f.store.require("settings", "settings"),
    balanceProviders: true,
  });
  const orch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Orchestrate work",
    requestId: "orch-balanced-review",
    mode: "orchestrate",
    typed: true,
  });
  const started = f.call(f.claim(orch.id), "start", { prompt: "Build child" });
  assert.equal(
    f.store.require("sessions", String(started.result.sessionId)).reviewModel,
    undefined,
  );
});

test("orchestration sessions default sub-sessions to the default coding model while non-orchestrate sessions inherit their turn model", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));
  const defaultCoding = f.domain.defaultModel("owner");
  const orchModel = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "medium" as const,
  };
  const orchReview = {
    harness: "claude" as const,
    model: "claude-sonnet-4-6",
    effort: "low" as const,
  };
  const otherModel = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "xhigh" as const,
  };
  const explicitReview = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "high" as const,
  };
  assert.notDeepEqual(orchModel, defaultCoding);

  const orch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Orchestrate work",
    requestId: "orch-default-model",
    mode: "orchestrate",
    model: orchModel,
    reviewModel: orchReview,
    typed: true,
  });
  const orchTurn = f.claim(orch.id);
  assert.equal(orchTurn.execution.harness, orchModel.harness);
  assert.equal(orchTurn.execution.model, orchModel.model);
  assert.equal(orchTurn.execution.effort, orchModel.effort);

  const buildChild = f.store.require(
    "sessions",
    String(
      f.call(orchTurn, "start", { prompt: "Build child" }).result.sessionId,
    ),
  );
  assert.deepEqual(buildChild.model, defaultCoding);
  assert.deepEqual(buildChild.reviewModel, orchReview);

  const planChild = f.store.require(
    "sessions",
    String(
      f.call(orchTurn, "start", { prompt: "Plan child", mode: "plan" }).result
        .sessionId,
    ),
  );
  assert.deepEqual(planChild.model, defaultCoding);
  assert.deepEqual(planChild.reviewModel, orchReview);

  const nestedOrch = f.store.require(
    "sessions",
    String(
      f.call(orchTurn, "start", {
        prompt: "Nested orchestrator",
        mode: "orchestrate",
      }).result.sessionId,
    ),
  );
  assert.equal(nestedOrch.orchestrate, true);
  assert.deepEqual(nestedOrch.model, defaultCoding);
  assert.deepEqual(nestedOrch.reviewModel, orchReview);

  const ownModelChild = f.store.require(
    "sessions",
    String(
      f.call(orchTurn, "start", {
        prompt: "Use orchestrator model",
        model: orchModel,
      }).result.sessionId,
    ),
  );
  assert.deepEqual(ownModelChild.model, orchModel);
  assert.deepEqual(ownModelChild.reviewModel, orchReview);

  const overriddenChild = f.store.require(
    "sessions",
    String(
      f.call(orchTurn, "start", {
        prompt: "Use explicit models",
        model: otherModel,
        reviewModel: explicitReview,
      }).result.sessionId,
    ),
  );
  assert.deepEqual(overriddenChild.model, otherModel);
  assert.deepEqual(overriddenChild.reviewModel, explicitReview);
  f.finish(orchTurn);
  for (const child of [
    buildChild,
    planChild,
    nestedOrch,
    ownModelChild,
    overriddenChild,
  ])
    f.finish(f.claim(child.id));

  // Plan turn inside an orchestration session also defaults to the coding model.
  f.domain.message(orch.id, "owner", {
    content: "Plan another child",
    attachments: [],
    requestId: "orch-plan-model",
    mode: "plan",
    typed: true,
  });
  const orchPlanTurn = f.claim(orch.id);
  assert.equal(orchPlanTurn.execution.mode, "plan");
  const planFromOrchSession = f.store.require(
    "sessions",
    String(
      f.call(orchPlanTurn, "start", { prompt: "Sub-plan" }).result.sessionId,
    ),
  );
  assert.deepEqual(planFromOrchSession.model, defaultCoding);
  f.finish(orchPlanTurn);
  f.finish(f.claim(planFromOrchSession.id));

  // Automation running in orchestrate mode follows the same rule.
  f.store.put("automations", {
    id: "auto-1",
    ownerId: "owner",
    projectId: f.project.id,
    name: "Auto orchestrate",
    enabled: true,
    trigger: { kind: "manual.run" },
    action: { prompt: "Automated orchestration", mode: "orchestrate" },
    grant: "build",
    limits: { concurrent: 1, perDay: 5, maxDepth: 1 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const autoOrch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Automated orchestration",
    requestId: "auto-orch-default-model",
    mode: "orchestrate",
    intent: "discuss",
    model: orchModel,
    origin: {
      kind: "automation",
      automationId: "auto-1",
      runId: "r1",
      grant: "build",
      depth: 1,
    },
  });
  const autoTurn = f.claim(autoOrch.id);
  const autoChild = f.store.require(
    "sessions",
    String(
      f.call(autoTurn, "start", { prompt: "Auto worker" }).result.sessionId,
    ),
  );
  assert.deepEqual(autoChild.model, defaultCoding);
  const autoExplicitChild = f.store.require(
    "sessions",
    String(
      f.call(autoTurn, "start", {
        prompt: "Auto explicit worker",
        model: otherModel,
      }).result.sessionId,
    ),
  );
  assert.deepEqual(autoExplicitChild.model, otherModel);
  f.finish(autoTurn);
  f.finish(f.claim(autoChild.id));
  f.finish(f.claim(autoExplicitChild.id));

  // Regular non-orchestrate Build sessions still inherit the acting turn's model.
  const regular = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Regular build",
    requestId: "regular-build-model",
    mode: "build",
    model: orchModel,
    typed: true,
  });
  const regularTurn = f.claim(regular.id);
  const regularChild = f.store.require(
    "sessions",
    String(
      f.call(regularTurn, "start", { prompt: "Inherited build child" }).result
        .sessionId,
    ),
  );
  assert.deepEqual(regularChild.model, orchModel);
  const regularOverrideChild = f.store.require(
    "sessions",
    String(
      f.call(regularTurn, "start", {
        prompt: "Overridden build child",
        model: otherModel,
      }).result.sessionId,
    ),
  );
  assert.deepEqual(regularOverrideChild.model, otherModel);
  f.finish(regularTurn);
});

test("dedicated orchestration sessions run read-only, keep discuss intent, guard conversions and refuse direct delivery or shell", (t) => {
  const f = setup(t);
  const ws = f.domain.workspace("owner");
  assert.throws(
    () =>
      f.domain.createSession("owner", {
        projectId: ws.id,
        prompt: "Coordinate everything",
        requestId: "ws-orch",
        mode: "orchestrate",
      }),
    /Workspace sessions use Plan or Build mode/,
  );

  const orch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Merge to main once ready",
    requestId: "orch",
    mode: "orchestrate",
    typed: true,
  });
  assert.equal(orch.orchestrate, true);
  assert.equal(f.domain.view(orch.id, "owner").session.orchestrate, true);
  assert.match(terminalBlocked(orch)!, /Orchestration sessions have no shell/);
  const [first] = f.queued(orch.id);
  assert.equal(first.m.mode, "orchestrate");
  assert.equal(first.m.intent, "discuss");
  assert.equal(first.e.mode, "orchestrate");
  assert.equal(first.e.editable, false);
  // Direct delivery and Build messages are refused.
  assert.throws(
    () => f.domain.requestDelivery(orch.id, "owner"),
    /deliver through their sub-sessions/,
  );
  assert.throws(
    () => f.domain.requestMerge(orch.id, "owner", "orch-merge"),
    /deliver through their sub-sessions/,
  );
  assert.throws(
    () => f.domain.requestReviewFix(orch.id, "owner", "orch-rf"),
    /deliver through their sub-sessions/,
  );
  assert.throws(
    () =>
      f.domain.message(orch.id, "owner", {
        content: "Edit directly",
        attachments: [],
        requestId: "orch-build",
        mode: "build",
        typed: true,
      }),
    /make code changes through sub-sessions/,
  );
  // Omitted mode on an orchestration session defaults to orchestrate and keeps discuss intent.
  f.domain.message(orch.id, "owner", {
    content: "Merge to main",
    attachments: [],
    requestId: "orch-default-mode",
    typed: true,
  });
  const second = f
    .queued(orch.id)
    .find((x) => x.m.content === "Merge to main")!;
  assert.equal(second.m.mode, "orchestrate");
  assert.equal(second.m.intent, "discuss");
  assert.equal(second.e.mode, "orchestrate");
  assert.equal(second.e.editable, false);

  // Converting a Plan-only session to Orchestrate succeeds.
  const planOnly = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan first",
    requestId: "plan-only",
    mode: "plan",
    typed: true,
  });
  assert.equal(planOnly.orchestrate, undefined);
  f.domain.message(planOnly.id, "owner", {
    content: "Now orchestrate this",
    attachments: [],
    requestId: "convert-plan",
    mode: "orchestrate",
    typed: true,
  });
  assert.equal(f.store.require("sessions", planOnly.id).orchestrate, true);
  // Converting a session with Build turns is refused.
  assert.throws(
    () =>
      f.domain.message(f.parent.id, "owner", {
        content: "Become orchestrator",
        attachments: [],
        requestId: "convert-build",
        mode: "orchestrate",
        typed: true,
      }),
    /without Build turns/,
  );
  // Converting under manual control or readOnly is refused.
  const held = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan held",
    requestId: "plan-held",
    mode: "plan",
    typed: true,
  });
  f.store.put("sessions", { ...held, writer: "owner" });
  assert.throws(
    () =>
      f.domain.message(held.id, "owner", {
        content: "Orchestrate",
        attachments: [],
        requestId: "convert-held",
        mode: "orchestrate",
        typed: true,
      }),
    /Release manual control/,
  );
  f.store.put("sessions", { ...held, writer: null, readOnly: true });
  assert.throws(
    () =>
      f.domain.message(held.id, "owner", {
        content: "Orchestrate",
        attachments: [],
        requestId: "convert-locked",
        mode: "orchestrate",
        typed: true,
      }),
    /read-only lock/,
  );
  // Converting with an open delivery is refused.
  const delivering = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan delivering",
    requestId: "plan-delivering",
    mode: "plan",
    typed: true,
  });
  f.domain.requestDelivery(delivering.id, "owner", undefined, "draft_pr");
  assert.throws(
    () =>
      f.domain.message(delivering.id, "owner", {
        content: "Orchestrate",
        attachments: [],
        requestId: "convert-delivery",
        mode: "orchestrate",
        typed: true,
      }),
    /open delivery/,
  );
});

test("Orchestrate turns have full sessions powers, nested orchestrators, smart message defaults, cancel_delivery, error reads, and await in orchestrate mode", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));
  const orch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Coordinate feature",
    requestId: "orch-full",
    mode: "orchestrate",
    typed: true,
  });
  const turn = f.claim(orch.id);
  assert.equal(turn.execution.editable, false);
  assert.equal(turn.execution.mode, "orchestrate");

  // start defaults to build and can spawn nested orchestrators.
  const workerId = String(
    f.call(turn, "start", { prompt: "Implement piece" }).result.sessionId,
  );
  const childOrchId = String(
    f.call(turn, "start", { prompt: "Sub-coordinate", mode: "orchestrate" })
      .result.sessionId,
  );
  assert.equal(f.queued(workerId)[0].m.mode, "build");
  assert.equal(f.queued(workerId)[0].e.editable, true);
  assert.equal(f.store.require("sessions", childOrchId).orchestrate, true);
  assert.equal(f.queued(childOrchId)[0].m.mode, "orchestrate");
  assert.equal(f.queued(childOrchId)[0].e.editable, false);

  // message defaults to orchestrate when targeting an orchestration sub-session.
  f.call(turn, "message", {
    sessionId: childOrchId,
    content: "Add another sub-task",
  });
  const msgToChildOrch = f
    .queued(childOrchId)
    .find((x) => x.m.content === "Add another sub-task")!;
  assert.equal(msgToChildOrch.m.mode, "orchestrate");
  assert.equal(msgToChildOrch.m.intent, "discuss");

  // list marks orchestration sub-sessions.
  const listed = f.call(turn, "list").result.sessions as {
    id: string;
    orchestrate?: boolean;
  }[];
  assert.equal(listed.find((s) => s.id === childOrchId)?.orchestrate, true);
  assert.equal(listed.find((s) => s.id === workerId)?.orchestrate, undefined);
  f.call(turn, "stop", { sessionId: childOrchId });

  // await preserves orchestrate mode on continuation.
  assert.deepEqual(
    f.call(turn, "await", { sessionIds: [workerId] }).result.awaiting,
    [workerId],
  );
  assert.equal(
    f.store.require("sessions", orch.id).awaiting?.mode,
    "orchestrate",
  );
  f.finish(turn, "Dispatched");

  // Worker fails: read exposes the redacted error and await resumes orchestrator in orchestrate mode.
  const workerTurn = f.claim(workerId);
  f.domain.complete(workerTurn.execution.id, workerTurn.execution.leaseToken!, {
    status: "failed",
    output: "",
    error: "Boom with token sk-1234567890abcdefghijklmnop",
  });
  const [continuation] = f.queued(orch.id);
  assert.equal(continuation.m.mode, "orchestrate");
  assert.equal(continuation.m.intent, "discuss");
  assert.equal(continuation.e.mode, "orchestrate");
  assert.equal(continuation.e.editable, false);

  const resumed = f.claim(orch.id);
  const readWorker = f.call(resumed, "read", { sessionId: workerId })
    .result as {
    error?: string;
  };
  assert.match(readWorker.error ?? "", /Boom/);
  assert.doesNotMatch(readWorker.error ?? "", /sk-1234567890/);

  // Delivery controls and cancel_delivery work from an Orchestrate turn.
  f.call(resumed, "resume", { sessionId: workerId });
  f.finish(f.claim(workerId));
  f.call(resumed, "merge_main", { sessionId: workerId });
  const delivery = f.domain.openDelivery(workerId)!;
  assert.equal(delivery.mode, "merge_main");
  // Block the delivery cleanly and cancel it via sessions tool.
  for (const { e } of f.queued(workerId))
    f.store.put("executions", { ...e, status: "failed" });
  f.store.put("sessions", {
    ...f.store.require("sessions", workerId),
    status: "idle",
  });
  f.store.put("deliveries", { ...delivery, status: "blocked" });
  const cancelled = f.call(resumed, "cancel_delivery", {
    sessionId: workerId,
  });
  assert.equal(cancelled.result.status, "closed");
  assert.equal(f.domain.openDelivery(workerId), undefined);

  // retry_review checks the open delivery's actual mode.
  const autoDelivery = f.domain.requestDelivery(
    workerId,
    "owner",
    undefined,
    "merge_main",
  );
  f.store.put("deliveries", { ...autoDelivery, status: "blocked" });
  for (const { e } of f.queued(workerId))
    f.store.put("executions", { ...e, status: "failed" });
  f.store.put("sessions", {
    ...f.store.require("sessions", workerId),
    status: "idle",
  });
  f.store.put("automations", {
    id: "auto-draft",
    ownerId: "owner",
    projectId: f.project.id,
    name: "Draft only",
    enabled: true,
    trigger: { kind: "manual.run" },
    action: { prompt: "Orchestrate", mode: "orchestrate" },
    grant: "draft_pr",
    limits: { concurrent: 1, perDay: 5, maxDepth: 1 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  f.store.put("executions", {
    ...resumed.execution,
    origin: {
      kind: "automation",
      automationId: "auto-draft",
      runId: "r1",
      grant: "draft_pr",
      depth: 1,
    },
  });
  assert.throws(
    () => f.call(resumed, "retry_review", { sessionId: workerId }),
    /doesn't allow merges to main/,
  );
  f.store.put("executions", { ...resumed.execution, origin: undefined });
  f.call(resumed, "cancel_delivery", { sessionId: workerId });
  f.finish(resumed);

  // Read-only lock pauses queued orchestrate turns and blocks awaitingLimit.
  const lockedOrch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Queued orchestrate",
    requestId: "locked-orch",
    mode: "orchestrate",
    typed: true,
  });
  f.store.put("sessions", {
    ...f.store.require("sessions", lockedOrch.id),
    readOnly: true,
  });
  assert.equal(f.domain.claim(), null);
  const paused = f.store.require("sessions", lockedOrch.id);
  assert.equal(paused.status, "paused");
  const [pausedExec] = f.store.list("executions", {
    sessionId: lockedOrch.id,
  });
  assert.equal(pausedExec.status, "paused");
  assert.match(pausedExec.error ?? "", /Read-only lock/);
  f.store.put("executions", {
    ...pausedExec,
    retryAt: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.deepEqual(f.domain.awaitingLimit(paused), []);
});

test("a parent awaiting a nested orchestrator waits until the nested orchestrator's own await completes or is interrupted", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));
  const orchA = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Top orchestrator",
    requestId: "orch-a",
    mode: "orchestrate",
    typed: true,
  });
  const turnA = f.claim(orchA.id);
  const orchB = String(
    f.call(turnA, "start", {
      prompt: "Nested orchestrator",
      mode: "orchestrate",
    }).result.sessionId,
  );
  assert.deepEqual(
    f.call(turnA, "await", { sessionIds: [orchB] }).result.awaiting,
    [orchB],
  );
  f.finish(turnA, "Waiting on B");

  const turnB = f.claim(orchB);
  const workerC = String(
    f.call(turnB, "start", { prompt: "Worker C", mode: "build" }).result
      .sessionId,
  );
  assert.deepEqual(
    f.call(turnB, "await", { sessionIds: [workerC] }).result.awaiting,
    [workerC],
  );
  f.finish(turnB, "Waiting on C");

  // B is idle while awaiting C: A must NOT wake up yet.
  assert.equal(f.store.require("sessions", orchB).status, "idle");
  assert.ok(f.store.require("sessions", orchB).awaiting);
  assert.equal(f.queued(orchA.id).length, 0);
  assert.ok(f.store.require("sessions", orchA.id).awaiting);

  // Calling await([B]) again while B is idle awaiting C keeps awaiting B.
  assert.equal(
    f.domain.awaitSubSessions(
      f.store.require("sessions", orchA.id),
      turnA.execution,
      turnA.execution.origin,
      [orchB],
    ),
    true,
  );

  // Finishing C wakes B, not A.
  f.finish(f.claim(workerC), "C done");
  assert.equal(f.queued(orchA.id).length, 0);
  const contB = f.claim(orchB);
  f.finish(contB, "B final summary");

  // Now A wakes with B's final reply.
  const [contA] = f.queued(orchA.id);
  assert.equal(contA.m.mode, "orchestrate");
  assert.match(contA.m.content, /B final summary/);
  const runA2 = f.claim(orchA.id);

  // Interrupting an idle nested orchestrator while it awaits wakes its parent immediately.
  const orchB2 = String(
    f.call(runA2, "start", { prompt: "Nested B2", mode: "orchestrate" }).result
      .sessionId,
  );
  f.call(runA2, "await", { sessionIds: [orchB2] });
  f.finish(runA2, "Waiting on B2");
  const turnB2 = f.claim(orchB2);
  const workerC2 = String(
    f.call(turnB2, "start", { prompt: "Worker C2", mode: "build" }).result
      .sessionId,
  );
  f.call(turnB2, "await", { sessionIds: [workerC2] });
  f.finish(turnB2, "Waiting on C2");
  assert.equal(f.store.require("sessions", orchB2).status, "idle");
  assert.equal(f.queued(orchA.id).length, 0);

  f.domain.interrupt(orchB2, "owner");
  assert.equal(f.store.require("sessions", orchB2).awaiting, undefined);
  const [wokenA] = f.queued(orchA.id);
  assert.equal(wokenA.m.reports?.[0].outcome, "paused");
});

test("sessions with review-and-fix cycles, prepared environments, or open operations cannot convert to Orchestrate", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));

  // F2: standalone review_fix blocks conversion while queued, running, and paused.
  const reviewing = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan first",
    requestId: "plan-review-fix",
    mode: "plan",
    typed: true,
  });
  f.finish(f.claim(reviewing.id));
  f.domain.requestReviewFix(reviewing.id, "owner", "rf-1");
  assert.throws(
    () =>
      f.domain.message(reviewing.id, "owner", {
        content: "Become orchestrator",
        attachments: [],
        requestId: "convert-rf-queued",
        mode: "orchestrate",
        typed: true,
      }),
    /without Build turns or reviews/,
  );
  const reviewJob = f.claim(reviewing.id);
  assert.throws(
    () =>
      f.domain.message(reviewing.id, "owner", {
        content: "Become orchestrator",
        attachments: [],
        requestId: "convert-rf-running",
        mode: "orchestrate",
        typed: true,
      }),
    /without Build turns or reviews/,
  );
  // Defense in depth: even if orchestrate were set before the review finished,
  // complete() must not enqueue an editable repair.
  f.store.put("sessions", {
    ...f.store.require("sessions", reviewing.id),
    orchestrate: true,
  });
  f.domain.complete(reviewJob.execution.id, reviewJob.execution.leaseToken!, {
    status: "succeeded",
    output: "Found a blocker",
    review: {
      passed: false,
      findings: ["F1 (P1): Bug"],
      summary: "Blocker found",
      items: [
        {
          id: "F1",
          severity: "P1",
          introduced: true,
          text: "Bug",
          evidence: "Lines 1-2",
        },
      ],
      notes: [],
      validation: [],
    },
  });
  assert.equal(f.queued(reviewing.id).length, 0);

  // F4: sleeping with no services stays convertible.
  const sleeping = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan sleeping",
    requestId: "plan-sleeping",
    mode: "plan",
    typed: true,
  });
  f.store.put("environments", {
    ...f.store.require("environments", sleeping.id),
    status: "sleeping",
    services: [],
  });
  f.domain.message(sleeping.id, "owner", {
    content: "Convert sleeping plan",
    attachments: [],
    requestId: "convert-sleeping",
    mode: "orchestrate",
    typed: true,
  });
  assert.equal(f.store.require("sessions", sleeping.id).orchestrate, true);
  f.finish(f.claim(sleeping.id));
  f.finish(f.claim(sleeping.id));

  // F4: ready, preparing, populated services, or an open operation all refuse conversion.
  const cases: [
    string,
    {
      status: "ready" | "preparing" | "sleeping";
      services?: { port: number; target: string }[];
    },
  ][] = [
    ["ready", { status: "ready" }],
    ["preparing", { status: "preparing" }],
    [
      "services",
      {
        status: "sleeping",
        services: [{ port: 3080, target: "http://127.0.0.1:3080" }],
      },
    ],
  ];
  for (const [label, envPatch] of cases) {
    const candidate = f.domain.createSession("owner", {
      projectId: f.project.id,
      prompt: `Plan ${label}`,
      requestId: `plan-env-${label}`,
      mode: "plan",
      typed: true,
    });
    f.store.put("environments", {
      ...f.store.require("environments", candidate.id),
      ...envPatch,
    });
    assert.throws(
      () =>
        f.domain.message(candidate.id, "owner", {
          content: "Become orchestrator",
          attachments: [],
          requestId: `convert-env-${label}`,
          mode: "orchestrate",
          typed: true,
        }),
      /prepared environment or pending environment operation/,
      label,
    );
    f.finish(f.claim(candidate.id));
  }
  const withOp = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan with op",
    requestId: "plan-env-op",
    mode: "plan",
    typed: true,
  });
  f.finish(f.claim(withOp.id));
  const withOpQueued = f.domain.operations.request(
    f.store.require("sessions", withOp.id),
    "prepare",
  );
  assert.throws(
    () =>
      f.domain.message(withOp.id, "owner", {
        content: "Become orchestrator",
        attachments: [],
        requestId: "convert-env-op",
        mode: "orchestrate",
        typed: true,
      }),
    /prepared environment or pending environment operation/,
  );
  f.store.put("operations", { ...withOpQueued, status: "failed" });

  // F4: standalone plain review blocks conversion while queued, running, and after completing.
  const plainReview = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan before plain review",
    requestId: "plan-plain-review",
    mode: "plan",
    typed: true,
  });
  f.finish(f.claim(plainReview.id));
  f.domain.message(plainReview.id, "owner", {
    content: "Review this",
    attachments: [],
    requestId: "plain-review-msg",
    mode: "plan",
    intent: "review",
    typed: true,
  });
  const [queuedReview] = f.queued(plainReview.id);
  assert.equal(queuedReview.e.kind, "review");
  assert.equal(queuedReview.e.editable, false);
  assert.equal(queuedReview.e.reviewAndFix, false);
  assert.throws(
    () =>
      f.domain.message(plainReview.id, "owner", {
        content: "Become orchestrator",
        attachments: [],
        requestId: "convert-plain-review-queued",
        mode: "orchestrate",
        typed: true,
      }),
    /without Build turns or reviews/,
  );
  const plainReviewJob = f.claim(plainReview.id);
  assert.throws(
    () =>
      f.domain.message(plainReview.id, "owner", {
        content: "Become orchestrator",
        attachments: [],
        requestId: "convert-plain-review-running",
        mode: "orchestrate",
        typed: true,
      }),
    /without Build turns or reviews/,
  );
  f.finish(plainReviewJob, "Looks good");
  assert.throws(
    () =>
      f.domain.message(plainReview.id, "owner", {
        content: "Become orchestrator",
        attachments: [],
        requestId: "convert-plain-review-done",
        mode: "orchestrate",
        typed: true,
      }),
    /without Build turns or reviews/,
  );

  // F4: operations.request refuses non-repository-read ops on orchestration sessions,
  // and claimWork fails any queued non-repository-read op if orchestrate is set later.
  const orchOp = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Orchestrate without ops",
    requestId: "orch-no-ops",
    mode: "orchestrate",
    typed: true,
  });
  f.finish(f.claim(orchOp.id));
  const orchSession = f.store.require("sessions", orchOp.id);
  assert.throws(
    () =>
      f.domain.operations.request(orchSession, "prove", {
        definition: f.store.require("environments", orchOp.id).definition,
        base: "{}",
      }),
    /Orchestration sessions have no runtime/,
  );
  assert.throws(
    () => f.domain.operations.request(orchSession, "prepare"),
    /Orchestration sessions have no runtime/,
  );

  const raceOp = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan then queued op",
    requestId: "plan-race-op",
    mode: "plan",
    typed: true,
  });
  f.finish(f.claim(raceOp.id));
  const queuedOp = f.domain.operations.request(
    f.store.require("sessions", raceOp.id),
    "prepare",
  );
  // Defense in depth: even if orchestrate were set with a queued op, claimWork fails it.
  f.store.put("sessions", {
    ...f.store.require("sessions", raceOp.id),
    orchestrate: true,
  });
  assert.equal(f.domain.claimWork(), null);
  const failedOp = f.store.require("operations", queuedOp.id);
  assert.equal(failedOp.status, "failed");
  assert.match(failedOp.error ?? "", /Orchestration sessions have no runtime/);
});

test("non-editable Build discussion turns record plan mode and stay read-only after awaiting a sub-session", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));

  f.domain.message(f.parent.id, "owner", {
    content: "Discuss options only",
    attachments: [],
    requestId: "build-discuss-msg",
    mode: "build",
    intent: "discuss",
    typed: true,
  });
  const discussTurn = f.claim(f.parent.id);
  assert.equal(discussTurn.execution.editable, false);
  assert.equal(discussTurn.execution.mode, "plan");

  const childId = String(
    f.call(discussTurn, "start", { prompt: "Research option", mode: "plan" })
      .result.sessionId,
  );
  assert.deepEqual(
    f.call(discussTurn, "await", { sessionIds: [childId] }).result.awaiting,
    [childId],
  );
  assert.equal(f.store.require("sessions", f.parent.id).awaiting?.mode, "plan");

  f.finish(discussTurn, "Waiting on research");
  f.finish(f.claim(childId), "Research complete");

  const [cont] = f.queued(f.parent.id);
  assert.equal(cont.m.mode, "plan");
  assert.equal(cont.m.intent, "discuss");
  assert.equal(cont.e.editable, false);
  assert.equal(cont.e.mode, "plan");
  f.finish(f.claim(f.parent.id), "Done discussing");

  // Defense in depth: awaitSubSessions derives mode from editability even if an
  // execution record carries editable: false with mode: "build".
  const child2 = f.domain.createSession("owner", {
    projectId: f.project.id,
    parentId: f.parent.id,
    prompt: "Second plan child",
    mode: "plan",
    intent: "discuss",
    requestId: "child2-defense",
  });
  const forgedExec = {
    ...discussTurn.execution,
    editable: false,
    mode: "build" as const,
  };
  assert.equal(
    f.domain.awaitSubSessions(
      f.store.require("sessions", f.parent.id),
      forgedExec,
      forgedExec.origin,
      [child2.id],
    ),
    true,
  );
  assert.equal(f.store.require("sessions", f.parent.id).awaiting?.mode, "plan");
});

test("sleeping Plan sessions allow conversion after following main but refuse manual-edit checkpoints even if restored", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));
  const baseA = "a".repeat(40);
  const baseB = "b".repeat(40);
  const editRev = "c".repeat(40);

  // Pure Plan session that followed main from baseA to baseB stays convertible.
  const followed = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan that followed main",
    requestId: "plan-followed-main",
    mode: "plan",
    typed: true,
  });
  f.finish(f.claim(followed.id));
  const followedSession = f.store.require("sessions", followed.id);
  f.domain.checkpoint(followedSession, {
    revision: baseA,
    baseRevision: baseA,
    label: "Session start",
  });
  f.domain.checkpoint(followedSession, {
    revision: baseB,
    baseRevision: baseB,
    label: "Update from main",
  });
  f.store.put("environments", {
    ...f.store.require("environments", followed.id),
    status: "sleeping",
    services: [],
    baseRevision: baseB,
    revision: baseB,
  });
  f.domain.message(followed.id, "owner", {
    content: "Orchestrate now",
    attachments: [],
    requestId: "convert-followed-main",
    mode: "orchestrate",
    typed: true,
  });
  assert.equal(f.store.require("sessions", followed.id).orchestrate, true);
  f.finish(f.claim(followed.id));

  // Plan session with a manual-edit checkpoint refuses conversion even if restored back to base.
  const restored = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Plan with restored manual edit",
    requestId: "plan-restored-edit",
    mode: "plan",
    typed: true,
  });
  f.finish(f.claim(restored.id));
  const restoredSession = f.store.require("sessions", restored.id);
  f.domain.checkpoint(restoredSession, {
    revision: editRev,
    baseRevision: baseA,
    label: "After manual editing",
  });
  f.store.put("environments", {
    ...f.store.require("environments", restored.id),
    status: "sleeping",
    services: [],
    baseRevision: baseA,
    revision: baseA,
  });
  assert.throws(
    () =>
      f.domain.message(restored.id, "owner", {
        content: "Orchestrate after restore",
        attachments: [],
        requestId: "convert-restored-edit",
        mode: "orchestrate",
        typed: true,
      }),
    /without code changes/,
  );
  assert.equal(f.store.require("sessions", restored.id).orchestrate, undefined);
});

test("pausing a held continuation on an idle or review nested orchestrator emits turn.needs_owner and wakes its parent", (t) => {
  const f = setup(t);
  const emitted: { kind: string; sessionId?: string; status?: string }[] = [];
  signals(f.store).subscribe("test-f11", (s) => {
    if (s.kind === "turn.needs_owner")
      emitted.push({
        kind: s.kind,
        sessionId: s.sessionId,
        status: s.facts.status,
      });
  });

  f.finish(f.claim(f.parent.id));
  for (const status of ["idle", "review"] as const) {
    const child = f.domain.createSession("owner", {
      projectId: f.project.id,
      parentId: f.parent.id,
      prompt: `Nested ${status}`,
      mode: "orchestrate",
      intent: "discuss",
      requestId: `nested-${status}`,
    });
    f.finish(f.claim(child.id));

    f.domain.message(f.parent.id, "owner", {
      content: `Wait on ${status}`,
      attachments: [],
      requestId: `parent-wait-${status}`,
      mode: "build",
      typed: true,
    });
    const parentTurn = f.claim(f.parent.id);
    f.domain.message(child.id, "owner", {
      content: "Queued orchestrate continuation",
      attachments: [],
      requestId: `queued-cont-${status}`,
      mode: "orchestrate",
      intent: "discuss",
      typed: true,
    });
    assert.equal(
      f.domain.awaitSubSessions(
        f.store.require("sessions", f.parent.id),
        parentTurn.execution,
        parentTurn.execution.origin,
        [child.id],
      ),
      true,
    );
    f.finish(parentTurn);
    f.store.put("sessions", {
      ...f.store.require("sessions", child.id),
      status,
      readOnly: true,
    });

    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.require("sessions", child.id).status, "paused");
    assert.ok(
      emitted.some(
        (e) =>
          e.kind === "turn.needs_owner" &&
          e.sessionId === child.id &&
          e.status === "paused",
      ),
    );
    assert.equal(f.store.require("sessions", f.parent.id).awaiting, undefined);
    const [woken] = f.queued(f.parent.id);
    assert.equal(woken.m.reports?.[0].outcome, "paused");
    f.finish(f.claim(f.parent.id));
  }
});

test("archive_self archives cleanly after turn.finished and wakes an awaiting parent with its reply", (t) => {
  const f = setup(t);
  f.finish(f.claim(f.parent.id));
  const heard = told(f);

  // Top-level orchestrator archives itself after finishing cleanly.
  const orch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Orchestrate and wrap up",
    requestId: "orch-self-archive",
    mode: "orchestrate",
    typed: true,
  });
  const turn = f.claim(orch.id);
  const scheduled = f.call(turn, "archive_self", {});
  assert.equal(scheduled.result.sessionId, orch.id);
  assert.equal(scheduled.result.archivedWhenDone, true);
  assert.match(scheduled.title!, /Scheduled this session to archive/);
  // Not archived yet while running.
  assert.equal(f.store.require("sessions", orch.id).archivedAt, undefined);
  assert.equal(
    f.store.require("executions", turn.execution.id).turn?.archiveSelf,
    true,
  );
  // Survives saveTurn patches for other fields and clears on false.
  f.domain.saveTurn(turn.execution.id, turn.execution.leaseToken!, {
    needsOwner: { needed: false },
  });
  assert.equal(
    f.store.require("executions", turn.execution.id).turn?.archiveSelf,
    true,
  );
  f.domain.saveTurn(turn.execution.id, turn.execution.leaseToken!, {
    provider: {
      harness: turn.execution.harness,
      revision: "a".repeat(40),
      output: "All wrapped up",
    },
  });
  assert.equal(
    f.store.require("executions", turn.execution.id).turn?.archiveSelf,
    true,
  );
  f.domain.saveTurn(turn.execution.id, turn.execution.leaseToken!, {
    archiveSelf: false,
  });
  assert.equal(
    f.store.require("executions", turn.execution.id).turn?.archiveSelf,
    undefined,
  );
  // Re-schedule and finish cleanly.
  f.call(turn, "archive_self", {});
  f.finish(turn, "All wrapped up");
  assert.ok(f.store.require("sessions", orch.id).archivedAt);
  assert.deepEqual(heard(orch.id), [["turn.finished", "Turn finished"]]);

  // Nested orchestrator awaited by a parent orchestrator wakes the parent with outcome "finished" and reply intact.
  const top = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Top orchestrator",
    requestId: "top-orch-await-self",
    mode: "orchestrate",
    typed: true,
  });
  const topTurn = f.claim(top.id);
  const nestedId = String(
    f.call(topTurn, "start", {
      prompt: "Nested orchestrator",
      mode: "orchestrate",
    }).result.sessionId,
  );
  f.call(topTurn, "await", { sessionIds: [nestedId] });
  f.finish(topTurn, "Waiting on nested");
  const nestedTurn = f.claim(nestedId);
  f.call(nestedTurn, "archive_self", {});
  f.finish(nestedTurn, "Nested work finished cleanly");
  assert.ok(f.store.require("sessions", nestedId).archivedAt);
  const [wake] = f.queued(top.id);
  assert.equal(wake.m.reports?.[0].sessionId, nestedId);
  assert.equal(wake.m.reports?.[0].outcome, "finished");
  assert.match(wake.m.content, /Nested work finished cleanly/);
  f.finish(f.claim(top.id));
});

test("archive_self refuses ineligible turns, authorities, and unfinished trees, and allows settled sub-sessions", (t) => {
  const f = setup(t);
  // Non-orchestrate Build turn refused.
  const buildTurn = f.claim(f.parent.id);
  assert.throws(
    () => f.call(buildTurn, "archive_self", {}),
    /Only an active Orchestrate turn/,
  );
  f.finish(buildTurn);

  // Plan turn in an orchestration session refused.
  const orch = f.domain.createSession("owner", {
    projectId: f.project.id,
    prompt: "Initial orchestrate",
    requestId: "orch-guards",
    mode: "orchestrate",
    typed: true,
  });
  f.finish(f.claim(orch.id));
  f.domain.message(orch.id, "owner", {
    content: "Just plan",
    attachments: [],
    requestId: "orch-plan-turn",
    mode: "plan",
    typed: true,
  });
  const planTurn = f.claim(orch.id);
  assert.throws(
    () => f.call(planTurn, "archive_self", {}),
    /without the read-only lock|Only an active Orchestrate turn/,
  );
  f.finish(planTurn);

  // Active orchestrate turn: read-only lock refuses.
  f.domain.message(orch.id, "owner", {
    content: "Orchestrate checks",
    attachments: [],
    requestId: "orch-active-checks",
    mode: "orchestrate",
    typed: true,
  });
  const turn = f.claim(orch.id);
  f.store.put("sessions", {
    ...f.store.require("sessions", orch.id),
    readOnly: true,
  });
  assert.throws(
    () => f.call(turn, "archive_self", {}),
    /without the read-only lock/,
  );
  f.store.put("sessions", {
    ...f.store.require("sessions", orch.id),
    readOnly: false,
  });

  // Disallowed automation grant (read) and disabled automation refuse.
  f.store.put("automations", {
    id: "auto-read",
    ownerId: "owner",
    projectId: f.project.id,
    name: "Read only",
    enabled: true,
    trigger: { kind: "manual.run" },
    action: { prompt: "Read", mode: "orchestrate" },
    grant: "read",
    limits: { concurrent: 1, perDay: 5, maxDepth: 1 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  f.store.put("executions", {
    ...turn.execution,
    origin: {
      kind: "automation",
      automationId: "auto-read",
      runId: "r1",
      grant: "read",
      depth: 1,
    },
  });
  assert.throws(() => f.call(turn, "archive_self", {}), /may only read/);
  f.store.put("automations", {
    ...f.store.require("automations", "auto-read"),
    grant: "build",
    enabled: false,
  });
  f.store.put("executions", {
    ...turn.execution,
    origin: {
      kind: "automation",
      automationId: "auto-read",
      runId: "r2",
      grant: "build",
      depth: 1,
    },
  });
  assert.throws(() => f.call(turn, "archive_self", {}), /may only read/);
  f.store.put("executions", { ...turn.execution, origin: undefined });

  // Blocker: queued follow-up turn on the orchestrator.
  f.domain.message(orch.id, "owner", {
    content: "Follow up",
    attachments: [],
    requestId: "orch-follow-up",
    mode: "orchestrate",
    typed: true,
  });
  assert.throws(
    () => f.call(turn, "archive_self", {}),
    /follow-up work is queued/,
  );
  for (const { e } of f.queued(orch.id))
    f.store.put("executions", { ...e, status: "failed" });

  // Blocker: open sub-session with queued work.
  const subId = String(
    f.call(turn, "start", { prompt: "Plan sub", mode: "plan" }).result
      .sessionId,
  );
  assert.throws(() => f.call(turn, "archive_self", {}), /has queued work/);

  // Blocker: orchestrator awaiting its sub-session.
  f.call(turn, "await", { sessionIds: [subId] });
  assert.throws(
    () => f.call(turn, "archive_self", {}),
    /while awaiting sub-sessions/,
  );
  f.store.put("sessions", {
    ...f.store.require("sessions", orch.id),
    awaiting: undefined,
  });

  // Blocker: sub-session actively running.
  const subTurn = f.claim(subId);
  assert.throws(() => f.call(turn, "archive_self", {}), /is still active/);
  f.finish(subTurn);

  // Blocker: sub-session holds a writer.
  f.store.put("sessions", {
    ...f.store.require("sessions", subId),
    writer: "owner",
  });
  assert.throws(() => f.call(turn, "archive_self", {}), /is still active/);
  f.store.put("sessions", {
    ...f.store.require("sessions", subId),
    writer: null,
  });

  // Blocker: sub-session awaiting its own sub-session.
  f.store.put("sessions", {
    ...f.store.require("sessions", subId),
    awaiting: {
      sessionIds: ["missing"],
      requestedAt: new Date().toISOString(),
      executionId: "e",
      mode: "plan",
    },
  });
  assert.throws(
    () => f.call(turn, "archive_self", {}),
    /awaiting its own sub-sessions/,
  );
  f.store.put("sessions", {
    ...f.store.require("sessions", subId),
    awaiting: undefined,
  });

  // Blocker: sub-session has an open environment operation.
  const op = f.domain.operations.request(
    f.store.require("sessions", subId),
    "prepare",
  );
  assert.throws(
    () => f.call(turn, "archive_self", {}),
    /environment operation in progress/,
  );
  f.store.put("operations", { ...op, status: "failed" });

  // Blocker: sub-session has a delivery in openDeliveryStatuses.
  const d = f.domain.requestDelivery(subId, "owner", undefined, "draft_pr");
  for (const { e } of f.queued(subId))
    f.store.put("executions", { ...e, status: "failed" });
  f.store.put("deliveries", { ...d, status: "reviewing" });
  assert.throws(() => f.call(turn, "archive_self", {}), /delivery in progress/);

  // Settled open sub-sessions (published draft PR, idle merged with archiveOnMerge: false, finished plan) are allowed and cascade.
  f.store.put("deliveries", { ...d, status: "draft" });
  f.store.put("projects", {
    ...f.store.require("projects", f.project.id),
    archiveOnMerge: false,
  });
  const mergedSubId = String(
    f.call(turn, "start", { prompt: "Merged sub", mode: "build" }).result
      .sessionId,
  );
  f.finish(f.claim(mergedSubId));
  const mergedDelivery = f.domain.requestDelivery(
    mergedSubId,
    "owner",
    undefined,
    "merge_main",
  );
  for (const { e } of f.queued(mergedSubId))
    f.store.put("executions", { ...e, status: "failed" });
  f.store.put("deliveries", { ...mergedDelivery, status: "merged" });
  f.store.put("sessions", {
    ...f.store.require("sessions", mergedSubId),
    status: "idle",
  });
  const planSubId = String(
    f.call(turn, "start", { prompt: "Finished plan", mode: "plan" }).result
      .sessionId,
  );
  f.finish(f.claim(planSubId));

  // Calling await when all target sub-sessions already stopped does NOT cancel archive_self.
  assert.equal(f.call(turn, "archive_self", {}).result.archivedWhenDone, true);
  assert.deepEqual(
    f.call(turn, "await", { sessionIds: [planSubId] }).result.awaiting,
    [],
  );
  assert.equal(
    f.store.require("executions", turn.execution.id).turn?.archiveSelf,
    true,
  );
  f.finish(turn, "Everything settled");
  assert.ok(f.store.require("sessions", orch.id).archivedAt);
  assert.ok(f.store.require("sessions", subId).archivedAt);
  assert.ok(f.store.require("sessions", mergedSubId).archivedAt);
  assert.ok(f.store.require("sessions", planSubId).archivedAt);
});

test("archive_self does not archive on incomplete completion, state drift, or subsequent sub-session work", (t) => {
  const newOrch = (f: ReturnType<typeof setup>, tag: string) => {
    const s = f.domain.createSession("owner", {
      projectId: f.project.id,
      prompt: `Orch ${tag}`,
      requestId: `orch-${tag}`,
      mode: "orchestrate",
      typed: true,
    });
    const turn = f.claim(s.id);
    f.call(turn, "archive_self", {});
    return { s, turn };
  };

  // Completion conditions that prevent archiving.
  {
    const f = setup(t);
    f.finish(f.claim(f.parent.id));

    // Failed turn.
    const failed = newOrch(f, "failed");
    f.domain.complete(
      failed.turn.execution.id,
      failed.turn.execution.leaseToken!,
      {
        status: "failed",
        output: "Oops",
        error: "Boom",
      },
    );
    assert.equal(
      f.store.require("sessions", failed.s.id).archivedAt,
      undefined,
    );

    // Paused turn.
    const paused = newOrch(f, "paused");
    f.domain.complete(
      paused.turn.execution.id,
      paused.turn.execution.leaseToken!,
      {
        status: "paused",
        output: "",
        error: "Interrupted",
      },
    );
    assert.equal(
      f.store.require("sessions", paused.s.id).archivedAt,
      undefined,
    );

    // Question turn.
    const question = newOrch(f, "question");
    f.domain.complete(
      question.turn.execution.id,
      question.turn.execution.leaseToken!,
      {
        status: "succeeded",
        output: "Should I proceed?",
        question: true,
      },
    );
    assert.equal(
      f.store.require("sessions", question.s.id).archivedAt,
      undefined,
    );

    // Owner stops the orchestrator while a successful completion is in flight.
    const interruptedS = f.domain.createSession("owner", {
      projectId: f.project.id,
      prompt: "Orch interrupted",
      requestId: "orch-interrupted",
      mode: "orchestrate",
      typed: true,
    });
    const interruptedTurn = f.claim(interruptedS.id);
    const settledChild = String(
      f.call(interruptedTurn, "start", {
        prompt: "Settled child",
        mode: "plan",
      }).result.sessionId,
    );
    f.finish(f.claim(settledChild));
    f.call(interruptedTurn, "archive_self", {});
    assert.equal(
      f.store.require("executions", interruptedTurn.execution.id).turn
        ?.archiveSelf,
      true,
    );
    f.domain.interrupt(interruptedS.id, "owner");
    assert.equal(
      f.store.require("executions", interruptedTurn.execution.id)
        .interruptRequested,
      true,
    );
    f.finish(interruptedTurn);
    assert.equal(
      f.store.require("sessions", interruptedS.id).archivedAt,
      undefined,
    );
    assert.equal(
      f.store.require("sessions", settledChild).archivedAt,
      undefined,
    );

    // Becomes readOnly before completion.
    const ro = newOrch(f, "readonly");
    f.store.put("sessions", {
      ...f.store.require("sessions", ro.s.id),
      readOnly: true,
    });
    f.finish(ro.turn);
    assert.equal(f.store.require("sessions", ro.s.id).archivedAt, undefined);

    // Gets writer: "handoff" before completion.
    const handoff = newOrch(f, "handoff");
    f.store.put("sessions", {
      ...f.store.require("sessions", handoff.s.id),
      writer: "handoff",
    });
    f.finish(handoff.turn);
    assert.equal(
      f.store.require("sessions", handoff.s.id).archivedAt,
      undefined,
    );

    // Gets a queued follow-up turn before completion.
    const queuedTurn = newOrch(f, "queued");
    f.domain.message(queuedTurn.s.id, "owner", {
      content: "Wait one more",
      attachments: [],
      requestId: "queued-before-complete",
      mode: "orchestrate",
      typed: true,
    });
    f.finish(queuedTurn.turn);
    assert.equal(
      f.store.require("sessions", queuedTurn.s.id).archivedAt,
      undefined,
    );
    f.finish(f.claim(queuedTurn.s.id));

    // Gets an active sub-session / open delivery before completion.
    const activeSub = newOrch(f, "active-sub");
    const child = f.domain.createSession("owner", {
      projectId: f.project.id,
      parentId: activeSub.s.id,
      prompt: "Late child",
      requestId: "late-child",
      mode: "plan",
      intent: "discuss",
    });
    f.finish(activeSub.turn);
    assert.equal(
      f.store.require("sessions", activeSub.s.id).archivedAt,
      undefined,
    );
    f.finish(f.claim(child.id));

    const deliveringSub = newOrch(f, "delivering-sub");
    const dChild = f.domain.createSession("owner", {
      projectId: f.project.id,
      parentId: deliveringSub.s.id,
      prompt: "Delivering child",
      requestId: "delivering-child",
      mode: "plan",
      intent: "discuss",
    });
    f.finish(f.claim(dChild.id));
    const d = f.domain.requestDelivery(
      dChild.id,
      "owner",
      undefined,
      "draft_pr",
    );
    for (const { e } of f.queued(dChild.id))
      f.store.put("executions", { ...e, status: "failed" });
    f.store.put("deliveries", { ...d, status: "reviewing" });
    f.finish(deliveringSub.turn);
    assert.equal(
      f.store.require("sessions", deliveringSub.s.id).archivedAt,
      undefined,
    );

    // Loses automation authority before completion.
    const autoOrigin = {
      kind: "automation" as const,
      automationId: "auto-build",
      runId: "r-lost",
      grant: "build" as const,
      depth: 1,
    };
    f.store.put("automations", {
      id: "auto-build",
      ownerId: "owner",
      projectId: f.project.id,
      name: "Build auto",
      enabled: true,
      trigger: { kind: "manual.run" },
      action: { prompt: "Orch", mode: "orchestrate" },
      grant: "build",
      limits: { concurrent: 1, perDay: 5, maxDepth: 1 },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const lostAuth = f.domain.createSession("owner", {
      projectId: f.project.id,
      prompt: "Orch lost-auth",
      requestId: "orch-lost-auth",
      mode: "orchestrate",
      intent: "discuss",
      origin: autoOrigin,
    });
    const lostTurn = f.claim(lostAuth.id);
    f.call(lostTurn, "archive_self", {});
    assert.equal(
      f.store.require("executions", lostTurn.execution.id).turn?.archiveSelf,
      true,
    );
    f.store.put("automations", {
      ...f.store.require("automations", "auto-build"),
      enabled: false,
    });
    assert.equal(
      f.store.require("executions", lostTurn.execution.id).turn?.archiveSelf,
      true,
    );
    f.finish(lostTurn);
    assert.equal(
      f.store.require("sessions", lostAuth.id).archivedAt,
      undefined,
    );
  }

  // Subsequent sub-session actions clear archiveSelf in the same turn.
  const actions: string[] = [
    "start",
    "message",
    "resume",
    "merge_main",
    "open_draft_pr",
    "review_fix",
    "retry_review",
    "await",
  ];
  for (const action of actions) {
    const f = setup(t);
    f.finish(f.claim(f.parent.id));
    const orch = f.domain.createSession("owner", {
      projectId: f.project.id,
      prompt: `Orch clear ${action}`,
      requestId: `orch-clear-${action}`,
      mode: "orchestrate",
      typed: true,
    });
    const turn = f.claim(orch.id);
    const subId = String(
      f.call(turn, "start", { prompt: "Helper sub", mode: "build" }).result
        .sessionId,
    );
    const helperTurn = f.claim(subId);
    if (action === "resume")
      f.domain.complete(
        helperTurn.execution.id,
        helperTurn.execution.leaseToken!,
        { status: "paused", output: "", error: "Paused" },
      );
    else f.finish(helperTurn);

    if (action === "retry_review") {
      const d = f.domain.requestDelivery(subId, "owner", undefined, "draft_pr");
      for (const { e } of f.queued(subId))
        f.store.put("executions", { ...e, status: "failed" });
      f.store.put("sessions", {
        ...f.store.require("sessions", subId),
        status: "idle",
      });
      f.store.put("deliveries", { ...d, status: "blocked" });
    }

    f.call(turn, "archive_self", {});
    assert.equal(
      f.store.require("executions", turn.execution.id).turn?.archiveSelf,
      true,
      `${action}: scheduled`,
    );

    if (action === "start")
      f.call(turn, "start", { prompt: "New work", mode: "plan" });
    else if (action === "message")
      f.call(turn, "message", {
        sessionId: subId,
        content: "More work",
        mode: "plan",
      });
    else if (action === "await") {
      f.domain.message(subId, "owner", {
        content: "External work",
        attachments: [],
        requestId: "ext-work",
        mode: "plan",
        typed: true,
      });
      assert.equal(
        f.store.require("executions", turn.execution.id).turn?.archiveSelf,
        true,
      );
      f.call(turn, "await", { sessionIds: [subId] });
    } else f.call(turn, action, { sessionId: subId });

    assert.equal(
      f.store.require("executions", turn.execution.id).turn?.archiveSelf,
      undefined,
      `${action}: cleared archiveSelf`,
    );
    f.finish(turn);
    assert.equal(
      f.store.require("sessions", orch.id).archivedAt,
      undefined,
      `${action}: not archived`,
    );
  }
});
