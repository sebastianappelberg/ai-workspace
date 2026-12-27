// The delivery state machine, step by step, without a database.
import test from "node:test";
import assert from "node:assert/strict";
import {
  afterReviewFixStep,
  afterStep,
  automaticRetry,
  descriptionOnly,
  publicationRefusal,
  repairBudget,
  repairStop,
  repairFindings,
  retryDelivery,
  testFirst,
  type StepOutcome,
} from "../server/delivery-machine.ts";
import { settleVerdict, withRound } from "../shared/review.ts";
import type { Delivery, PriorFinding, ReviewVerdict } from "../shared/types.ts";

const a = "a".repeat(40),
  m = "c".repeat(40);
const delivery = (fields: Partial<Delivery> = {}): Delivery => ({
  id: "d",
  createdAt: "",
  updatedAt: "",
  projectId: "p",
  sessionId: "s",
  requestedBy: "owner",
  mode: "draft_pr",
  status: "reviewing",
  findings: [],
  repairs: 0,
  maxRepairs: repairBudget,
  ...fields,
});
/** A settled verdict whose introduced P1s are F1, F2, …. */
const failingWith = (...texts: string[]) =>
  settleVerdict({
    passed: false,
    findings: [],
    items: texts.map((text, i) => ({
      id: `F${i + 1}`,
      severity: "P1",
      introduced: true,
      text,
    })),
  }) as ReviewVerdict;
const step = (fields: Partial<StepOutcome>): StepOutcome => ({
  executionId: "e",
  kind: "review",
  status: "succeeded",
  ...fields,
});

test("every step outcome moves a delivery to exactly one next state", () => {
  const passing = {
    passed: true,
    findings: [],
    items: [],
    summary: "Adds X",
  };
  const failing = failingWith("file:1: bug");
  const merge = delivery({ mode: "merge_main", status: "integrating" });
  const cases: [
    string,
    Delivery,
    StepOutcome,
    Delivery["status"],
    ("review" | "repair")?,
    boolean?,
  ][] = [
    // Any step that did not succeed blocks the delivery for the owner.
    ["failed review", delivery(), step({ status: "failed" }), "blocked"],
    [
      "paused repair",
      delivery({ status: "repairing" }),
      step({ kind: "repair", status: "paused" }),
      "blocked",
    ],
    [
      "failed integration",
      merge,
      step({ kind: "integration", status: "failed" }),
      "blocked",
    ],
    // Reviews.
    [
      "passing review",
      delivery(),
      step({ review: passing, revision: a }),
      "ready",
    ],
    [
      "passing review without a revision",
      delivery(),
      step({ review: passing }),
      "blocked",
    ],
    ["missing verdict", delivery(), step({ revision: a }), "blocked"],
    [
      "contradictory verdict",
      delivery(),
      step({
        review: { passed: true, findings: ["x"], items: [] },
        revision: a,
      }),
      "blocked",
    ],
    [
      "failing verdict without findings",
      delivery(),
      step({ review: { passed: false, findings: [], items: [] }, revision: a }),
      "blocked",
    ],
    [
      "first blocking findings",
      delivery(),
      step({ review: failing, revision: a }),
      "repairing",
      "repair",
    ],
    [
      "findings after the last repair",
      delivery({ repairs: 3 }),
      step({ review: failing, revision: a }),
      "blocked",
    ],
    // Repairs.
    [
      "repair",
      delivery({ status: "repairing" }),
      step({ kind: "repair" }),
      "reviewing",
      "review",
    ],
    [
      "main repair asking the owner",
      delivery({ mode: "merge_main", status: "repairing" }),
      step({ kind: "repair", question: true }),
      "awaiting_input",
      undefined,
      true,
    ],
    [
      "draft repair ending with a question",
      delivery({ status: "repairing" }),
      step({ kind: "repair", question: true }),
      "reviewing",
      "review",
    ],
    // Main integration.
    [
      "clean integration",
      merge,
      step({ kind: "integration", mainRevision: m, revision: a }),
      "reviewing",
      "review",
    ],
    [
      "integration with conflicts",
      merge,
      step({
        kind: "integration",
        mainRevision: m,
        revision: a,
        conflictPaths: ["x"],
      }),
      "awaiting_input",
      undefined,
      true,
    ],
    [
      "integration asking the owner",
      merge,
      step({
        kind: "integration",
        mainRevision: m,
        revision: a,
        question: true,
      }),
      "awaiting_input",
      undefined,
      true,
    ],
    [
      "integration without a main revision",
      merge,
      step({ kind: "integration", revision: a }),
      "blocked",
    ],
    [
      "integration reusing a passing review",
      merge,
      step({
        kind: "integration",
        mainRevision: m,
        revision: a,
        reusableReview: { executionId: "r", verdict: passing },
      }),
      "ready",
    ],
  ];
  for (const [name, d, outcome, status, next, question] of cases) {
    const t = afterStep(d, outcome, "Title");
    assert.equal(t.delivery.status, status, name);
    assert.equal(t.next?.kind, next, name);
    assert.equal(!!t.question, !!question, name);
  }
});

test("a passing review authorizes exactly the reviewed revision, and a reused one records its source", () => {
  const ready = afterStep(
    delivery(),
    step({
      review: {
        passed: true,
        findings: [],
        items: [],
        notes: ["Checks: npm test passed"],
      },
      revision: a,
    }),
    "Session title",
  ).delivery;
  assert.equal(ready.reviewedRevision, a);
  assert.equal(ready.reviewExecutionId, "e");
  assert.equal(ready.summary, "Checks: npm test passed");
  assert.deepEqual(ready.validation, ["Checks: npm test passed"]);
  const reused = afterStep(
    delivery({ mode: "merge_main", status: "integrating" }),
    step({
      kind: "integration",
      mainRevision: m,
      revision: a,
      reusableReview: {
        executionId: "earlier",
        verdict: { passed: true, findings: [], items: [] },
      },
    }),
    "Title",
  ).delivery;
  assert.equal(reused.reviewReused, true);
  assert.equal(reused.reviewExecutionId, "earlier");
  assert.equal(reused.mainRevision, m);
  // Failures keep conflicts so a Build reply can continue resolving them.
  const blocked = afterStep(
    delivery({ mode: "merge_main", status: "integrating" }),
    step({
      kind: "integration",
      status: "failed",
      conflictPaths: ["x"],
      error: "Stopped",
    }),
    "Title",
  ).delivery;
  assert.deepEqual(blocked.conflictPaths, ["x"]);
  assert.equal(blocked.awaitingStep, "integration");
  assert.match(blocked.error!, /Merge conflicts remain/);
});

test("a retry repairs findings the last review left open before reviewing again", () => {
  const open = ["file:1: bug", "file:2: missing test"];
  const passing = { passed: true, findings: [], items: [] };
  // A stopped main merge with open findings still integrates first.
  const blocked = delivery({
    mode: "merge_main",
    status: "blocked",
    findings: open,
    repairs: 1,
    reviewedRevision: a,
    error: "Blocking findings remain after one repair.",
  });
  const merge = retryDelivery(blocked, "main");
  assert.equal(merge.kind, "integration");
  assert.equal(merge.delivery.status, "integrating");
  assert.deepEqual(merge.delivery.findings, open);
  assert.equal(merge.delivery.repairs, 0);
  assert.equal(merge.delivery.reviewedRevision, undefined);
  assert.equal(merge.delivery.error, undefined);
  assert.match(
    merge.content,
    /repair the findings the last independent review left open/,
  );
  // Integration then repairs them with the automatic repair's instructions,
  // even when the integrated code changed or a passing review is on offer.
  for (const outcome of [
    step({ kind: "integration", mainRevision: m, revision: a }),
    step({
      kind: "integration",
      mainRevision: m,
      revision: a,
      reusableReview: { executionId: "r", verdict: passing },
    }),
  ]) {
    const t = afterStep(merge.delivery, outcome, "Title");
    assert.equal(t.delivery.status, "repairing");
    assert.equal(t.delivery.reviewReused, false);
    assert.equal(t.delivery.reviewedRevision, undefined);
    assert.equal(t.delivery.repairs, 0, "the retry's repair is not counted");
    assert.equal(t.next?.kind, "repair");
    assert.equal(t.next?.intent, "edit");
    assert.match(t.next!.content, /Check that each still applies/);
    assert.ok(t.next!.content.endsWith(repairFindings(open).content));
  }
  // Conflicts wait for the owner and keep the findings for the repair after.
  const waiting = afterStep(
    merge.delivery,
    step({
      kind: "integration",
      mainRevision: m,
      revision: a,
      conflictPaths: ["x"],
    }),
    "Title",
  ).delivery;
  assert.equal(waiting.status, "awaiting_input");
  assert.deepEqual(waiting.findings, open);
  const failed = afterStep(
    merge.delivery,
    step({ kind: "integration", status: "failed", error: "Stopped" }),
    "Title",
  ).delivery;
  assert.deepEqual(failed.findings, open);
  // A finished repair hands the findings to the next review, which still
  // has the request's automatic repairs.
  const repaired = afterStep(
    { ...merge.delivery, status: "repairing" },
    step({ kind: "repair", revision: a }),
    "Title",
  );
  assert.equal(repaired.delivery.status, "reviewing");
  assert.deepEqual(repaired.delivery.findings, []);
  assert.equal(repaired.next?.kind, "review");
  const again = afterStep(
    repaired.delivery,
    step({ review: failingWith("file:3: new"), revision: a }),
    "Title",
  );
  assert.equal(again.delivery.status, "repairing");
  assert.equal(again.delivery.repairs, 1);
  assert.deepEqual(again.next, repairFindings(["F1 (P1): file:3: new"]));
  // An unfinished repair keeps them for the next retry.
  const paused = afterStep(
    { ...merge.delivery, status: "repairing" },
    step({ kind: "repair", status: "paused" }),
    "Title",
  ).delivery;
  assert.deepEqual(paused.findings, open);
  // A draft PR has nothing to integrate: its retry starts with the repair.
  const draft = retryDelivery(
    delivery({ status: "blocked", findings: open, repairs: 1 }),
    "main",
  );
  assert.equal(draft.kind, "repair");
  assert.equal(draft.delivery.status, "repairing");
  assert.equal(draft.delivery.repairs, 0);
  assert.match(draft.content, /^Retry the requested draft PR\. /);
  assert.ok(draft.content.endsWith(repairFindings(open).content));
});

test("a retry without open findings integrates or reviews as before", () => {
  const merge = retryDelivery(
    delivery({ mode: "merge_main", status: "blocked", error: "Stopped" }),
    "master",
  );
  assert.equal(merge.kind, "integration");
  assert.equal(merge.delivery.status, "integrating");
  assert.match(merge.content, /merge to master\..*reuse a passing review/);
  const clean = afterStep(
    merge.delivery,
    step({ kind: "integration", mainRevision: m, revision: a }),
    "Title",
  );
  assert.equal(clean.next?.kind, "review");
  assert.equal(
    afterStep(
      merge.delivery,
      step({
        kind: "integration",
        mainRevision: m,
        revision: a,
        reusableReview: {
          executionId: "r",
          verdict: { passed: true, findings: [], items: [] },
        },
      }),
      "Title",
    ).delivery.status,
    "ready",
  );
  const draft = retryDelivery(
    delivery({ status: "blocked", repairs: 1 }),
    "main",
  );
  assert.equal(draft.kind, "review");
  assert.equal(draft.delivery.status, "reviewing");
  assert.equal(draft.delivery.repairs, 0);
});

test("a review-and-fix cycle repairs once and verifies once", () => {
  const findings = failingWith("file:1: bug");
  const fix = afterReviewFixStep(step({ review: findings, revision: a }));
  assert.equal(fix?.kind, "repair");
  assert.ok(fix!.content.endsWith("\nF1 (P1): file:1: bug"));
  assert.doesNotMatch(fix!.content, /operation artifact|undefined/);
  assert.equal(afterReviewFixStep(step({ kind: "repair" }))?.kind, "review");
  assert.equal(
    afterReviewFixStep(
      step({ review: { passed: true, findings: [], items: [] }, revision: a }),
    ),
    undefined,
  );
  assert.equal(
    afterReviewFixStep(
      step({ review: findings, revision: a, status: "failed" }),
    ),
    undefined,
  );
});

test("publication reports need the lease, the reviewed revision and, for main, the recorded commit", () => {
  const squash = {
    revision: "f".repeat(40),
    mainRevision: m,
    reviewedRevision: a,
    date: "",
    message: "",
  };
  const ready = delivery({
    status: "ready",
    reviewedRevision: a,
    leaseToken: "lease",
  });
  const main = { ...ready, mode: "merge_main" as const, mainRevision: m };
  const cases: [
    string,
    Delivery,
    Parameters<typeof publicationRefusal>[1],
    boolean,
    boolean,
  ][] = [
    [
      "draft PR with the lease",
      ready,
      { status: "draft", prUrl: "https://x/1", revision: a },
      true,
      true,
    ],
    [
      "draft PR without the lease",
      ready,
      { status: "draft", prUrl: "https://x/1", revision: a },
      false,
      false,
    ],
    [
      "draft PR of another revision",
      ready,
      { status: "draft", prUrl: "https://x/1", revision: "b".repeat(40) },
      true,
      false,
    ],
    [
      "main merge before recording its commit",
      main,
      { status: "merged", revision: squash.revision },
      true,
      false,
    ],
    [
      "main merge of the recorded commit",
      { ...main, squash },
      { status: "merged", revision: squash.revision },
      true,
      true,
    ],
    [
      "main merge of another commit",
      { ...main, squash },
      { status: "merged", revision: a },
      true,
      false,
    ],
    [
      "main merge without the lease",
      { ...main, squash },
      { status: "merged", revision: squash.revision },
      false,
      false,
    ],
    ["reintegration of a draft", ready, { status: "integrating" }, true, false],
    [
      "observed PR checks",
      delivery({ status: "draft", prUrl: "https://x/1" }),
      { status: "checks" },
      false,
      true,
    ],
    [
      "a failure before the claim",
      { ...ready, leaseToken: undefined },
      { status: "blocked" },
      false,
      true,
    ],
    [
      "a failure while another publication holds the lease",
      ready,
      { status: "blocked" },
      false,
      false,
    ],
    [
      "a failure of a publication that already reported its PR",
      delivery({ status: "draft", prUrl: "https://x/1" }),
      { status: "blocked", leaseToken: "lease" },
      false,
      false,
    ],
    [
      "a publication blocked while it still pushes",
      { ...ready, status: "blocked" },
      { status: "blocked", leaseToken: "lease" },
      true,
      true,
    ],
    ...(["draft", "checks", "owner_review"] as const).map(
      (status): (typeof cases)[number] => [
        `an observation of a PR in ${status}`,
        delivery({ status, prUrl: "https://x/1" }),
        { status: "merged" },
        false,
        true,
      ],
    ),
    ...(
      [
        "integrating",
        "reviewing",
        "repairing",
        "testing",
        "awaiting_input",
        "blocked",
        "merged",
        "closed",
      ] as const
    ).flatMap((status) =>
      (["blocked", "closed"] as const).map(
        (reported): (typeof cases)[number] => [
          `a stale ${reported} report on a delivery that is ${status}`,
          delivery({ status, prUrl: "https://x/1" }),
          { status: reported },
          false,
          false,
        ],
      ),
    ),
    [
      "description outcome during publication",
      ready,
      { descriptionUpdateRequested: false },
      false,
      true,
    ],
  ];
  for (const [name, d, update, holds, accepted] of cases)
    assert.equal(
      publicationRefusal(d, update, holds) === undefined,
      accepted,
      name,
    );
  assert.ok(
    descriptionOnly({
      descriptionUpdateRequested: false,
      descriptionError: "x",
    }),
  );
  assert.ok(
    !descriptionOnly({ descriptionUpdateRequested: false, status: "draft" }),
  );
});

test("only a stop another attempt can fix retries by itself", () => {
  const blocked = (fields: Partial<Delivery> = {}) =>
    delivery({ status: "blocked", ...fields });
  const retries: [string, Delivery, StepOutcome][] = [
    [
      "failed repair",
      blocked({ findings: ["x"], repairs: 1 }),
      step({ kind: "repair", status: "failed" }),
    ],
    ["incomplete verdict", blocked(), step({})],
    ["failed step", blocked(), step({ status: "failed" })],
    ["failed main step", blocked({ mode: "merge_main" }), step({})],
  ];
  for (const [name, d, outcome] of retries)
    assert.equal(
      automaticRetry(d, outcome, "main")?.delivery.autoRetry,
      "running",
      name,
    );
  const waits: [string, Delivery, StepOutcome][] = [
    ["paused step", blocked(), step({ status: "paused" })],
    ["question", blocked(), step({ status: "failed", question: true })],
    ["conflicts", blocked({ conflictPaths: ["a.ts"] }), step({})],
    ["repairs stopped", blocked({ findings: ["x"], repairs: 1 }), step({})],
    ["published PR", blocked({ prNumber: 1 }), step({ status: "failed" })],
    ["already used", blocked({ autoRetry: "running" }), step({})],
    ["owner retried", blocked({ autoRetry: "spent" }), step({})],
    ["not stopped", delivery({ status: "reviewing" }), step({})],
  ];
  for (const [name, d, outcome] of waits)
    assert.equal(automaticRetry(d, outcome, "main"), undefined, name);
});

test("an automatic retry redoes the failed step and keeps the repairs left", () => {
  const open = automaticRetry(
    delivery({ status: "blocked", findings: ["x"], repairs: 1, maxRepairs: 3 }),
    step({ kind: "repair", status: "failed" }),
    "main",
  )!;
  assert.equal(open.kind, "repair");
  assert.equal(open.delivery.repairs, 1);
  assert.equal(open.delivery.maxRepairs, 3);
  assert.equal(open.delivery.status, "repairing");
  assert.match(open.content, /one automatic retry/);

  const none = automaticRetry(
    delivery({ status: "blocked" }),
    step({ status: "failed" }),
    "main",
  )!;
  assert.equal(none.kind, "review");
  assert.equal(none.delivery.repairs, 0);

  const merge = automaticRetry(
    delivery({ mode: "merge_main", status: "blocked", findings: ["x"] }),
    step({ kind: "repair", status: "failed" }),
    "trunk",
  )!;
  assert.equal(merge.kind, "integration");
  assert.match(merge.content, /merge to trunk/);
});

test("automatic repairs stop on a spent budget, a blocker not fixed, or no fewer blockers", () => {
  const item = (id: string) => ({
    id,
    severity: "P1" as const,
    introduced: true,
    text: `${id}: bug`,
  });
  const fixed = (ids: string[]) =>
    ids.map((id): PriorFinding => ({ id, status: "fixed" }));
  // A failing review as the domain records it: settled against the rounds.
  const review = (d: Delivery, ids: string[], prior: PriorFinding[] = []) =>
    afterStep(
      d,
      step({
        revision: a,
        review: settleVerdict(
          { passed: false, findings: [], items: ids.map(item), prior },
          d.rounds,
        ) as ReviewVerdict,
      }),
      "T",
    );
  const repaired = (d: Delivery) =>
    afterStep(d, step({ kind: "repair" }), "T").delivery;
  const fresh = delivery({ maxRepairs: repairBudget });

  // A spent budget stops (main-api.test.ts runs a whole converging cycle).
  const d = review({ ...fresh, repairs: 3 }, ["F1"]).delivery;
  assert.equal(d.status, "blocked");
  assert.equal(
    d.error,
    "Blocking findings remain after 3 automatic repairs. Review and retry when ready.",
  );
  assert.deepEqual(d.findings, ["F1 (P1): F1: bug"]);
  assert.equal(automaticRetry(d, step({ revision: a }), "main"), undefined);
  // A request keeps the budget it was stored with, through a failed step's
  // automatic retry too; the owner's Retry starts one under today's.
  const one = delivery({ maxRepairs: 1 });
  assert.equal(repairStop(one), undefined);
  assert.equal(repairStop({ ...one, repairs: 1 }), "budget");
  const failed = afterStep(one, step({ status: "failed" }), "s").delivery;
  const auto = automaticRetry(failed, step({ status: "failed" }), "main")!;
  assert.equal(auto.delivery.maxRepairs, 1);
  assert.equal(retryDelivery(failed, "main").delivery.maxRepairs, repairBudget);
  // A first review's stray account names no blocker of a round before.
  const stray = review(fresh, ["F1"], [{ id: "F9", status: "not-fixed" }]);
  assert.equal(stray.next?.kind, "repair");
  // The owner's retry is a new request: a fresh budget, the same rounds.
  const retried = retryDelivery(d, "main").delivery;
  assert.equal(retried.repairs, 0);
  assert.equal(retried.maxRepairs, repairBudget);
  assert.deepEqual(retried.rounds, d.rounds);

  // A blocker reported not fixed stops, even with fewer blockers.
  const notFixed = review(
    repaired(review(fresh, ["F1", "F2"]).delivery),
    ["F2"],
    [
      { id: "F1", status: "fixed" },
      { id: "F2", status: "not-fixed" },
    ],
  );
  assert.equal(notFixed.next, undefined);
  assert.match(
    notFixed.delivery.error!,
    /reported F2 not fixed by the last repair\./,
  );
  // As many blockers as the round before stops too.
  const same = review(
    repaired(review(fresh, ["F1"]).delivery),
    ["F2"],
    fixed(["F1"]),
  );
  assert.equal(same.next, undefined);
  assert.match(
    same.delivery.error!,
    /found 1 blocking issue, no fewer than the round before\./,
  );
  // After a passing round (then main moved or PR feedback came), the cycle starts afresh.
  const passed = delivery({
    maxRepairs: repairBudget,
    rounds: withRound(
      [],
      { reviewExecutionId: "r", revision: a },
      { passed: true, findings: [], items: [] },
    ),
  });
  assert.equal(review(passed, ["F1"]).next?.kind, "repair");
});

test("repairs share the full review for context and keep only blockers in scope", () => {
  const review = {
    ...failingWith("bug", "related bug"),
    notes: ["Optional idea"],
  };
  const failed = step({ review, revision: a, artifactVersion: "v2" });
  const draft = afterStep(delivery(), failed, "Title");
  const repair = draft.next!;
  assert.deepEqual(afterReviewFixStep(failed), repair);
  assert.match(repair.content, /redesigning your change/);
  assert.match(repair.content, /sub-sessions for important unrelated issues/);
  assert.match(repair.content, /regression tests/);
  assert.match(repair.content, /each blocker id/);
  assert.match(repair.content, /artifact \{action:"read",id:"v2"\}/);
  assert.doesNotMatch(repair.content, /Optional idea|smallest change/);
  assert.ok(repair.content.endsWith("\n" + review.findings.join("\n")));

  // Retrying a failed repair retains the reference even without a new review.
  const stopped = afterStep(
    draft.delivery,
    step({ kind: "repair", status: "failed" }),
    "Title",
  ).delivery;
  assert.ok(retryDelivery(stopped, "main").content.endsWith(repair.content));
});

test("without pre-merge tests a ready delivery publishes as before; with them it first needs their pass on its code", () => {
  const tests = { command: "slow", definition: "one" };
  const passing = step({
    review: { passed: true, findings: [], items: [] },
    revision: a,
  });
  assert.equal(
    afterStep(delivery(), passing, "Title").delivery.status,
    "ready",
  );
  const queued = afterStep(delivery(), passing, "Title", tests);
  assert.equal(queued.delivery.status, "testing");
  assert.equal(queued.delivery.reviewedRevision, a);
  assert.equal(queued.next?.kind, "test");
  const testing = queued.delivery;
  const run = (fields: Partial<StepOutcome>, d = testing) =>
    afterStep(d, step({ kind: "test", revision: a, ...fields }), "T", tests);
  const ready = run({ tests: { status: "passed" } });
  assert.equal(ready.delivery.status, "ready");
  assert.equal(ready.next, undefined);
  assert.deepEqual(ready.delivery.tested, { revision: a, definition: "one" });
  // A pass counts only for its own revision and definition.
  assert.equal(testFirst(ready.delivery, tests), undefined);
  assert.equal(
    testFirst(ready.delivery, { ...tests, definition: "two" })?.next?.kind,
    "test",
  );
  assert.equal(
    testFirst({ ...ready.delivery, reviewedRevision: m }, tests)?.next?.kind,
    "test",
  );
  // A pass for other code, or without a standing review, publishes nothing.
  for (const other of [
    run({ tests: { status: "passed" }, revision: m }),
    run({ status: "failed", tests: { status: "superseded" } }),
    run(
      { tests: { status: "passed" } },
      { ...testing, reviewedRevision: undefined },
    ),
  ]) {
    assert.equal(other.delivery.status, "blocked");
    assert.equal(other.delivery.reviewedRevision, undefined);
    assert.equal(other.next, undefined);
  }
});

test("failed pre-merge tests repair within the budget; a run without a result blames no code", () => {
  const tests = { command: "slow", definition: "one" };
  const testing = delivery({
    status: "testing",
    reviewedRevision: a,
    revision: a,
  });
  const failure = "Pre-merge checks failed: slow\nExit code: 1\nboom";
  const outcome = step({
    kind: "test",
    revision: a,
    tests: { status: "failed", failure },
  });
  const failed = afterStep(testing, outcome, "Title", tests);
  assert.equal(failed.delivery.status, "repairing");
  assert.equal(failed.delivery.repairs, 1);
  assert.equal(failed.delivery.reviewedRevision, undefined);
  assert.equal(failed.next?.kind, "repair");
  assert.match(failed.next!.content, /slow\nExit code: 1\nboom/);
  // The repaired code is reviewed again, and then tested again.
  const repaired = afterStep(
    failed.delivery,
    step({ kind: "repair", revision: m }),
    "Title",
    tests,
  );
  assert.equal(repaired.next?.kind, "review");
  assert.equal(repaired.delivery.testsFailed, undefined);
  // A project that merges without review tests the repaired code directly.
  const unreviewed = afterStep(
    { ...failed.delivery, mode: "merge_main", unreviewed: true },
    step({ kind: "repair", revision: m }),
    "Title",
    tests,
  );
  // As a main merge, once it has the landing slot; until then it waits.
  assert.equal(unreviewed.delivery.status, "ready");
  assert.equal(unreviewed.next, undefined);
  const landing = testFirst({ ...unreviewed.delivery, landing: true }, tests);
  assert.equal(landing?.next?.kind, "test");
  assert.equal(unreviewed.delivery.reviewedRevision, m);
  // A spent budget stops for the owner, whose retry repairs the tests first.
  const spent = { ...testing, repairs: repairBudget };
  const stopped = afterStep(spent, outcome, "Title", tests);
  assert.equal(stopped.delivery.status, "blocked");
  assert.match(stopped.delivery.error!, /^Pre-merge checks failed\./);
  assert.equal(automaticRetry(stopped.delivery, outcome, "main"), undefined);
  const retry = retryDelivery(stopped.delivery, "main");
  assert.equal(retry.kind, "repair");
  assert.match(retry.content, /pre-merge checks .* failed[\s\S]*boom/);
  assert.doesNotMatch(retry.content, /full review/);

  // An environment failure stops without a repair and, once, runs the tests
  // again on the same review; an interruption waits for Resume.
  const broken = step({ kind: "test", status: "failed", error: "Docker down" });
  const d = afterStep(testing, broken, "Title", tests).delivery;
  assert.equal(d.status, "blocked");
  assert.equal(d.error, "Docker down");
  assert.deepEqual([d.repairs, d.findings], [0, []]);
  const again = automaticRetry(d, broken, "main")!;
  assert.equal(again.kind, "test");
  assert.equal(again.delivery.status, "testing");
  assert.equal(again.delivery.reviewedRevision, a);
  // A merge that retries by itself keeps its turn to land; an owner's retry,
  // a repair and a question give it up.
  const landingMerge = delivery({
    mode: "merge_main",
    status: "integrating",
    landing: true,
  });
  const crash = step({ kind: "integration", status: "failed" });
  const crashed = afterStep(landingMerge, crash, "Title", tests).delivery;
  assert.equal(automaticRetry(crashed, crash, "main")?.delivery.landing, true);
  assert.equal(retryDelivery(crashed, "main").delivery.landing, undefined);
  for (const fields of [
    { kind: "integration", question: true },
    { kind: "review", review: failingWith("bug"), revision: a },
  ] as const)
    assert.equal(
      afterStep(landingMerge, step(fields as Partial<StepOutcome>), "T", tests)
        .delivery.landing,
      undefined,
    );
  const twice = afterStep(again.delivery, broken, "Title", tests).delivery;
  assert.equal(automaticRetry(twice, broken, "main"), undefined);
  assert.equal(
    automaticRetry(d, { ...broken, status: "paused" }, "main"),
    undefined,
  );
});
