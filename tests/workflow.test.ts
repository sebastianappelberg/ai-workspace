import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import { seed } from "../server/seed.ts";
import {
  buildContext,
  claimRun,
  completeRun,
  continueWith,
  enqueue,
  startConversation,
  validateScope,
  workAction,
  type RunResult,
} from "../server/workflow.ts";
import type { WorkItem, RunRole } from "../shared/types.ts";
import { workBlocker } from "../shared/blockers.ts";

const base = "a".repeat(40),
  head = "b".repeat(40);

test("changing a production plan invalidates its previous production authorization", () => {
  const store = setup();
  store.put("workItems", {
    ...store.require("workItems", "first-improvement"),
    productionChange: true,
  });
  reviewedPlan(store);
  workAction(store, "first-improvement", "approve_production");
  workAction(store, "first-improvement", "message", "Use a smaller rollout.");
  assert.equal(
    store.require("workItems", "first-improvement").productionApprovedAt,
    undefined,
  );
  reviewedPlan(store, "A smaller rollout");
  assert.throws(
    () => workAction(store, "first-improvement", "approve"),
    /production change/,
  );
  store.close();
});
function setup() {
  const store = new Store();
  seed(store);
  const settings = store.require("settings", "settings");
  for (const role of Object.values(settings.roles))
    role.model = `${role.harness}-test`;
  store.put("settings", settings);
  store.put("repositories", {
    ...entity("repo"),
    projectId: "workspace",
    name: "Workspace",
    path: "/selected/repo",
    remote: "https://github.com/example/workspace",
    defaultBranch: "main",
    verification: ["npm test"],
  });
  store.put("workItems", {
    ...store.require("workItems", "first-improvement"),
    repositoryId: "repo",
  });
  return store;
}
function finish(store: Store, role: RunRole, result: Partial<RunResult> = {}) {
  const claimed = claimRun(store);
  assert.ok(claimed, `Expected claim for ${role}`);
  assert.equal(claimed.run.role, role);
  completeRun(store, claimed.run.id, claimed.run.leaseToken!, {
    status: "succeeded",
    output: `${role} complete`,
    ...result,
  });
  return claimed.run;
}
/** Shapes a plan in the plan chat and has it reviewed once. */
function reviewedPlan(
  store: Store,
  plan = "The plan",
  review: Partial<RunResult> = { reviewPassed: true },
  id = "first-improvement",
) {
  if (store.require("workItems", id).status === "draft")
    workAction(store, id, "plan");
  finish(store, "planning", { plan, output: "I drafted the plan." });
  workAction(store, id, "review");
  return finish(store, "plan_review", review);
}
function approve(store: Store) {
  reviewedPlan(store);
  workAction(store, "first-improvement", "approve");
}
function ready(store: Store) {
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "verification", { headCommit: head });
  finish(store, "code_review", { headCommit: head, reviewPassed: true });
}

test("planning, production approval, implementation, and acceptance gates hold", () => {
  const store = setup();
  const work = store.require("workItems", "first-improvement");
  assert.throws(() => enqueue(store, "implementation", work), /approved plan/);
  assert.throws(() => workAction(store, work.id, "approve"), /review/);
  assert.throws(() => workAction(store, work.id, "accept"), /Acceptance/);
  store.put("workItems", { ...work, productionChange: true });
  assert.throws(() => workAction(store, work.id, "review"), /plan chat/);
  workAction(store, work.id, "plan");
  finish(store, "planning", { output: "Which rollout do you prefer?" });
  assert.throws(() => workAction(store, work.id, "review"), /not written/);
  workAction(store, work.id, "message", "A gradual one.");
  finish(store, "planning", { plan: "Gradual rollout" });
  workAction(store, work.id, "review");
  finish(store, "plan_review", { reviewPassed: true });
  assert.throws(
    () => workAction(store, work.id, "approve"),
    /production change/,
  );
  workAction(store, work.id, "approve_production");
  workAction(store, work.id, "approve");
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "verification", { headCommit: head });
  assert.throws(() => workAction(store, work.id, "accept"), /Acceptance/);
  finish(store, "code_review", { headCommit: head, reviewPassed: true });
  workAction(store, work.id, "accept");
  assert.equal(store.require("workItems", work.id).status, "delivering");
  store.close();
});

test("context includes only selected documents, repository and conversation", () => {
  const store = setup();
  const selected = store.require("workItems", "first-improvement");
  store.put("documents", {
    ...entity("private-document"),
    projectId: "everyday",
    title: "Secret",
    revision: 1,
  });
  store.put("revisions", {
    ...entity(),
    documentId: "private-document",
    number: 1,
    content: "PRIVATE-CONTENT",
    sourceMessageIds: [],
  });
  store.put("documents", {
    ...entity("unselected-document"),
    projectId: "workspace",
    title: "Unselected",
    revision: 1,
  });
  store.put("revisions", {
    ...entity(),
    documentId: "unselected-document",
    number: 1,
    content: "UNSELECTED-CONTENT",
    sourceMessageIds: [],
  });
  workAction(store, selected.id, "plan");
  const claimed = claimRun(store)!;
  assert.equal(claimed.context.documents.length, 1);
  assert.equal(claimed.context.repository?.id, "repo");
  assert.ok(!JSON.stringify(claimed.context).includes("PRIVATE-CONTENT"));
  assert.ok(!JSON.stringify(claimed.context).includes("UNSELECTED-CONTENT"));
  assert.throws(
    () =>
      validateScope(store, { ...selected, documentIds: ["private-document"] }),
    /another project/,
  );
  assert.throws(
    () => buildContext(store, { ...claimed.run, projectId: "everyday" }),
    /context mismatch/,
  );
  store.put("conversations", {
    ...entity("conversation"),
    projectId: "everyday",
    title: "Private",
  });
  assert.throws(
    () =>
      buildContext(store, { ...claimed.run, conversationId: "conversation" }),
    /context mismatch/,
  );
  store.close();
});

test("a review may use the author's harness and always starts a fresh session", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  finish(store, "planning", { plan: "Plan", sessionId: "planner-session" });
  const settings = store.require("settings", "settings");
  store.put("settings", {
    ...settings,
    roles: { ...settings.roles, review: settings.roles.planning },
  });
  workAction(store, "first-improvement", "review");
  const review = claimRun(store)!.run;
  assert.equal(review.role, "plan_review");
  assert.equal(review.harness, "codex");
  assert.equal(review.sessionId, undefined);
  store.close();
});

test("plan review runs once and its findings go to the owner, not back to the planner", () => {
  const store = setup();
  const findings = JSON.stringify({
    passed: false,
    findings: ["Clarify authentication"],
    summary: "One gap.",
  });
  reviewedPlan(store, "The plan", { reviewPassed: false, output: findings });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "awaiting_approval");
  assert.equal(claimRun(store), null, "no automatic re-plan");
  assert.throws(
    () => workAction(store, work.id, "approve"),
    /Acknowledge them/,
  );
  const chat = store
    .list("messages")
    .filter((m) => m.conversationId === work.conversationId);
  assert.equal(chat.at(-1)?.content, "One gap.");
  assert.ok(
    store
      .list("attention")
      .some((a) => a.subjectId === work.id && /1 finding/.test(a.title)),
  );
  workAction(store, work.id, "address_findings", undefined, {
    findings: ["Clarify authentication"],
  });
  const next = claimRun(store)!;
  assert.equal(next.run.role, "planning");
  assert.match(next.context.messages.at(-1)!.content, /Clarify authentication/);
  completeRun(store, next.run.id, next.run.leaseToken!, {
    status: "succeeded",
    output: "Covered authentication.",
    plan: "The plan, with authentication",
  });
  assert.equal(
    store.require("workItems", work.id).planReviewRunId,
    undefined,
    "a changed plan needs a new review",
  );
  workAction(store, work.id, "review");
  finish(store, "plan_review", { reviewPassed: true });
  workAction(store, work.id, "approve");
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "verification", { headCommit: head });
  finish(store, "code_review", {
    headCommit: head,
    reviewPassed: false,
    output: "Fix a race",
  });
  const fixed = "c".repeat(40);
  finish(store, "implementation", { headCommit: fixed, baseCommit: base });
  assert.equal(
    store.require("workItems", "first-improvement").verifiedCommit,
    undefined,
  );
  finish(store, "verification", { headCommit: fixed });
  finish(store, "code_review", { headCommit: fixed, reviewPassed: true });
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "awaiting_acceptance",
  );
  store.close();
});

test("the owner can approve a plan despite review findings by acknowledging them", () => {
  const store = setup();
  reviewedPlan(store, "The plan", {
    reviewPassed: false,
    output: JSON.stringify({
      passed: false,
      findings: ["Name the test files"],
      summary: "Minor gap.",
    }),
  });
  workAction(store, "first-improvement", "approve", undefined, {
    acknowledgeFindings: true,
  });
  const work = store.require("workItems", "first-improvement");
  assert.ok(work.findingsAcknowledgedAt);
  assert.match(work.feedback!, /Name the test files/);
  const next = claimRun(store)!;
  assert.equal(next.run.role, "implementation");
  store.close();
});

test("bounded code reviews pause for input and can resume repairs explicitly", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 1,
  });
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "verification", { headCommit: head });
  finish(store, "code_review", {
    headCommit: head,
    reviewPassed: false,
    output: JSON.stringify({
      passed: false,
      findings: ["Fix a race"],
      summary: "",
    }),
  });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "paused");
  assert.match(
    workBlocker(work, store.list("runs"))!.title,
    /code review found 1 issue/,
  );
  assert.equal(claimRun(store), null);
  workAction(store, "first-improvement", "resume");
  assert.equal(claimRun(store)?.run.role, "implementation");
  store.close();
});

test("a plan left paused by the old review loop reaches the owner's decision", () => {
  const store = setup();
  const work = store.require("workItems", "first-improvement");
  workAction(store, work.id, "plan");
  finish(store, "planning", { plan: "Old plan" });
  workAction(store, work.id, "review");
  finish(store, "plan_review", {
    reviewPassed: false,
    output:
      '```json\n{"passed":false,"findings":["Handle cron"],"summary":"s"}\n```',
  });
  // Recreate the state before plan chats: no chat and paused after the loop.
  store.put("workItems", {
    ...store.require("workItems", work.id),
    status: "paused",
    conversationId: undefined,
    planRevision: undefined,
    planReviewRunId: undefined,
  });
  const blocker = workBlocker(
    store.require("workItems", work.id),
    store.list("runs"),
  )!;
  assert.equal(blocker.kind, "review_findings");
  assert.deepEqual(blocker.findings, ["Handle cron"]);
  workAction(store, work.id, "resume");
  const resumed = store.require("workItems", work.id);
  assert.equal(resumed.status, "awaiting_approval");
  assert.equal(claimRun(store), null);
  const chat = store
    .list("messages")
    .filter((m) => m.conversationId === resumed.conversationId);
  assert.deepEqual(
    chat.map((m) => m.role),
    ["user", "assistant", "assistant"],
  );
  workAction(store, work.id, "approve", undefined, {
    acknowledgeFindings: true,
  });
  assert.equal(claimRun(store)?.run.role, "implementation");
  store.close();
});

test("plan chat turns continue the native session and apply inferred details safely", () => {
  const store = setup();
  const original = store.require("workItems", "first-improvement");
  store.put("workItems", {
    ...original,
    ...entity("dependency"),
    title: "Dependency",
    status: "draft",
  });
  store.put("documents", {
    ...entity("private-document"),
    projectId: "everyday",
    title: "Private",
    revision: 1,
  });
  workAction(store, original.id, "plan");
  const first = claimRun(store)!;
  assert.deepEqual(
    first.context.messages.map((m) => m.content),
    [original.description],
  );
  assert.ok(first.context.projectWorkItems?.some((w) => w.id === "dependency"));
  completeRun(store, first.run.id, first.run.leaseToken!, {
    status: "succeeded",
    output: "Two questions first.",
    sessionId: "native-session",
    questions: [
      {
        question: "Which scope?",
        options: [{ label: "Small" }, { label: "Large" }],
      },
    ],
    details: {
      title: "Sharper title",
      productionChange: true,
      dependsOn: ["dependency", "missing"],
      documentIds: ["workspace-vision", "private-document"],
    },
  });
  let work = store.require("workItems", original.id);
  assert.equal(work.title, "Sharper title");
  assert.equal(work.productionChange, true);
  assert.deepEqual(work.dependsOn, ["dependency"]);
  assert.deepEqual(work.documentIds, ["workspace-vision"]);
  const reply = store.list("messages").at(-1)!;
  assert.equal(reply.questions?.[0].question, "Which scope?");
  assert.ok(
    store
      .list("attention")
      .some((a) => a.kind === "reply" && /1 question/.test(a.detail)),
  );
  workAction(store, original.id, "message", "Small.");
  assert.ok(
    !store.list("attention").some((a) => a.kind === "reply" && !a.resolvedAt),
  );
  store.put("workItems", {
    ...store.require("workItems", "dependency"),
    status: "delivered",
  });
  const second = claimRun(store)!;
  assert.equal(second.run.sessionId, "native-session");
  completeRun(store, second.run.id, second.run.leaseToken!, {
    status: "succeeded",
    output: "Planned the small scope.",
    plan: "Small plan",
    details: { productionChange: false, dependsOn: [] },
  });
  work = store.require("workItems", original.id);
  assert.equal(work.productionChange, true, "only the owner lowers it");
  assert.deepEqual(work.dependsOn, ["dependency"], "only the owner removes it");
  assert.equal(work.plan, "Small plan");
  assert.equal(work.planRevision, 1);
  assert.equal(store.list("messages").at(-1)!.planRevision, 1);
  // A different planning harness cannot continue another harness's session.
  const settings = store.require("settings", "settings");
  store.put("settings", {
    ...settings,
    roles: {
      ...settings.roles,
      planning: { ...settings.roles.planning, harness: "claude" },
    },
  });
  workAction(store, original.id, "message", "One more thing.");
  assert.equal(claimRun(store)!.run.sessionId, undefined);
  store.close();
});

test("failed verification triggers a bounded repair within the approved scope", () => {
  const store = setup();
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "verification", {
    status: "failed",
    output: "Expected 2 but received 1",
  });
  const next = claimRun(store)!;
  assert.equal(next.run.role, "implementation");
  assert.match(next.context.work!.feedback!, /Expected 2/);
  assert.ok(next.context.work!.planApprovedAt);
  store.close();
});

test("dependency ordering, cycles, concurrency and repository locks are enforced", () => {
  const store = setup();
  const original = store.require("workItems", "first-improvement");
  const dependency: WorkItem = {
    ...original,
    ...entity("dependency"),
    status: "draft",
    dependsOn: [],
  };
  store.put("workItems", dependency);
  store.put("workItems", { ...original, dependsOn: ["dependency"] });
  assert.throws(
    () => validateScope(store, { ...dependency, dependsOn: [original.id] }),
    /cycle/,
  );
  workAction(store, original.id, "plan");
  assert.equal(claimRun(store), null);
  store.put("workItems", { ...dependency, status: "delivered" });
  const first = claimRun(store)!;
  assert.ok(first);
  store.put("settings", {
    ...store.require("settings", "settings"),
    concurrency: 2,
  });
  const another: WorkItem = {
    ...original,
    ...entity("another"),
    dependsOn: [],
  };
  store.put("workItems", another);
  workAction(store, another.id, "plan");
  assert.equal(
    claimRun(store),
    null,
    "same repository remains locked even with a spare slot",
  );
  store.put("runs", {
    ...first.run,
    leaseUntil: new Date(Date.now() - 1).toISOString(),
  });
  assert.equal(
    claimRun(store),
    null,
    "paused checkout retains repository lock",
  );
  store.close();
});

test("interrupted leases pause, resume the same run, and reject obsolete completions", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  const first = claimRun(store)!;
  store.put("runs", {
    ...first.run,
    sessionId: "native-session",
    checkpoint: "durable context",
    leaseUntil: new Date(Date.now() - 1).toISOString(),
  });
  assert.throws(
    () =>
      completeRun(store, first.run.id, first.run.leaseToken!, {
        status: "succeeded",
        output: "too late",
      }),
    /expired/,
  );
  assert.equal(claimRun(store), null);
  workAction(store, "first-improvement", "resume");
  const resumed = claimRun(store)!;
  assert.equal(resumed.run.id, first.run.id);
  assert.equal(resumed.run.sessionId, "native-session");
  assert.equal(resumed.context.handover, "durable context");
  assert.notEqual(resumed.run.leaseToken, first.run.leaseToken);
  assert.throws(
    () =>
      completeRun(store, resumed.run.id, first.run.leaseToken!, {
        status: "succeeded",
        output: "old process",
      }),
    /Stale/,
  );
  completeRun(store, resumed.run.id, resumed.run.leaseToken!, {
    status: "succeeded",
    output: "Here is the plan.",
    plan: "Current plan",
  });
  const count = store.list("runs").length;
  completeRun(store, resumed.run.id, resumed.run.leaseToken!, {
    status: "succeeded",
    output: "Repeated result",
    plan: "Repeated plan",
  });
  assert.equal(store.list("runs").length, count);
  assert.equal(
    store.require("workItems", "first-improvement").plan,
    "Current plan",
  );
  store.close();
});

test("quota pauses retain run identity and resume only when their retry time arrives", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  const first = claimRun(store)!;
  completeRun(store, first.run.id, first.run.leaseToken!, {
    status: "paused",
    output: "Quota exhausted",
    sessionId: "resume-me",
    retryAt: new Date(Date.now() + 60000).toISOString(),
  });
  assert.equal(claimRun(store), null);
  store.put("runs", {
    ...store.require("runs", first.run.id),
    retryAt: new Date(Date.now() - 1).toISOString(),
  });
  const resumed = claimRun(store)!;
  assert.equal(resumed.run.id, first.run.id);
  assert.equal(resumed.run.sessionId, "resume-me");
  store.close();
});

/** Pauses the claimed run on a usage limit, as the worker reports it. */
function hitQuota(store: Store) {
  const claimed = claimRun(store)!;
  completeRun(store, claimed.run.id, claimed.run.leaseToken!, {
    status: "paused",
    output: "You have hit your usage limit",
    sessionId: "codex-session",
    stopReason: "quota",
    retryAt: new Date(Date.now() + 60000).toISOString(),
  });
  return store.require("runs", claimed.run.id);
}
const claude = {
  harness: "claude",
  model: "claude-test",
  effort: "max",
} as const;

test("a quota-paused run continues at once on another harness in a fresh session", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  const paused = hitQuota(store);
  assert.equal(
    workBlocker(
      store.require("workItems", "first-improvement"),
      store.list("runs"),
    )!.kind,
    "quota",
  );
  const next = continueWith(store, paused.id, claude);
  const stopped = store.require("runs", paused.id);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.supersededBy, next.id);
  assert.equal(stopped.retryAt, undefined);
  assert.equal(stopped.stopReason, "quota");
  assert.equal(next.role, "planning");
  assert.equal(next.harness, "claude");
  assert.equal(next.model, "claude-test");
  assert.equal(next.effort, "max");
  assert.equal(next.sessionId, undefined);
  assert.equal(next.checkpoint, paused.checkpoint);
  assert.equal(next.attempt, paused.attempt);
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "planning",
  );
  assert.equal(claimRun(store)!.run.id, next.id);
  // Settings are untouched: the switch applies to this run only.
  assert.equal(
    store.require("settings", "settings").roles.planning.harness,
    "codex",
  );
  store.close();
});

test("only the latest stopped agent run can continue elsewhere, once", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  const running = claimRun(store)!.run;
  assert.throws(
    () => continueWith(store, running.id, claude),
    /paused or failed/,
  );
  completeRun(store, running.id, running.leaseToken!, {
    status: "paused",
    output: "You have hit your usage limit",
    retryAt: new Date(Date.now() + 60000).toISOString(),
  });
  assert.throws(
    () => continueWith(store, running.id, { ...claude, model: " " }),
    /Choose a model/,
  );
  assert.equal(store.require("runs", running.id).status, "paused");
  continueWith(store, running.id, claude);
  assert.throws(() => continueWith(store, running.id, claude), /already/);
  store.close();
});

test("continuing a code review elsewhere does not use up a repair round", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 2,
  });
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "verification", { headCommit: head });
  const paused = hitQuota(store);
  assert.equal(paused.role, "code_review");
  const next = continueWith(store, paused.id, {
    harness: "codex",
    model: "codex-test",
    effort: "high",
  });
  assert.equal(next.attempt, 1);
  finish(store, "code_review", {
    headCommit: head,
    reviewPassed: false,
    output: JSON.stringify({ passed: false, findings: ["Fix"], summary: "" }),
  });
  // One real round of two: the finding goes back to implementation.
  assert.equal(claimRun(store)?.run.role, "implementation");
  store.close();
});

test("a conversation turn stopped by a usage limit continues on another harness", () => {
  const store = setup();
  const conversation = startConversation(store, {
    projectId: "workspace",
    title: "Next steps",
    message: "What should we build next?",
  });
  const paused = hitQuota(store);
  assert.equal(paused.conversationId, conversation.id);
  const next = continueWith(store, paused.id, claude);
  assert.equal(next.conversationId, conversation.id);
  assert.equal(next.role, "conversation");
  assert.equal(claimRun(store)!.run.harness, "claude");
  store.close();
});

test("a continued review reports the rounds that count toward the limit", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 1,
  });
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "verification", { headCommit: head });
  continueWith(store, hitQuota(store).id, claude);
  finish(store, "code_review", {
    headCommit: head,
    reviewPassed: false,
    output: JSON.stringify({ passed: false, findings: ["Fix"], summary: "" }),
  });
  const blocker = workBlocker(
    store.require("workItems", "first-improvement"),
    store.list("runs"),
  )!;
  assert.equal(blocker.kind, "review_findings");
  assert.doesNotMatch(blocker.title, /rounds/);
  store.close();
});

test("continuing a stopped run resolves its usage limit notice", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  const paused = hitQuota(store);
  const open = () =>
    store
      .list("attention")
      .filter((a) => a.subjectId === paused.workItemId && !a.resolvedAt);
  assert.ok(open().some((a) => a.kind === "run"));
  continueWith(store, paused.id, claude);
  assert.ok(!open().some((a) => a.kind === "run"));
  store.close();
});

test("a wrap-up continued elsewhere still produces the draft", () => {
  const store = setup();
  const conversation = startConversation(store, {
    projectId: "workspace",
    title: "Wrap",
    message: "Hello",
  });
  finish(store, "conversation", { sessionId: "chat-session" });
  const wrap = enqueue(store, "conversation", undefined, conversation.id);
  store.put("runs", { ...wrap, purpose: "wrap" });
  const stopped = hitQuota(store);
  assert.equal(stopped.purpose, "wrap");
  const next = continueWith(store, stopped.id, claude);
  assert.equal(next.purpose, "wrap");
  finish(store, "conversation", { output: "# Draft" });
  assert.equal(
    store.require("conversations", conversation.id).wrapDraft,
    "# Draft",
  );
  store.close();
});

test("an interrupted run must be resumed, not continued elsewhere", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  const running = claimRun(store)!.run;
  store.put("runs", {
    ...store.require("runs", running.id),
    leaseUntil: new Date(Date.now() - 1).toISOString(),
  });
  claimRun(store);
  const interrupted = store.require("runs", running.id);
  assert.equal(interrupted.stopReason, "interrupted");
  assert.throws(
    () => continueWith(store, interrupted.id, claude),
    /usage limit or expired sign-in/,
  );
  assert.equal(store.require("runs", running.id).status, "paused");
  store.close();
});

test("the turn after one continued elsewhere does not resume an older session", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  finish(store, "planning", { plan: "Plan", sessionId: "codex-1" });
  workAction(store, "first-improvement", "message", "Change it.");
  continueWith(store, hitQuota(store).id, claude);
  finish(store, "planning", { plan: "Plan 2", sessionId: "claude-1" });
  workAction(store, "first-improvement", "message", "And this.");
  const next = claimRun(store)!.run;
  assert.equal(next.harness, "codex");
  assert.equal(next.sessionId, undefined);
  store.close();
});

test("upstream change invalidates acceptance, verification and review before delivery", () => {
  const store = setup();
  ready(store);
  workAction(store, "first-improvement", "accept");
  finish(store, "delivery", { invalidated: true });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.acceptedAt, undefined);
  assert.equal(work.verifiedCommit, undefined);
  assert.equal(work.reviewedCommit, undefined);
  assert.equal(work.status, "implementing");
  assert.throws(() => workAction(store, work.id, "accept"), /Acceptance/);
  store.close();
});

test("successful delivery prepares only the previously agreed next milestone once", () => {
  const store = setup();
  store.put("workItems", {
    ...store.require("workItems", "first-improvement"),
    nextMilestone: "Improve the attention filter",
  });
  ready(store);
  workAction(store, "first-improvement", "accept");
  const run = finish(store, "delivery", {
    pullRequest: "https://github.com/example/workspace/pull/1",
  });
  completeRun(store, run.id, run.leaseToken!, {
    status: "succeeded",
    output: "Already delivered",
    pullRequest: "https://github.com/example/workspace/pull/1",
  });
  const next = store
    .list("workItems")
    .filter((w) => w.id !== "first-improvement");
  assert.equal(next.length, 1);
  assert.equal(next[0].description, "Improve the attention filter");
  assert.deepEqual(next[0].dependsOn, ["first-improvement"]);
  assert.deepEqual(next[0].documentIds, ["workspace-vision"]);
  assert.equal(next[0].status, "planning");
  reviewedPlan(store, "Next plan", { reviewPassed: true }, next[0].id);
  assert.equal(
    store.require("workItems", next[0].id).status,
    "awaiting_approval",
  );
  assert.equal(claimRun(store), null, "next scope still needs owner approval");
  store.close();
});
