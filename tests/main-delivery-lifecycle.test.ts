import test from "node:test";
import assert from "node:assert/strict";
import { inferIntent } from "../server/domain.ts";
import { contextFor, promptFor } from "../server/turn-context.ts";
import { entity } from "../server/store.ts";
import type { Job } from "../shared/types.ts";
import { rated } from "./fixtures.ts";
import { domainFixture, mergeUntilRepair } from "./main-delivery-fixture.ts";

test("merge requests are explicit, scoped, idempotent and respect writer and read-only boundaries", () => {
  const f = domainFixture();
  try {
    assert.equal(
      inferIntent("Merge these changes into main and push to GitHub"),
      "merge",
    );
    assert.equal(inferIntent("How should we merge into main?"), "discuss");
    assert.equal(inferIntent("Merge this into master"), "merge");
    assert.equal(inferIntent("please merge to the default branch"), "merge");
    assert.equal(inferIntent("How should we merge into master?"), "discuss");
    assert.throws(
      () => f.domain.requestMerge(f.session.id, "other-owner", "merge"),
      /not found/i,
    );
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      readOnly: true,
    });
    assert.throws(
      () => f.domain.requestMerge(f.session.id, "owner", "merge"),
      /read-only/,
    );
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      readOnly: false,
      writer: "owner",
    });
    assert.throws(
      () => f.domain.requestMerge(f.session.id, "owner", "merge"),
      /Release control/,
    );
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      writer: null,
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    assert.equal(
      f.domain.requestMerge(f.session.id, "owner", "merge").id,
      d.id,
    );
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    assert.equal(integration.execution.editable, true);
    assert.equal(integration.delivery?.mode, "merge_main");
    assert.equal(integration.session.writer, "agent");
    f.finish(integration, { mainRevision: "c".repeat(40), conflictPaths: [] });
    const review = f.domain.claim()!;
    assert.equal(review.execution.kind, "review");
    assert.equal(review.execution.editable, false);
    f.finish(review, rated({ L1: "Fix a regression" }));
    const repair = f.domain.claim()!;
    assert.equal(repair.execution.kind, "repair");
    f.finish(repair, { revision: "b".repeat(40) });
    const verify = f.domain.claim()!;
    f.finish(verify, {
      revision: "b".repeat(40),
      // The re-review accounts for the blocker the first review left.
      review: {
        passed: true,
        findings: [],
        items: [],
        prior: [{ id: "L1", status: "fixed" }],
      },
    });
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    assert.equal(
      f.store.require("deliveries", d.id).reviewedRevision,
      "b".repeat(40),
    );
    assert.equal(f.store.require("deliveries", d.id).prNumber, undefined);
  } finally {
    f.store.close();
  }
});

test("owner questions suspend publication and a Build reply resumes the same requested merge", () => {
  const f = domainFixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    const integration = f.domain.claim()!;
    f.finish(integration, {
      question: true,
      output: "Which behavior should the conflict preserve?",
      mainRevision: "c".repeat(40),
      conflictPaths: ["code.ts"],
    });
    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.require("deliveries", d.id).status, "awaiting_input");
    assert.equal(f.store.require("sessions", f.session.id).status, "question");
    f.domain.message(f.session.id, "owner", {
      content: "Explain the options",
      mode: "plan",
      requestId: "plan",
      attachments: [],
    });
    const explain = f.domain.claim()!;
    assert.equal(explain.execution.editable, false);
    assert.equal(explain.execution.deliveryId, undefined);
    f.finish(explain);
    assert.equal(f.store.require("deliveries", d.id).status, "awaiting_input");
    f.domain.message(f.session.id, "owner", {
      content: "Keep both behaviors",
      mode: "build",
      requestId: "answer",
      attachments: [],
    });
    const answer = f.domain.claim()!;
    assert.equal(answer.execution.deliveryId, d.id);
    assert.equal(answer.execution.kind, "integration");
    assert.equal(answer.execution.integrationReply, true);
    f.finish(answer, { mainRevision: "c".repeat(40), conflictPaths: [] });
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

/** The worker stops heartbeating a running step, and the next claim or worker status recovers it. */
function expireLease(f: ReturnType<typeof domainFixture>, job: Job) {
  f.store.put("executions", {
    ...f.store.require("executions", job.execution.id),
    leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
  });
  f.store.transaction(() => f.domain.recover());
}

test("a repair interrupted by a lease expiry blocks the merge recoverably, and Resume continues it after later turns", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    expireLease(f, repair);
    const repairState = f.store.require("executions", repair.execution.id);
    assert.equal(repairState.status, "paused");
    const blocked = f.store.require("deliveries", d.id);
    assert.equal(blocked.status, "blocked");
    assert.match(blocked.error!, /repair step was interrupted/);
    assert.match(blocked.error!, /Worker lease expired/);
    assert.match(blocked.error!, /Resume/);
    assert.equal(f.store.require("sessions", f.session.id).status, "paused");
    assert.throws(() => f.finish(repair), /lease is no longer valid/);

    // The owner's "continue" runs as an ordinary turn that knows the merge is still pending.
    f.domain.message(f.session.id, "owner", {
      content: "continue",
      mode: "build",
      requestId: "continue",
      attachments: [],
    });
    const turn = f.domain.claim()!;
    assert.equal(turn.execution.kind, "turn");
    assert.equal(turn.execution.deliveryId, undefined);
    assert.equal(turn.delivery, undefined);
    assert.equal(turn.pendingDelivery?.mode, "merge_main");
    assert.equal(turn.pendingDelivery?.status, "blocked");
    assert.match(turn.pendingDelivery?.error ?? "", /interrupted/);
    const context = contextFor(turn, {}, {}) as any;
    assert.equal(context.pendingDelivery.status, "blocked");
    assert.match(promptFor(turn), /Never say the work is merged/);
    assert.match(promptFor(turn), /resume, retry or cancel/);
    f.finish(turn, { revision: "d".repeat(40) });
    assert.equal(f.store.require("sessions", f.session.id).status, "idle");
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    assert.equal(f.domain.resumesDelivery(f.session.id), true);

    // Resume continues the interrupted repair even though a later turn succeeded.
    assert.equal(f.domain.resume(f.session.id, "owner").status, "queued");
    assert.equal(f.store.require("deliveries", d.id).status, "repairing");
    const resumed = f.domain.claim()!;
    assert.equal(resumed.execution.id, repair.execution.id);
    assert.equal(resumed.execution.kind, "repair");
    assert.equal(resumed.pendingDelivery, undefined);
    assert.equal(resumed.delivery?.id, d.id);
    f.finish(resumed, { revision: "e".repeat(40) });
    const verify = f.domain.claim()!;
    assert.equal(verify.execution.kind, "review");
    f.finish(verify, {
      revision: "e".repeat(40),
      // The re-review accounts for the blocker the first review left.
      review: {
        passed: true,
        findings: [],
        items: [],
        prior: [{ id: "L1", status: "fixed" }],
      },
    });
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    assert.equal(f.domain.resumesDelivery(f.session.id), false);
  } finally {
    f.store.close();
  }
});

test("a Build reply worded like a delivery or review continues the waiting merge", () => {
  for (const content of [
    "Merge both versions into the main handler",
    "Review both sides and keep the one from main",
    "Review the conflict and fix it the way main does",
    "Create a PR template section for both",
  ]) {
    const f = domainFixture();
    try {
      const d = f.domain.requestMerge(f.session.id, "owner", "merge");
      f.finish(f.domain.claim()!, {
        question: true,
        output: "Which behavior should the conflict preserve?",
        mainRevision: "c".repeat(40),
        conflictPaths: ["code.ts"],
      });
      assert.equal(
        f.store.require("deliveries", d.id).status,
        "awaiting_input",
      );
      f.domain.message(f.session.id, "owner", {
        content,
        mode: "build",
        requestId: "answer",
        attachments: [],
      });
      const answer = f.domain.claim()!;
      assert.equal(answer.execution.kind, "integration", content);
      assert.equal(answer.execution.deliveryId, d.id);
      assert.equal(answer.execution.integrationReply, true);
      assert.equal(f.store.list("deliveries").length, 1);
    } finally {
      f.store.close();
    }
  }
});

test("a delivery already stuck waiting on a stopped step is reconciled at the next claim", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    // State recorded before deliveries were reconciled: the repair paused,
    // later ordinary turns succeeded, and the delivery still says repairing.
    f.store.put("executions", {
      ...f.store.require("executions", repair.execution.id),
      status: "paused",
      error: "Worker lease expired; resume to reconcile saved results",
      leaseToken: undefined,
    });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
      writer: null,
      activeExecutionId: undefined,
    });
    f.domain.message(f.session.id, "owner", {
      content: "continue the merge to main",
      mode: "build",
      requestId: "later",
      attachments: [],
    });
    const turn = f.store
      .list("executions", { sessionId: f.session.id, status: "queued" })
      .at(-1)!;
    f.store.put("executions", { ...turn, status: "succeeded" });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
    });
    assert.equal(f.store.require("deliveries", d.id).status, "repairing");
    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    f.domain.resume(f.session.id, "owner");
    assert.equal(f.domain.claim()!.execution.id, repair.execution.id);
  } finally {
    f.store.close();
  }
});

test("resume reconciles a stuck delivery itself when no worker has claimed since", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    f.store.put("executions", {
      ...f.store.require("executions", repair.execution.id),
      status: "paused",
      leaseToken: undefined,
    });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
      writer: null,
      activeExecutionId: undefined,
    });
    assert.equal(f.domain.resume(f.session.id, "owner").status, "queued");
    assert.equal(f.store.require("deliveries", d.id).status, "repairing");
    assert.equal(f.domain.claim()!.execution.id, repair.execution.id);
  } finally {
    f.store.close();
  }
});

test("lease expiry during review or integration blocks the delivery recoverably too", () => {
  for (const kind of ["integration", "review"] as const) {
    const f = domainFixture();
    try {
      const d = f.domain.requestMerge(f.session.id, "owner", kind);
      if (kind === "review")
        f.finish(f.domain.claim()!, {
          mainRevision: "c".repeat(40),
          conflictPaths: [],
        });
      const step = f.domain.claim()!;
      assert.equal(step.execution.kind, kind);
      expireLease(f, step);
      assert.equal(f.store.require("deliveries", d.id).status, "blocked");
      assert.match(
        f.store.require("deliveries", d.id).error!,
        new RegExp(`${kind} step was interrupted`),
      );
      f.domain.resume(f.session.id, "owner");
      assert.equal(
        f.store.require("deliveries", d.id).status,
        kind === "review" ? "reviewing" : "integrating",
      );
      assert.equal(f.domain.claim()!.execution.id, step.execution.id);
    } finally {
      f.store.close();
    }
  }
});

test("a stopped delivery can be cancelled, never a running or published one, and a new merge can follow", () => {
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "early"),
      /Wait for the running delivery step/,
    );
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "intruder", "cancel"),
      /not found/i,
    );
    expireLease(f, repair);
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      prNumber: 7,
    });
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "with-pr"),
      /close it on GitHub/,
    );
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      prNumber: undefined,
    });
    const cancelled = f.domain.cancelDelivery(f.session.id, "owner", "cancel");
    assert.equal(cancelled.status, "closed");
    assert.deepEqual(
      f.domain.cancelDelivery(f.session.id, "owner", "cancel"),
      JSON.parse(JSON.stringify(cancelled)),
    );
    // Resume no longer replays a step of the cancelled delivery.
    assert.equal(f.domain.resumesDelivery(f.session.id), false);
    f.domain.resume(f.session.id, "owner");
    assert.equal(
      f.store.require("executions", repair.execution.id).status,
      "paused",
    );
    assert.equal(f.domain.claim(), null);
    const again = f.domain.requestMerge(f.session.id, "owner", "again");
    assert.notEqual(again.id, d.id);
    assert.equal(f.domain.claim()!.execution.kind, "integration");
  } finally {
    f.store.close();
  }
});

test("delivery steps are found beyond the first 500 executions, so long sessions neither block nor cancel queued work", () => {
  const f = domainFixture();
  try {
    const [first] = f.store.list("executions", { sessionId: f.session.id });
    for (let i = 0; i < 600; i++)
      f.store.put("executions", { ...first, ...entity() });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.store.transaction(() => f.domain.recover());
    assert.equal(f.store.require("deliveries", d.id).status, "integrating");
    // A delivery recorded as stopped while its step is still queued keeps that work fenced.
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      status: "blocked",
    });
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "queued"),
      /Wait for the running delivery step/,
    );
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      status: "integrating",
    });
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    assert.equal(integration.execution.deliveryId, d.id);
    assert.throws(
      () => f.domain.cancelDelivery(f.session.id, "owner", "running"),
      /Wait for the running delivery step/,
    );
    expireLease(f, integration);
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    assert.equal(
      f.domain.interruptedDelivery(f.session.id)?.id,
      integration.execution.id,
    );
    f.domain.resume(f.session.id, "owner");
    assert.equal(f.store.require("deliveries", d.id).status, "integrating");
    assert.equal(f.domain.claim()!.execution.id, integration.execution.id);
  } finally {
    f.store.close();
  }
});

test("resume restarts a retried delivery's current step, never the step its retry superseded, across 500 executions", () => {
  const f = domainFixture();
  try {
    const [first] = f.store.list("executions", { sessionId: f.session.id });
    // The interrupted repair becomes the session's 500th execution.
    for (let i = 0; i < 496; i++)
      f.store.put("executions", { ...first, ...entity() });
    const { d, repair } = mergeUntilRepair(f);
    assert.equal(
      f.store.list("executions", { sessionId: f.session.id, limit: 500 }).at(-1)
        ?.id,
      repair.execution.id,
    );
    expireLease(f, repair);
    f.domain.retryDeliveryReview(f.session.id, "owner", "retry");
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    expireLease(f, integration);
    assert.equal(f.store.require("deliveries", d.id).status, "blocked");
    assert.equal(
      f.domain.requeue(f.store.require("executions", repair.execution.id)),
      false,
    );
    assert.equal(
      f.domain.view(f.session.id, "owner").executions.at(-1)?.id,
      integration.execution.id,
    );
    f.domain.resume(f.session.id, "owner");
    assert.equal(f.store.require("deliveries", d.id).status, "integrating");
    assert.equal(
      f.store.require("executions", repair.execution.id).status,
      "paused",
    );
    assert.equal(f.domain.claim()!.execution.id, integration.execution.id);
    assert.equal(f.domain.claim(), null);
  } finally {
    f.store.close();
  }
});
