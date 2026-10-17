// The delivery state machine, step by step, without a database.
import test from "node:test";
import assert from "node:assert/strict";
import {
  afterReviewFixStep,
  afterStep,
  descriptionOnly,
  publicationRefusal,
  type StepOutcome,
} from "../server/delivery-machine.ts";
import type { Delivery } from "../shared/types.ts";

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
  maxRepairs: 1,
  ...fields,
});
const step = (fields: Partial<StepOutcome>): StepOutcome => ({
  executionId: "e",
  kind: "review",
  status: "succeeded",
  ...fields,
});

test("every step outcome moves a delivery to exactly one next state", () => {
  const passing = { passed: true, findings: [], summary: "Adds X" };
  const failing = { passed: false, findings: ["file:1: bug"] };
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
      step({ review: { passed: true, findings: ["x"] }, revision: a }),
      "blocked",
    ],
    [
      "failing verdict without findings",
      delivery(),
      step({ review: { passed: false, findings: [] }, revision: a }),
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
      "findings after the repair",
      delivery({ repairs: 1 }),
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
        verdict: { passed: true, findings: [] },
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

test("a review-and-fix cycle repairs once and verifies once", () => {
  const findings = { passed: false, findings: ["file:1: bug"] };
  assert.equal(
    afterReviewFixStep(step({ review: findings, revision: a }))?.kind,
    "repair",
  );
  assert.equal(afterReviewFixStep(step({ kind: "repair" }))?.kind, "review");
  assert.equal(
    afterReviewFixStep(
      step({ review: { passed: true, findings: [] }, revision: a }),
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
