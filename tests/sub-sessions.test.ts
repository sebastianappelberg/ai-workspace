import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Domain } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { createSubSessions } from "../server/sub-sessions.ts";
import { authorityOf } from "../server/authority.ts";
import { turnNotification } from "../shared/notifications.ts";
import { subSessionLimits, type Job } from "../shared/types.ts";
import { closeAfterTest, configured } from "./fixtures.ts";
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
  // Not awaited, its turn tells the owner and wakes nobody.
  const work = f.claim(child.id);
  assert.equal(work.session.toParent, undefined);
  f.finish(work, "Step 1 is built");
  assert.equal(
    turnNotification("working", f.store.require("sessions", child.id)),
    "Turn finished",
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
  // Stop cancels an await: the sub-session then tells the owner itself.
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
    "Turn finished",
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
      /only from a Build turn/,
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
