import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import { seed } from "../server/seed.ts";
import {
  archiveWork,
  buildContext,
  claimRun,
  clearModelChoice,
  completeRun,
  continueWith,
  enqueue,
  startConversation,
  validateScope,
  workAction,
  type RunResult,
} from "../server/workflow.ts";
import type {
  WorkItem,
  RunRole,
  PullRequestObservation,
} from "../shared/types.ts";
import {
  observePullRequest,
  watchedPullRequests,
} from "../server/pull-requests.ts";
import { workBlocker } from "../shared/blockers.ts";
import { createApp } from "../server/app.ts";

const base = "a".repeat(40),
  head = "b".repeat(40);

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
    setupStatus: "ready",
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
/** Shapes a plan in the plan chat; with no questions it goes to review. */
function reviewedPlan(
  store: Store,
  plan = "The plan",
  review: Partial<RunResult> = { reviewPassed: true },
  id = "first-improvement",
) {
  if (store.require("workItems", id).status === "draft")
    workAction(store, id, "plan");
  finish(store, "planning", { plan, output: "I drafted the plan." });
  return finish(store, "plan_review", review);
}
function approve(store: Store) {
  reviewedPlan(store);
  workAction(store, "first-improvement", "approve");
}
function ready(store: Store) {
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "code_review", { headCommit: head, reviewPassed: true });
}
const pullRequest = "https://github.com/example/workspace/pull/7";
/** Takes the reviewed work to a draft pull request whose CI is running. */
function opened(store: Store) {
  ready(store);
  deliver(store);
}
/** Pushes the reviewed commit to the draft pull request. */
function deliver(store: Store, commit = head) {
  finish(store, "delivery", {
    headCommit: commit,
    pullRequest,
    pullRequestNumber: 7,
  });
}
/** Reports one read of the pull request, as the worker would. */
function observe(
  store: Store,
  observation: Partial<PullRequestObservation> = {},
  id = "first-improvement",
) {
  return observePullRequest(store, id, {
    state: "open",
    draft: true,
    headCommit: store.require("workItems", id).headCommit!,
    conflicting: false,
    checks: [],
    feedback: [],
    ...observation,
  });
}
const check = (
  status: "pending" | "passed" | "failed",
  fields: Partial<PullRequestObservation["checks"][number]> = {},
) => {
  const name = fields.name || "test";
  return {
    id: "11",
    key: `1/${name}`,
    name,
    status,
    rerunnable: true,
    ...fields,
  };
};

test("planning, implementation, and review gates hold", () => {
  const store = setup();
  const work = store.require("workItems", "first-improvement");
  assert.throws(() => enqueue(store, "implementation", work), /approved plan/);
  assert.throws(() => workAction(store, work.id, "approve"), /review/);
  assert.throws(() => enqueue(store, "delivery", work), /independent review/);
  assert.throws(() => workAction(store, work.id, "review"), /plan chat/);
  workAction(store, work.id, "plan");
  finish(store, "planning", { output: "Which rollout do you prefer?" });
  assert.throws(() => workAction(store, work.id, "review"), /not written/);
  workAction(store, work.id, "message", "A gradual one.");
  finish(store, "planning", { plan: "Gradual rollout" });
  // A planner that needs nothing more sends its plan to review on its own.
  finish(store, "plan_review", { reviewPassed: true });
  workAction(store, work.id, "approve");
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  // The implementer verifies as it works; review comes next, then the push.
  assert.equal(claimRun(store)!.run.role, "code_review");
  store.close();
  const reviewed = setup();
  ready(reviewed);
  assert.equal(
    reviewed.require("workItems", work.id).status,
    "delivering",
    "a reviewed commit is pushed without waiting for the owner",
  );
  reviewed.close();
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
  const settings = store.require("settings", "settings");
  store.put("settings", {
    ...settings,
    roles: { ...settings.roles, review: settings.roles.planning },
  });
  workAction(store, "first-improvement", "plan");
  finish(store, "planning", { plan: "Plan", sessionId: "planner-session" });
  const review = claimRun(store)!.run;
  assert.equal(review.role, "plan_review");
  assert.equal(review.harness, "codex");
  assert.equal(review.sessionId, undefined);
  store.close();
});

const reviewWith = (...findings: string[]): Partial<RunResult> => ({
  reviewPassed: false,
  output: JSON.stringify({ passed: false, findings, summary: "Gaps." }),
});
const openAttention = (store: Store, id = "first-improvement") =>
  store.list("attention").filter((a) => a.subjectId === id && !a.resolvedAt);

test("plan review findings go back to the planner until the review passes", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  finish(store, "planning", {
    plan: "The plan",
    output: "I drafted the plan.",
    sessionId: "planner-session",
  });
  assert.deepEqual(openAttention(store), [], "the owner is not needed yet");
  finish(store, "plan_review", reviewWith("Clarify authentication"));
  let work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "planning");
  assert.equal(work.planRounds, 1);
  assert.deepEqual(openAttention(store), []);
  const revision = claimRun(store)!;
  assert.equal(revision.run.role, "planning");
  assert.equal(revision.run.sessionId, "planner-session");
  assert.match(revision.context.work!.feedback!, /Clarify authentication/);
  assert.equal(
    revision.context.messages.filter((m) => m.role === "user").length,
    1,
    "the findings are not put in the owner's mouth",
  );
  completeRun(store, revision.run.id, revision.run.leaseToken!, {
    status: "succeeded",
    output: "Covered authentication.",
    plan: "The plan, with authentication",
  });
  assert.equal(
    store.require("workItems", "first-improvement").feedback,
    undefined,
  );
  const second = claimRun(store)!;
  assert.equal(second.run.role, "plan_review");
  assert.equal(second.run.sessionId, undefined);
  assert.deepEqual(second.context.previousFindings, ["Clarify authentication"]);
  completeRun(store, second.run.id, second.run.leaseToken!, {
    status: "succeeded",
    output: "Covered.",
    reviewPassed: true,
  });
  work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "awaiting_approval");
  const [approval] = openAttention(store);
  assert.match(approval.title, /Approve plan/);
  assert.match(approval.detail, /after 1 automatic revision of the plan/);
  workAction(store, work.id, "approve");
  assert.equal(claimRun(store)!.run.role, "implementation");
  store.close();
});

test("plan review findings reach the owner when the review rounds run out", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 2,
  });
  reviewedPlan(store, "The plan", reviewWith("Clarify authentication"));
  finish(store, "planning", { plan: "The plan, revised" });
  finish(store, "plan_review", reviewWith("Name the test file"));
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "awaiting_approval");
  assert.equal(claimRun(store), null, "no third review");
  assert.throws(
    () => workAction(store, work.id, "approve"),
    /Acknowledge them/,
  );
  const [approval] = openAttention(store);
  assert.match(approval.title, /1 finding/);
  assert.match(approval.detail, /still raised findings after 1 automatic/);
  // The owner's own turn starts a fresh loop with a full set of rounds.
  workAction(store, work.id, "address_findings", undefined, {
    findings: ["Name the test file"],
  });
  assert.equal(store.require("workItems", work.id).planRounds, undefined);
  const next = claimRun(store)!;
  assert.equal(next.run.role, "planning");
  assert.match(next.context.messages.at(-1)!.content, /Name the test file/);
  assert.equal(next.context.work!.feedback, undefined);
  store.close();
});

test("a planner that disputes the review's findings leaves the decision to the owner", () => {
  const store = setup();
  const review = reviewedPlan(store, "The plan", reviewWith("Add a cache"));
  finish(store, "planning", {
    plan: "The plan",
    output: "A cache is out of scope; the owner asked for the smallest change.",
  });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "awaiting_approval");
  assert.equal(work.planReviewRunId, review.id);
  assert.equal(claimRun(store), null);
  const [approval] = openAttention(store);
  assert.match(approval.detail, /left the plan unchanged/);
  assert.match(approval.detail, /Add a cache/);
  workAction(store, work.id, "approve", undefined, {
    acknowledgeFindings: true,
  });
  store.close();
});

test("a revision that changes only the details goes back to review, not to the owner", () => {
  const store = setup();
  store.put("workItems", {
    ...entity("dependency"),
    projectId: "workspace",
    title: "Dependency",
    description: "First",
    status: "delivered",
    plan: "",
    documentIds: [],
    dependsOn: [],
  });
  reviewedPlan(store, "The plan", reviewWith("Depend on the dependency"));
  finish(store, "planning", {
    plan: "The plan",
    output: "Added the prerequisite.",
    details: { dependsOn: ["dependency"] },
  });
  const work = store.require("workItems", "first-improvement");
  assert.deepEqual(work.dependsOn, ["dependency"]);
  assert.equal(work.planReviewRunId, undefined);
  const review = claimRun(store)!;
  assert.equal(review.run.role, "plan_review");
  assert.deepEqual(review.context.previousFindings, [
    "Depend on the dependency",
  ]);
  store.close();
});

test("a review that did not pass needs acknowledgement even without listed findings", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 1,
  });
  reviewedPlan(store, "The plan", {
    reviewPassed: false,
    output: JSON.stringify({ passed: false, findings: [], summary: "Unsure." }),
  });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "awaiting_approval");
  assert.match(openAttention(store)[0].detail, /did not pass: Unsure/);
  assert.throws(() => workAction(store, work.id, "approve"), /Acknowledge/);
  // A review recorded before verdicts were required has none to show.
  store.put("runs", {
    ...store.require("runs", work.planReviewRunId!),
    output: "Looks fine.",
  });
  assert.throws(() => workAction(store, work.id, "approve"), /Acknowledge/);
  workAction(store, work.id, "approve", undefined, {
    acknowledgeFindings: true,
  });
  store.close();
});

test("editing details of a reviewed plan reopens it for a new review", async () => {
  const store = setup();
  reviewedPlan(store);
  const origin = "http://localhost:3080";
  const app = createApp(store, {
    origin,
    devAuth: true,
    dataDir: "/tmp/unused-workflow-edit-test",
  });
  const response = await app.request(
    `${origin}/api/work-items/first-improvement`,
    {
      method: "PATCH",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "A sharper title" }),
    },
  );
  assert.equal(response.status, 200);
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.title, "A sharper title");
  assert.equal(work.status, "planning");
  assert.equal(work.planReviewRunId, undefined);
  assert.ok(!openAttention(store).some((a) => a.kind === "approval"));
  assert.throws(() => workAction(store, work.id, "approve"), /review/);
  workAction(store, work.id, "review");
  assert.equal(claimRun(store)!.run.role, "plan_review");
  store.close();
});

test("a finding that needs the owner's decision stops the loop with a question", () => {
  const store = setup();
  reviewedPlan(store, "The plan", reviewWith("Which browsers are supported?"));
  finish(store, "planning", {
    output: "The review asks about browser support.",
    questions: [
      {
        question: "Which browsers?",
        options: [{ label: "Evergreen" }, { label: "Including Safari 15" }],
      },
    ],
  });
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "planning",
  );
  assert.equal(claimRun(store), null);
  assert.ok(openAttention(store).some((a) => a.kind === "reply"));
  workAction(store, "first-improvement", "message", "Evergreen.");
  finish(store, "planning", { plan: "The plan, for evergreen browsers" });
  const review = claimRun(store)!;
  assert.equal(review.run.role, "plan_review");
  assert.equal(
    review.context.previousFindings,
    undefined,
    "the owner's answer starts a fresh review",
  );
  store.close();
});

test("a plan that cannot go to review keeps the planner's reply and asks the owner", () => {
  const store = setup();
  const settings = store.require("settings", "settings");
  store.put("settings", {
    ...settings,
    roles: {
      ...settings.roles,
      review: { ...settings.roles.review, model: "" },
    },
  });
  workAction(store, "first-improvement", "plan");
  finish(store, "planning", { plan: "The plan", output: "Drafted." });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "planning");
  assert.equal(work.plan, "The plan");
  assert.equal(store.list("messages").at(-1)!.content, "Drafted.");
  const [reply] = openAttention(store);
  assert.match(
    reply.detail,
    /could not go to review: Configure an explicit model/,
  );
  store.close();
});

test("a planning reply without a plan waits for the owner instead of reviewing", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  finish(store, "planning", { output: "What outcome do you want?" });
  assert.equal(claimRun(store), null);
  assert.ok(openAttention(store).some((a) => a.kind === "reply"));
  store.close();
});

test("the owner can approve a plan despite review findings by acknowledging them", () => {
  const store = setup();
  // A single review round sends findings straight to the owner.
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 1,
  });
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
      dependsOn: ["dependency", "missing"],
      documentIds: ["workspace-vision", "private-document"],
    },
  });
  let work = store.require("workItems", original.id);
  assert.equal(work.title, "Sharper title");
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
    details: { dependsOn: [] },
  });
  work = store.require("workItems", original.id);
  assert.deepEqual(work.dependsOn, ["dependency"], "only the owner removes it");
  assert.equal(work.plan, "Small plan");
  assert.equal(work.planRevision, 1);
  assert.equal(store.list("messages").at(-1)!.planRevision, 1);
  finish(store, "plan_review", { reviewPassed: true });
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

test("a review that could not run stops for the owner instead of repairing", () => {
  const store = setup();
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "code_review", {
    status: "failed",
    output: "Failed to authenticate. Please run /login",
    stopReason: "auth",
  });
  let work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "failed");
  assert.equal(work.feedback, undefined);
  assert.equal(workBlocker(work, store.list("runs"))!.kind, "auth");
  assert.equal(claimRun(store), null, "no implementation run");
  workAction(store, work.id, "resume");
  assert.equal(claimRun(store)!.run.role, "code_review");
  store.close();
});

test("code review findings and CI failures share one repair budget per cycle", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 2,
  });
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  finish(store, "code_review", {
    headCommit: head,
    reviewPassed: false,
    output: JSON.stringify({ passed: false, findings: ["Race"], summary: "" }),
  });
  const fixed = "c".repeat(40);
  finish(store, "implementation", { headCommit: fixed, baseCommit: base });
  finish(store, "code_review", { headCommit: fixed, reviewPassed: true });
  deliver(store, fixed);
  observe(store, { checks: [check("failed", { rerunnable: false })] });
  let work = store.require("workItems", "first-improvement");
  assert.equal(
    work.status,
    "paused",
    "the second round pauses at a limit of 2",
  );
  const blocker = workBlocker(work, store.list("runs"))!;
  assert.equal(blocker.kind, "ci_failed");
  assert.match(blocker.title, /CI checks failed after 2 rounds/);
  assert.deepEqual(blocker.findings, ["test"]);
  assert.equal(claimRun(store), null);
  // The owner grants a fresh budget.
  workAction(store, work.id, "resume");
  work = store.require("workItems", "first-improvement");
  assert.equal(work.repairRounds, 0);
  assert.equal(claimRun(store)!.run.role, "implementation");
  store.close();
});

test("work paused at the repair limit still notices the owner merging the pull request", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    maxReviewAttempts: 1,
  });
  opened(store);
  observe(store, { checks: [check("failed", { rerunnable: false })] });
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "paused",
  );
  const [target] = watchedPullRequests(store);
  assert.equal(target.readLogs, false, "no repair follows, so no logs");
  // The owner fixes CI on the branch; the workspace does not act on it.
  const owners = "f".repeat(40);
  assert.deepEqual(
    observe(store, { headCommit: owners, checks: [check("passed")] }),
    {},
  );
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "paused",
  );
  assert.equal(claimRun(store), null);
  observe(store, { state: "merged", headCommit: owners });
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "delivered",
  );
  assert.ok(
    !store
      .list("attention")
      .some((a) => a.subjectId === "first-improvement" && !a.resolvedAt),
  );
  store.close();
});

test("a pull request is not watched while a run of its work is active", () => {
  const store = setup();
  opened(store);
  workAction(store, "first-improvement", "feedback", "Rename the flag.");
  assert.deepEqual(watchedPullRequests(store), []);
  store.close();
});

test("a failed job is run again only once its workflow has finished", () => {
  const store = setup();
  opened(store);
  const failing = check("failed", { log: "Flaky" });
  const lint = (status: "pending" | "passed") =>
    check(status, { id: "13", name: "lint" });
  assert.deepEqual(observe(store, { checks: [failing, lint("pending")] }), {});
  assert.deepEqual(observe(store, { checks: [failing, lint("passed")] }), {
    rerun: ["11"],
  });
  store.close();
});

test("feedback given while the pull request was being opened is not missed", () => {
  const store = setup();
  ready(store);
  const delivery = finish(store, "delivery", {
    headCommit: head,
    pullRequest,
    pullRequestNumber: 7,
  });
  assert.equal(
    store.require("workItems", "first-improvement").feedbackCursor,
    delivery.startedAt,
  );
  store.close();
});

test("the pull request description covers every round that changed the code", () => {
  const store = setup();
  approve(store);
  finish(store, "implementation", { question: "Keep the old flag?" });
  workAction(store, "first-improvement", "answer", "Yes, as an alias.");
  finish(store, "implementation", {
    headCommit: head,
    baseCommit: base,
    output: "Renamed the flag.",
  });
  finish(store, "code_review", {
    headCommit: head,
    reviewPassed: false,
    output: JSON.stringify({ passed: false, findings: ["Race"], summary: "" }),
  });
  const fixed = "c".repeat(40);
  finish(store, "implementation", {
    headCommit: fixed,
    baseCommit: base,
    output: "Fixed the race.",
  });
  finish(store, "code_review", { headCommit: fixed, reviewPassed: true });
  const delivery = claimRun(store)!;
  assert.equal(delivery.run.role, "delivery");
  assert.deepEqual(delivery.context.pullRequestNotes?.implementation, [
    "Renamed the flag.",
    "Fixed the race.",
  ]);
  store.close();
});

test("the owner starting a cycle resets repairs and asks for an upstream merge once", () => {
  const store = setup();
  approve(store);
  let work = store.require("workItems", "first-improvement");
  assert.equal(work.integrateUpstream, true);
  assert.equal(work.repairRounds, 0);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  work = store.require("workItems", "first-improvement");
  assert.equal(work.integrateUpstream, undefined, "repairs keep the base");
  finish(store, "code_review", { headCommit: head, reviewPassed: true });
  deliver(store);
  observe(store, { checks: [check("passed")] });
  workAction(store, work.id, "feedback", "Also rename the flag.");
  work = store.require("workItems", "first-improvement");
  assert.equal(work.integrateUpstream, true);
  assert.equal(work.repairRounds, 0);
  store.close();
});

test("a code review round receives the findings of the previous round", () => {
  const store = setup();
  approve(store);
  finish(store, "implementation", { headCommit: head, baseCommit: base });
  const first = claimRun(store)!;
  assert.equal(first.context.previousFindings, undefined);
  completeRun(store, first.run.id, first.run.leaseToken!, {
    status: "succeeded",
    headCommit: head,
    reviewPassed: false,
    output: JSON.stringify({
      passed: false,
      findings: ["Handle the empty list"],
      summary: "",
    }),
  });
  const fixed = "c".repeat(40);
  finish(store, "implementation", { headCommit: fixed, baseCommit: base });
  const second = claimRun(store)!;
  assert.equal(second.run.role, "code_review");
  assert.deepEqual(second.context.previousFindings, ["Handle the empty list"]);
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
  // Settings are untouched: the choice belongs to this work item.
  assert.equal(
    store.require("settings", "settings").roles.planning.harness,
    "codex",
  );
  store.close();
});

test("later turns of a continued step keep its model until the owner clears it", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  const continued = continueWith(store, hitQuota(store).id, claude);
  assert.deepEqual(
    store.require("workItems", "first-improvement").modelChoices?.planning
      ?.model,
    "claude-test",
  );
  finish(store, "planning", { sessionId: "claude-session" });
  workAction(store, "first-improvement", "message", "Keep it small.");
  const turn = claimRun(store)!.run;
  assert.equal(turn.harness, "claude");
  assert.equal(turn.model, "claude-test");
  assert.equal(turn.effort, "max");
  // The chosen model resumes the session of the run that continued the step.
  assert.equal(turn.sessionId, "claude-session");
  assert.notEqual(turn.id, continued.id);
  completeRun(store, turn.id, turn.leaseToken!, {
    status: "succeeded",
    output: "Done",
    sessionId: "claude-session",
  });
  // Other roles and other work items still use Settings.
  const other = store.put("workItems", {
    ...store.require("workItems", "first-improvement"),
    ...entity("other"),
    modelChoices: undefined,
    status: "draft",
    conversationId: undefined,
  });
  workAction(store, other.id, "plan");
  assert.equal(finish(store, "planning").harness, "codex");
  clearModelChoice(store, "workItems", "first-improvement", "planning");
  assert.equal(
    store.require("workItems", "first-improvement").modelChoices,
    undefined,
  );
  workAction(store, "first-improvement", "message", "Back to Codex.");
  const back = claimRun(store)!.run;
  assert.equal(back.harness, "codex");
  // That older harness never saw the switched turns, so it starts fresh.
  assert.equal(back.sessionId, undefined);
  store.close();
});

test("a continued conversation keeps its model for later turns", () => {
  const store = setup();
  const conversation = startConversation(store, {
    projectId: "workspace",
    title: "Next steps",
    message: "What should we build next?",
  });
  continueWith(store, hitQuota(store).id, claude);
  finish(store, "conversation");
  enqueue(store, "conversation", undefined, conversation.id);
  assert.equal(claimRun(store)!.run.harness, "claude");
  store.close();
});

test("a role's fallback continues a stopped run at once and keeps it for the step", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    fallbacks: { planning: claude },
  });
  workAction(store, "first-improvement", "plan");
  const stopped = hitQuota(store);
  assert.equal(stopped.status, "failed");
  const next = store.require("runs", stopped.supersededBy!);
  assert.equal(next.status, "queued");
  assert.equal(next.harness, "claude");
  let work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "planning");
  assert.equal(work.modelChoices?.planning?.fallback, true);
  assert.ok(
    !store
      .list("attention")
      .some(
        (a) => a.subjectId === work.id && a.kind === "run" && !a.resolvedAt,
      ),
  );
  // The fallback reaching its own limit stops for the owner instead of looping.
  const again = hitQuota(store);
  assert.equal(again.id, next.id);
  assert.equal(again.status, "paused");
  assert.equal(again.supersededBy, undefined);
  work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "paused");
  assert.equal(workBlocker(work, store.list("runs"))!.kind, "quota");
  store.close();
});

test("a fallback on the same harness does not replace an expired sign-in", () => {
  const store = setup();
  store.put("settings", {
    ...store.require("settings", "settings"),
    fallbacks: {
      planning: { harness: "codex", model: "codex-other", effort: "high" },
    },
  });
  workAction(store, "first-improvement", "plan");
  const claimed = claimRun(store)!;
  completeRun(store, claimed.run.id, claimed.run.leaseToken!, {
    status: "failed",
    output: "Not logged in",
    stopReason: "auth",
  });
  assert.equal(store.require("runs", claimed.run.id).supersededBy, undefined);
  // A usage limit on one model can still move to another of the same harness.
  continueWith(store, claimed.run.id, {
    harness: "codex",
    model: "codex-test",
    effort: "high",
  });
  const limited = hitQuota(store);
  assert.equal(
    store.require("runs", limited.supersededBy!).model,
    "codex-other",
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

test("a turn back on the original harness does not resume its older session", () => {
  const store = setup();
  workAction(store, "first-improvement", "plan");
  finish(store, "planning", { plan: "Plan", sessionId: "codex-1" });
  finish(store, "plan_review", { reviewPassed: true });
  workAction(store, "first-improvement", "message", "Change it.");
  continueWith(store, hitQuota(store).id, claude);
  finish(store, "planning", { plan: "Plan 2", sessionId: "claude-1" });
  finish(store, "plan_review", { reviewPassed: true });
  clearModelChoice(store, "workItems", "first-improvement", "planning");
  workAction(store, "first-improvement", "message", "And this.");
  const next = claimRun(store)!.run;
  assert.equal(next.harness, "codex");
  assert.equal(next.sessionId, undefined);
  store.close();
});

test("a draft pull request becomes ready for review once CI passes", () => {
  const store = setup();
  opened(store);
  let work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "checking");
  assert.equal(work.pullRequest, pullRequest);
  assert.deepEqual(watchedPullRequests(store), [
    {
      workItemId: work.id,
      remote: "https://github.com/example/workspace",
      number: 7,
      since: work.feedbackCursor,
      readLogs: true,
    },
  ]);
  assert.deepEqual(observe(store, { checks: [check("pending")] }), {});
  assert.equal(store.require("workItems", work.id).status, "checking");
  const preview = "https://preview.example.dev";
  assert.deepEqual(
    observe(store, { checks: [check("passed")], previewUrl: preview }),
    { ready: true },
  );
  // The owner is asked only once GitHub shows the pull request as ready.
  assert.equal(store.require("workItems", work.id).status, "checking");
  assert.deepEqual(
    observe(store, { checks: [check("passed")], previewUrl: preview }),
    { ready: true },
    "a failed ready request is made again",
  );
  assert.deepEqual(
    observe(store, { draft: false, checks: [check("passed")] }),
    {},
  );
  work = store.require("workItems", work.id);
  assert.equal(work.status, "in_review");
  assert.equal(work.pullRequestState!.previewUrl, preview);
  const notice = store
    .list("attention")
    .find((a) => a.subjectId === work.id && !a.resolvedAt)!;
  assert.equal(notice.kind, "acceptance");
  assert.match(notice.detail, /merging accepts the work/);
  assert.match(notice.detail, /preview\.example\.dev/);
  // Nothing changes while the owner reviews.
  assert.deepEqual(
    observe(store, { draft: false, checks: [check("passed")] }),
    {},
  );
  assert.equal(claimRun(store), null);
  store.close();
});

test("a repository without CI is ready for review once no checks have appeared for a while", () => {
  const store = setup();
  opened(store);
  assert.deepEqual(observe(store), {}, "checks may still be starting");
  const work = store.require("workItems", "first-improvement");
  store.put("workItems", {
    ...work,
    pullRequestState: {
      ...work.pullRequestState!,
      pushedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    },
  });
  assert.deepEqual(observe(store), { ready: true });
  observe(store, { draft: false });
  assert.equal(store.require("workItems", work.id).status, "in_review");
  store.close();
});

test("a failed Actions job runs once more before the agent repairs CI failures", () => {
  const store = setup();
  opened(store);
  const failing = check("failed", { log: "AssertionError: expected 2" });
  assert.deepEqual(observe(store, { checks: [failing] }), { rerun: ["11"] });
  // The failure from before the rerun is waiting on the rerun.
  assert.deepEqual(observe(store, { checks: [failing] }), {});
  assert.equal(
    store.require("workItems", "first-improvement").pullRequestState!.checks[0]
      .status,
    "pending",
  );
  assert.equal(claimRun(store), null);
  const again = check("failed", {
    id: "12",
    log: "AssertionError: expected 2",
  });
  // Other checks still running are waited for, so failures come in one round.
  observe(store, {
    checks: [again, check("pending", { id: "13", name: "lint" })],
  });
  assert.equal(claimRun(store), null);
  observe(store, {
    checks: [
      again,
      check("failed", {
        id: "14",
        name: "lint",
        rerunnable: false,
        log: "Unformatted file",
      }),
    ],
  });
  const repair = claimRun(store)!;
  assert.equal(repair.run.role, "implementation");
  const feedback = repair.context.work!.feedback!;
  assert.match(feedback, /CI checks failed/);
  assert.match(feedback, /## test[\s\S]*expected 2/);
  assert.match(feedback, /## lint[\s\S]*Unformatted file/);
  assert.equal(repair.context.work!.repairRounds, 1);
  store.close();
});

test("a rerun that never starts does not keep the pull request waiting", () => {
  const store = setup();
  opened(store);
  const failing = check("failed", { log: "Runner lost" });
  assert.deepEqual(observe(store, { checks: [failing] }), { rerun: ["11"] });
  const work = store.require("workItems", "first-improvement");
  store.put("workItems", {
    ...work,
    pullRequestState: {
      ...work.pullRequestState!,
      rerun: [
        {
          id: "11",
          key: "1/test",
          at: new Date(Date.now() - 20 * 60_000).toISOString(),
        },
      ],
    },
  });
  observe(store, { checks: [failing] });
  assert.equal(claimRun(store)!.run.role, "implementation");
  store.close();
});

test("owner comments on the pull request go back to the implementer", () => {
  const store = setup();
  opened(store);
  observe(store, { checks: [check("passed")] });
  const cursor = store.require(
    "workItems",
    "first-improvement",
  ).feedbackCursor!;
  const later = new Date(Date.parse(cursor) + 60_000).toISOString();
  const actions = observe(store, {
    draft: false,
    checks: [check("passed")],
    feedback: [
      {
        id: "comment:1",
        author: "owner",
        createdAt: new Date(Date.parse(cursor) - 60_000).toISOString(),
        body: "Already handled",
      },
      {
        id: "line:2",
        author: "owner",
        createdAt: later,
        body: "Rename this flag",
        path: "server/app.ts",
        line: 12,
      },
    ],
  });
  assert.deepEqual(actions, { draft: true });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "implementing");
  assert.equal(work.feedbackCursor, later);
  assert.equal(work.repairRounds, 0);
  assert.match(work.feedback!, /owner on server\/app\.ts:12: Rename this flag/);
  assert.doesNotMatch(work.feedback!, /Already handled/);
  assert.ok(
    !store
      .list("attention")
      .some(
        (a) =>
          a.subjectId === work.id && a.kind === "acceptance" && !a.resolvedAt,
      ),
  );
  // The repair is reviewed and pushed to the same pull request again.
  const fixed = "c".repeat(40);
  finish(store, "implementation", { headCommit: fixed, baseCommit: base });
  finish(store, "code_review", { headCommit: fixed, reviewPassed: true });
  deliver(store, fixed);
  assert.equal(store.require("workItems", work.id).status, "checking");
  store.close();
});

test("a conflicting pull request goes to the implementer to integrate upstream", () => {
  const store = setup();
  opened(store);
  assert.deepEqual(observe(store, { conflicting: true }), {});
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.integrateUpstream, true);
  assert.equal(work.reviewedCommit, undefined);
  assert.match(work.feedback!, /conflicts with the upstream branch/);
  assert.equal(work.status, "implementing");
  store.close();
});

test("the workspace leaves a pull request head it did not push alone", () => {
  const store = setup();
  opened(store);
  observe(store, {
    headCommit: "f".repeat(40),
    checks: [check("failed", { rerunnable: false })],
  });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "checking");
  assert.equal(claimRun(store), null);
  store.close();
});

test("an unreadable pull request is reported without changing the work", () => {
  const store = setup();
  opened(store);
  observe(store, { checks: [check("pending")] });
  const before = store.require("workItems", "first-improvement");
  // An unchanged pull request is not written again.
  observe(store, { checks: [check("pending")] });
  assert.equal(
    store.require("workItems", before.id).updatedAt,
    before.updatedAt,
  );
  observePullRequest(store, before.id, { error: "GitHub answered 404" });
  const work = store.require("workItems", before.id);
  assert.equal(work.pullRequestState!.error, "GitHub answered 404");
  assert.equal(work.status, "checking");
  store.close();
});

test("a pull request closed without merging closes the work", () => {
  const store = setup();
  opened(store);
  observe(store, { state: "closed" });
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "closed",
  );
  assert.deepEqual(watchedPullRequests(store), []);
  store.close();
});

test("merging the pull request delivers the work and drafts the recorded next milestone for the owner", () => {
  const store = setup();
  store.put("workItems", {
    ...store.require("workItems", "first-improvement"),
    nextMilestone: "Improve the attention filter",
  });
  opened(store);
  observe(store, { checks: [check("passed")] });
  observe(store, { state: "merged" });
  assert.equal(
    store.require("workItems", "first-improvement").status,
    "delivered",
  );
  // Later reads of a delivered item change nothing.
  observe(store, { state: "merged" });
  const next = store
    .list("workItems")
    .filter((w) => w.id !== "first-improvement");
  assert.equal(next.length, 1);
  assert.equal(next[0].description, "Improve the attention filter");
  assert.deepEqual(next[0].dependsOn, ["first-improvement"]);
  assert.deepEqual(next[0].documentIds, ["workspace-vision"]);
  assert.equal(next[0].title, "Improve the attention filter");
  // The planner records the milestone; only the owner starts it.
  assert.equal(next[0].status, "draft");
  assert.equal(claimRun(store), null, "nothing starts before the owner");
  const notice = store
    .list("attention")
    .find((a) => a.subjectId === next[0].id && !a.resolvedAt)!;
  assert.equal(notice.kind, "approval");
  assert.match(notice.detail, /Plan it if you still want it, or archive it/);
  workAction(store, next[0].id, "plan");
  assert.ok(store.require("attention", notice.id).resolvedAt);
  reviewedPlan(store, "Next plan", { reviewPassed: true }, next[0].id);
  assert.equal(
    store.require("workItems", next[0].id).status,
    "awaiting_approval",
  );
  assert.equal(claimRun(store), null, "next scope still needs owner approval");
  store.close();
});

test("an unwanted next milestone can be archived without undoing the merge", () => {
  const store = setup();
  store.put("workItems", {
    ...store.require("workItems", "first-improvement"),
    nextMilestone: "Independent review of this plan, then owner approval",
  });
  opened(store);
  observe(store, { state: "merged" });
  const work = store.require("workItems", "first-improvement");
  assert.equal(work.status, "delivered");
  const next = store.list("workItems").find((w) => w.id !== work.id)!;
  assert.equal(next.status, "draft");
  archiveWork(store, next.id);
  assert.ok(store.require("workItems", next.id).archivedAt);
  assert.equal(store.require("workItems", work.id).status, "delivered");
  assert.ok(
    !store
      .list("attention")
      .some((a) => a.subjectId === next.id && !a.resolvedAt),
  );
  store.close();
});
