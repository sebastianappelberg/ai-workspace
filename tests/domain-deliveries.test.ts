import test from "node:test";
import assert from "node:assert/strict";
import { inferIntent } from "../server/domain.ts";
import type { PriorFinding } from "../shared/types.ts";
import { rated } from "./fixtures.ts";
import { finish, setup, spendAutomaticRetry } from "./domain-fixture.ts";

test("review alone produces findings and never requests publication", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  domain.message(session.id, "local-owner", {
    content: "Review this",
    attachments: [],
    requestId: "review",
  });
  const review = domain.claim()!;
  assert.equal(review.execution.editable, false);
  finish(domain, review, { review: { passed: true, findings: [], items: [] } });
  assert.equal(store.list("deliveries").length, 0);
  assert.equal(
    store.list("artifacts", { sessionId: session.id }).at(-1)?.kind,
    "review",
  );
});

test("requested delivery requires independent structured verdict on exact revision", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.execution.deliveryId, d.id);
  assert.equal(review.execution.editable, false);
  finish(domain, review, {
    review: {
      passed: true,
      findings: [],
      items: [],
      notes: ["Tests passed; optional venue decision remains."],
    },
    revision: "b".repeat(40),
  });
  const ready = store.require("deliveries", d.id);
  assert.equal(ready.status, "ready");
  assert.equal(ready.reviewedRevision, "b".repeat(40));
  assert.deepEqual(ready.notes, [
    "Tests passed; optional venue decision remains.",
  ]);
  assert.equal(ready.repairs, 0);
  domain.invalidate(store.require("sessions", session.id));
  assert.equal(store.require("deliveries", d.id).reviewedRevision, undefined);
});

test("missing or inconsistent verdict stops delivery without spending a repair", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  spendAutomaticRetry(store, d.id);
  finish(domain, domain.claim()!);
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(store.require("deliveries", d.id).repairs, 0);
  assert.match(
    store.require("deliveries", d.id).error!,
    /incomplete or inconsistent/,
  );
  domain.retryDeliveryReview(session.id, "local-owner", "retry-invalid");
  finish(domain, domain.claim()!, {
    review: { passed: true, findings: [] },
  });
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(store.require("deliveries", d.id).repairs, 0);
  assert.equal(domain.claim(), null);
});

test("delivery allows one repair and verification, with an explicit repeatable cycle", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  spendAutomaticRetry(store, d.id);
  const review = domain.claim()!;
  finish(domain, review, rated({ L1: "file:1: broken filter" }));
  const repair = domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  assert.equal(repair.execution.editable, true);
  assert.equal(repair.execution.parentExecutionId, review.execution.id);
  finish(domain, repair, { revision: "b".repeat(40) });
  const verification = domain.claim()!;
  assert.equal(verification.execution.kind, "review");
  assert.equal(verification.execution.editable, false);
  assert.equal(verification.execution.parentExecutionId, repair.execution.id);
  finish(domain, verification, {
    revision: "b".repeat(40),
    // A re-review rates its items and accounts for the last round's blocker.
    review: {
      passed: false,
      findings: [],
      items: [
        {
          id: "F2",
          severity: "P1",
          introduced: true,
          text: "file:2: remaining defect",
        },
      ],
      prior: [{ id: "L1", status: "fixed" }],
    },
  });
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(store.require("deliveries", d.id).repairs, 1);
  assert.equal(store.require("deliveries", d.id).reviewedRevision, undefined);
  assert.equal(domain.claim(), null);
  const repeated = domain.retryDeliveryReview(
    session.id,
    "local-owner",
    "another-cycle",
  );
  assert.equal(repeated.repairs, 0);
  assert.deepEqual(
    domain.retryDeliveryReview(session.id, "local-owner", "another-cycle"),
    JSON.parse(JSON.stringify(repeated)),
  );
  assert.throws(() =>
    domain.retryDeliveryReview(session.id, "intruder", "another-cycle"),
  );
  assert.throws(
    () =>
      domain.retryDeliveryReview(session.id, "local-owner", "duplicate-cycle"),
    /finish queued/,
  );
  // The retry repairs the open finding first instead of reviewing it again.
  const retried = domain.claim()!;
  assert.equal(retried.execution.kind, "repair");
  assert.equal(retried.execution.editable, true);
  assert.match(
    store.require("messages", retried.execution.messageId).content,
    /Check that each still applies[\s\S]*file:2: remaining defect/,
  );
  finish(domain, retried, { revision: "c".repeat(40) });
  assert.deepEqual(store.require("deliveries", d.id).findings, []);
  assert.equal(store.require("deliveries", d.id).repairs, 0);
  finish(domain, domain.claim()!, {
    revision: "c".repeat(40),
    review: {
      passed: true,
      findings: [],
      items: [],
      prior: [{ id: "F2", status: "fixed" }],
    },
  });
  assert.equal(
    store.require("deliveries", d.id).reviewedRevision,
    "c".repeat(40),
  );
  assert.equal(store.require("deliveries", d.id).status, "ready");
});

test("on-demand review and fix is repeatable, bounded, and never requests publication", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const message = domain.requestReviewFix(
    session.id,
    "local-owner",
    "cycle-one",
  );
  assert.deepEqual(
    domain.requestReviewFix(session.id, "local-owner", "cycle-one"),
    JSON.parse(JSON.stringify(message)),
  );
  assert.throws(() =>
    domain.requestReviewFix(session.id, "intruder", "cycle-one"),
  );
  assert.throws(
    () => domain.requestReviewFix(session.id, "local-owner", "cycle-two"),
    /finish queued/,
  );
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.execution.editable, false);
  finish(domain, review, {
    review: {
      ...rated({ L1: "file:1: bug" }).review,
      notes: ["Optional idea; leave unchanged"],
    },
  });
  const repair = domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  assert.equal(repair.execution.editable, true);
  assert.equal(repair.execution.parentExecutionId, review.execution.id);
  const instructions = repair.messages.at(-1)!.content;
  assert.doesNotMatch(instructions, /Optional idea/);
  const reviewArtifact = store
    .latestArtifacts(session.id)
    .find((a) => a.kind === "review")!;
  assert.ok(instructions.includes(reviewArtifact.id));
  assert.deepEqual(JSON.parse(reviewArtifact.content).notes, [
    "Optional idea; leave unchanged",
  ]);
  finish(domain, repair, { revision: "b".repeat(40) });
  const verification = domain.claim()!;
  assert.equal(verification.execution.kind, "review");
  assert.equal(verification.execution.parentExecutionId, repair.execution.id);
  finish(domain, verification, rated({ L1: "file:1: still a bug" }));
  assert.equal(domain.claim(), null);
  assert.equal(store.list("deliveries").length, 0);
  domain.requestReviewFix(session.id, "local-owner", "cycle-two");
  finish(domain, domain.claim()!, {
    review: {
      passed: true,
      findings: [],
      items: [],
      notes: ["Nothing blocking"],
    },
  });
  assert.equal(domain.claim(), null);
  assert.equal(store.list("deliveries").length, 0);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.throws(
    () => domain.requestReviewFix(session.id, "local-owner", "locked"),
    /read-only lock/,
  );
});

test("chat can request a review-and-fix cycle without changing exploratory review permissions", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  assert.equal(
    inferIntent("Review this and fix blocking findings"),
    "review_fix",
  );
  domain.message(session.id, "local-owner", {
    content: "Review and fix the current changes",
    mode: "build",
    requestId: "chat-cycle",
    attachments: [],
  });
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.execution.reviewAndFix, true);
  finish(domain, review);
  assert.equal(domain.claim(), null);
  assert.equal(store.list("deliveries").length, 0);
  assert.throws(
    () =>
      domain.message(session.id, "local-owner", {
        content: "Review and fix",
        mode: "plan",
        requestId: "plan-cycle",
        attachments: [],
      }),
    /Switch to Build/,
  );
});

test("locking a session fences queued edits and delivery feedback repairs remain bounded", (t) => {
  const { store, domain, session } = setup(t);
  finish(domain, domain.claim()!);
  domain.message(session.id, "local-owner", {
    content: "Fix the bug",
    attachments: [],
    requestId: "edit",
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.equal(domain.claim(), null);
  assert.equal(store.require("sessions", session.id).status, "paused");
});

test("Plan cannot publish, while an explicit Build PR request retains independent review requirements", (t) => {
  const { store, domain, session } = setup(t);
  try {
    finish(domain, domain.claim()!);
    domain.message(session.id, "local-owner", {
      content: "Open a PR",
      mode: "plan",
      attachments: [],
      requestId: "plan-pr",
    });
    const plan = domain.claim()!;
    assert.equal(plan.execution.editable, false);
    assert.equal(store.list("deliveries", { sessionId: session.id }).length, 0);
    finish(domain, plan);
    domain.message(session.id, "local-owner", {
      content: "Open a PR",
      mode: "build",
      attachments: [],
      requestId: "build-pr",
    });
    const review = domain.claim()!;
    assert.equal(review.execution.kind, "review");
    assert.equal(review.execution.editable, false);
    assert.equal(store.list("deliveries", { sessionId: session.id }).length, 1);
  } finally {
    store.close();
  }
});

test("edits after a merged delivery leave it merged and allow a new delivery", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const merged = domain.requestDelivery(session.id, "local-owner");
  finish(domain, domain.claim()!, {
    review: { passed: true, findings: [], items: [] },
  });
  store.put("deliveries", {
    ...store.require("deliveries", merged.id),
    status: "merged",
    prNumber: 1,
  });
  domain.message(session.id, "local-owner", {
    content: "Fix the follow-up bug",
    attachments: [],
    requestId: "after-merge",
  });
  const edit = domain.claim()!;
  assert.ok(edit.execution.editable);
  assert.equal(store.require("deliveries", merged.id).status, "merged");
  finish(domain, edit, { revision: "b".repeat(40) });
  const next = domain.requestDelivery(session.id, "local-owner");
  assert.notEqual(next.id, merged.id);
  assert.equal(next.prNumber, undefined);
});

test("resume never replays a failure superseded by later work or a finished delivery", (t) => {
  const { domain, store, session } = setup(t);
  const failed = domain.claim()!;
  finish(domain, failed, { status: "failed", error: "boom" });
  domain.message(session.id, "local-owner", {
    content: "Try a different approach",
    attachments: [],
    requestId: "later",
  });
  finish(domain, domain.claim()!);
  domain.interrupt(session.id, "local-owner");
  assert.equal(domain.resume(session.id, "local-owner").status, "idle");
  assert.equal(
    store.require("executions", failed.execution.id).status,
    "failed",
  );
  assert.equal(domain.claim(), null);

  const d = domain.requestDelivery(session.id, "local-owner");
  spendAutomaticRetry(store, d.id);
  const review = domain.claim()!;
  finish(domain, review, { status: "failed", error: "Reviewer crashed" });
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    status: "closed",
  });
  domain.resume(session.id, "local-owner");
  assert.equal(
    store.require("executions", review.execution.id).status,
    "failed",
  );
  assert.equal(store.require("deliveries", d.id).status, "closed");
  assert.equal(domain.claim(), null);

  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    status: "blocked",
  });
  assert.equal(domain.resume(session.id, "local-owner").status, "queued");
  assert.equal(store.require("deliveries", d.id).status, "reviewing");
  assert.equal(domain.claim()!.execution.id, review.execution.id);
});

test("a draft PR repairs while its reviews converge, then stops for the owner", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  const item = (id: string) => ({
    id,
    severity: "P1" as const,
    introduced: true,
    text: `file:${id}: bug`,
  });
  // Each re-review accounts for the blockers the round before it left.
  const failing = (
    ids: string[],
    prior: [string, PriorFinding["status"]][] = [],
  ) => ({
    review: {
      passed: false,
      findings: [],
      items: ids.map(item),
      prior: prior.map(([id, status]) => ({ id, status })),
    },
  });
  finish(domain, domain.claim()!, failing(["F1", "F2"]));
  finish(domain, domain.claim()!);
  finish(
    domain,
    domain.claim()!,
    failing(
      ["F3"],
      [
        ["F1", "fixed"],
        ["F2", "fixed"],
      ],
    ),
  );
  const repair = domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  const asked = store.require("messages", repair.execution.messageId);
  assert.equal(asked.role, "system");
  assert.ok(asked.content.includes("file:F3: bug"));
  assert.equal(store.require("deliveries", d.id).repairs, 2);
  finish(domain, repair);
  finish(domain, domain.claim()!, failing(["F3"], [["F3", "not-fixed"]]));
  const stopped = store.require("deliveries", d.id);
  assert.equal(stopped.status, "blocked");
  assert.match(stopped.error!, /reported F3 not fixed by the last repair/);
  assert.equal(stopped.autoRetry, undefined);
  assert.equal(domain.claim(), null, "a stopped cycle waits for the owner");
});

test("a delivery keeps the smaller repair budget it was stored with until the owner's Retry", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  const failing = (id: string, fixed: string[] = []) => ({
    review: {
      passed: false,
      findings: [],
      items: [{ id, severity: "P1" as const, introduced: true, text: id }],
      prior: fixed.map((x) => ({ id: x, status: "fixed" as const })),
    },
  });
  finish(domain, domain.claim()!, failing("F1"));
  // The upgrade finds its repair queued, stored as the old rules left it.
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    maxRepairs: 1,
  });
  const repair = domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  finish(domain, repair);
  finish(domain, domain.claim()!, failing("F2", ["F1"]));
  const stopped = store.require("deliveries", d.id);
  assert.equal(stopped.status, "blocked");
  assert.match(
    stopped.error!,
    /Blocking findings remain after 1 automatic repair\./,
  );
  assert.equal(domain.claim(), null);
  domain.retryDeliveryReview(session.id, "local-owner", "retry");
  const retried = store.require("deliveries", d.id);
  assert.equal(retried.maxRepairs, 3);
  assert.equal(retried.repairs, 0);
  assert.equal(domain.claim()!.execution.kind, "repair");
});

test("a stored old-budget delivery keeps its budget through a failed step's automatic retry", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  store.put("deliveries", {
    ...store.require("deliveries", d.id),
    maxRepairs: 1,
  });
  finish(domain, domain.claim()!, { status: "failed", output: "Lost" });
  const retrying = store.require("deliveries", d.id);
  assert.equal(retrying.autoRetry, "running");
  assert.equal(retrying.maxRepairs, 1);
  finish(domain, domain.claim()!, {
    review: {
      passed: false,
      findings: [],
      items: [
        { id: "F1", severity: "P1" as const, introduced: true, text: "F1" },
      ],
    },
  });
  // The one repair it was given still runs, and spends its budget.
  assert.equal(store.require("deliveries", d.id).repairs, 1);
  assert.equal(domain.claim()!.execution.kind, "repair");
});

test("a failed delivery step retries by itself and leaves the session queued", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  finish(domain, domain.claim()!, { status: "failed", error: "Crashed" });
  const again = store.require("deliveries", d.id);
  assert.equal(again.status, "reviewing");
  assert.equal(again.error, undefined);
  assert.equal(store.require("sessions", session.id).status, "queued");
  // No findings were open, so the repairs are still there for the next review.
  assert.equal(again.repairs, 0);
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  finish(domain, review, rated({ L1: "file:1: bug" }));
  assert.equal(domain.claim()!.execution.kind, "repair");
});

test("a delivery does not retry by itself past the owner's stop, lock or queued work", (t) => {
  const stopped: [string, (f: ReturnType<typeof setup>) => void][] = [
    [
      "read-only lock",
      ({ store, session }) =>
        store.put("sessions", {
          ...store.require("sessions", session.id),
          readOnly: true,
        }),
    ],
    [
      "owner's queued message",
      ({ domain, session }) =>
        domain.message(session.id, "local-owner", {
          content: "Actually, wait",
          attachments: [],
          requestId: "queued",
        }),
    ],
    [
      "owner's stop",
      ({ store, session }) => {
        const { activeExecutionId } = store.require("sessions", session.id);
        store.put("executions", {
          ...store.require("executions", activeExecutionId!),
          interruptRequested: true,
        });
      },
    ],
  ];
  for (const [name, arrange] of stopped) {
    const f = setup(t);
    finish(f.domain, f.domain.claim()!);
    const d = f.domain.requestDelivery(f.session.id, "local-owner");
    const review = f.domain.claim()!;
    arrange(f);
    finish(f.domain, review, { status: "failed", error: "Crashed" });
    const after = f.store.require("deliveries", d.id);
    assert.equal(after.status, "blocked", name);
    assert.equal(after.autoRetry, undefined, name);
  }
});

test("the owner's retry after the automatic one gets a full round but no second automatic retry", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  finish(domain, domain.claim()!, { status: "failed", error: "Crashed" });
  finish(domain, domain.claim()!, { status: "failed", error: "Crashed again" });
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(domain.claim(), null);
  domain.retryDeliveryReview(session.id, "local-owner", "owner");
  assert.equal(store.require("deliveries", d.id).autoRetry, "spent");
  finish(domain, domain.claim()!, { status: "failed", error: "Third crash" });
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(domain.claim(), null);
});

test("a delivery's reviews are rounds, and its re-review must account for their blockers", async (t) => {
  const { promptFor } = await import("../server/turn-context.ts");
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  spendAutomaticRetry(store, d.id);
  const item = (id: string, severity: "P0" | "P1", introduced = true) => ({
    id,
    severity,
    introduced,
    text: `server/x.ts:1 ${id} token=ghp_abcdefghijklmnopqrstuvwxyz0123456789`,
  });
  const first = domain.claim()!;
  assert.doesNotMatch(promptFor(first), /This is a re-review/);
  finish(domain, first, {
    review: {
      passed: false,
      findings: [],
      items: [item("F1", "P1"), item("F2", "P0", false)],
    },
  });
  const blocked = store.require("deliveries", d.id);
  assert.equal(blocked.status, "repairing");
  const [round] = blocked.rounds!;
  assert.equal(round.reviewExecutionId, first.execution.id);
  // The round holds no review text, and names the artifact that does.
  assert.doesNotMatch(JSON.stringify(round), /server\/x\.ts|ghp_/);
  const artifact = store.require("artifacts", round.artifactVersion!);
  assert.equal(artifact.kind, "review");
  assert.doesNotMatch(artifact.content, /ghp_abcdef/);
  // Only the introduced P1 is repaired; the pre-existing P0 is a follow-up.
  assert.deepEqual(
    blocked.findings.map((f) => f.split(" ")[0]),
    ["F1"],
  );
  assert.ok(
    blocked.notes?.some((n) =>
      n.startsWith("Follow-up: F2 (P0, pre-existing)"),
    ),
  );
  finish(domain, domain.claim()!, { revision: "b".repeat(40) });
  // The re-review sees the rounds; one without an account stops, unrepaired.
  const rereview = domain.claim()!;
  assert.match(promptFor(rereview), /This is a re-review/);
  finish(domain, rereview, {
    revision: "b".repeat(40),
    review: { passed: true, findings: [], items: [] },
  });
  const incomplete = store.require("deliveries", d.id);
  assert.equal(incomplete.status, "blocked");
  assert.match(incomplete.error!, /F1 needs exactly one account/);
  assert.equal(incomplete.rounds!.length, 1);
  assert.equal(domain.claim(), null);
  // Retried, a review that accounts for F1 makes the delivery ready.
  domain.retryDeliveryReview(session.id, "local-owner", "again");
  const retried = domain.claim()!;
  assert.equal(retried.execution.kind, "review");
  finish(domain, retried, {
    revision: "b".repeat(40),
    review: {
      passed: true,
      findings: [],
      items: [],
      prior: [{ id: "F1", status: "fixed" }],
    },
  });
  const ready = store.require("deliveries", d.id);
  assert.equal(ready.status, "ready");
  // The first round's follow-up reaches the owner though later ones omit it.
  assert.ok(
    ready.notes?.some((n) => n.startsWith("Follow-up: F2 (P0, pre-existing)")),
  );
  assert.deepEqual(ready.rounds!.at(-1)!.prior, [
    { id: "F1", status: "fixed" },
  ]);
});

test("every review meets the full bar, and stored verdicts stay valid, identifier-keyed JSON", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  // The application derives the result: the P1 blocks, whatever was claimed.
  domain.requestReviewFix(session.id, "local-owner", "cycle");
  finish(domain, domain.claim()!, {
    review: {
      passed: true,
      findings: [],
      items: [
        {
          id: "F1",
          severity: "P1",
          introduced: true,
          text: "x.ts:1 bug",
        },
      ],
      prior: [
        { id: "F9", status: "withdrawn", why: "it was only password=hunter2" },
      ],
    },
  });
  const repair = domain.claim()!;
  assert.equal(repair.execution.kind, "repair");
  assert.match(
    store.require("messages", repair.execution.messageId).content,
    /F1 \(P1\): x\.ts:1 bug/,
  );
  const artifact = store
    .recent("artifacts", session.id, 100)
    .find((a) => a.kind === "review")!;
  const stored = JSON.parse(artifact.content);
  assert.equal(stored.prior[0].why, "it was only password=[redacted]");
});
