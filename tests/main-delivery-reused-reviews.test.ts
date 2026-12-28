import test from "node:test";
import assert from "node:assert/strict";
import type { Job } from "../shared/types.ts";
import { rated } from "./fixtures.ts";
import {
  historicalFailure,
  domainFixture,
  mergeUntilRepair,
} from "./main-delivery-fixture.ts";

test("a review saved as failing under an earlier bar is not reused, and the merge is reviewed again", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    // The review, its one repair and the verifying review all finish.
    for (let job; (job = f.domain.claim());)
      f.finish(
        job,
        job.execution.kind === "review" ? { review: historicalFailure } : {},
      );
    // Today's bar settles a completed verdict again, so the review is
    // stored as it was saved before the bar changed, for the main judged.
    const artifact = f.store.put("artifacts", {
      ...f.store
        .recent("artifacts", f.session.id, 100)
        .find((a) => a.kind === "review")!,
      content: JSON.stringify(historicalFailure),
      baseRevision: "c".repeat(40),
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    assert.notEqual(f.store.require("deliveries", d.id).status, "ready");
    assert.notEqual(f.store.require("deliveries", d.id).reviewReused, true);
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a reusable independent review completes integration without another model review and stale main reintegrates", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    f.finish(f.domain.claim()!, {
      review: {
        passed: true,
        findings: [],
        items: [],
        validation: ["Tests passed"],
      },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .find((a) => a.kind === "review")!;
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    assert.equal(f.domain.claim(), null);
    assert.equal(f.store.require("deliveries", d.id).reviewReused, true);
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    f.domain.reintegrateMain(d.id, "d".repeat(40));
    assert.equal(
      f.store.require("deliveries", d.id).reviewedRevision,
      undefined,
    );
    assert.equal(f.domain.claim()!.execution.kind, "integration");
  } finally {
    f.store.close();
  }
});

test("an incomplete re-review is never reused, so the automatic retry reviews again instead of publishing", async () => {
  const { storedReview } = await import("../server/providers.ts");
  const f = domainFixture();
  try {
    const { d, repair } = mergeUntilRepair(f);
    f.finish(repair, { revision: "b".repeat(40) });
    // The open blocker comes back as passing, without an account.
    f.finish(f.domain.claim()!, {
      revision: "b".repeat(40),
      review: {
        passed: true,
        findings: [],
        items: [
          {
            id: "L1",
            severity: "P1",
            introduced: true,
            text: "Fix a regression",
          },
        ],
      },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .filter((a) => a.kind === "review")
      .at(-1)!;
    assert.equal(storedReview(artifact.content), undefined);
    assert.equal(f.store.require("deliveries", d.id).rounds!.length, 1);
    // A merge's review records the main it judged, as its round does.
    const judged = f.store.require("deliveries", d.id).mainRevision;
    assert.ok(judged);
    assert.equal(artifact.baseRevision, judged);
    assert.equal(
      f.store.require("deliveries", d.id).rounds![0].baseRevision,
      judged,
    );
    // The automatic retry integrates main again; the worker offers the
    // artifact for the unchanged tree, and the host refuses it.
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    f.finish(integration, {
      revision: "b".repeat(40),
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    const after = f.store.require("deliveries", d.id);
    assert.equal(after.status, "reviewing");
    assert.notEqual(after.reviewReused, true);
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a main merge reusing a closed draft's passing review keeps that draft's follow-ups through publication", () => {
  const f = domainFixture();
  const { domain, store, session } = f;
  const finish = (_d: unknown, job: Job, result: object = {}) =>
    f.finish(job, result);
  try {
    const draft = domain.requestDelivery(session.id, "owner");
    store.put("deliveries", {
      ...store.require("deliveries", draft.id),
      autoRetry: "spent",
    });
    finish(domain, domain.claim()!, {
      review: {
        passed: false,
        findings: [],
        items: [
          { id: "F1", severity: "P1", introduced: true, text: "x.ts:1 bug" },
          {
            id: "F2",
            severity: "P0",
            introduced: false,
            text: "y.ts:2 old bug",
          },
        ],
      },
    });
    finish(domain, domain.claim()!, { revision: "b".repeat(40) });
    const rereview = domain.claim()!;
    finish(domain, rereview, {
      revision: "b".repeat(40),
      review: {
        passed: true,
        findings: [],
        items: [],
        prior: [{ id: "F1", status: "fixed" }],
      },
    });
    const ready = store.require("deliveries", draft.id);
    assert.equal(ready.status, "ready");
    assert.ok(ready.notes?.some((n) => n.startsWith("Follow-up: F2")));
    // The draft PR is closed on GitHub; its last review passed with no items.
    store.put("deliveries", { ...ready, status: "closed" });
    const passing = store
      .recent("artifacts", session.id, 100)
      .find(
        (a) => a.kind === "review" && a.executionId === rereview.execution.id,
      )!;
    assert.doesNotMatch(passing.content, /F2/);
    const merge = domain.requestMerge(session.id, "owner", "merge");
    finish(domain, domain.claim()!, {
      revision: "b".repeat(40),
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: passing.id,
    });
    const reused = store.require("deliveries", merge.id);
    assert.equal(reused.status, "ready");
    assert.equal(reused.reviewReused, true);
    assert.ok(
      reused.notes?.some((n) =>
        n.startsWith("Follow-up: F2 (P0, pre-existing)"),
      ),
    );
    const target = domain.claimDelivery(merge.id);
    assert.match(
      target.commit!.body,
      /Known follow-ups[\s\S]*F2 \(P0, pre-existing\): y\.ts:2 old bug/,
    );
  } finally {
    store.close();
  }
});

test("a continuing session's next merge never publishes the summary its last merge already did", () => {
  const f = domainFixture();
  const { domain, store, session } = f;
  store.put("projects", {
    ...store.require("projects", f.project.id),
    archiveOnMerge: false,
  });
  const summarize = (content: string, revision: string) =>
    domain.systemArtifact(store.require("sessions", session.id), "summary", {
      kind: "summary",
      name: "Session summary",
      mime: "text/markdown",
      content,
      revision,
    });
  /** Takes a reviewed merge up to publication, as its worker sees it. */
  const claimMerge = (revision: string, summary?: string) => {
    const d = domain.requestMerge(session.id, "owner", `merge ${revision}`);
    f.finish(domain.claim()!, {
      revision,
      mainRevision: "c".repeat(40),
      conflictPaths: [],
    });
    f.finish(domain.claim()!, {
      revision,
      review: { passed: true, findings: [], items: [], summary },
    });
    return domain.claimDelivery(d.id);
  };
  const body = (id: string) =>
    domain.deliveryTargets().find((t) => t.delivery.id === id)!.commit!.body;
  try {
    const squash = "e".repeat(40);
    summarize("Adds the filter", "a".repeat(40));
    const first = claimMerge("a".repeat(40), "Review of the filter");
    assert.equal(first.commit!.body, "Adds the filter");
    domain.recordSquash(first.delivery.id, first.leaseToken!, {
      revision: squash,
      mainRevision: "c".repeat(40),
      reviewedRevision: "a".repeat(40),
      date: "2026-11-10T18:00:00Z",
      message: "Add the filter",
    });
    domain.updateDelivery(first.delivery.id, {
      status: "merged",
      leaseToken: first.leaseToken,
      revision: squash,
    });
    const { mergedAt } = store.require("deliveries", first.delivery.id);

    // The next turn changes code and omits its summary, so the merge's review
    // describes it instead. The agent is told the old summary is merged.
    domain.message(session.id, "owner", {
      content: "Add a sort order",
      attachments: [],
      requestId: "sort",
      intent: "edit",
      mode: "build",
    });
    const turn = domain.claim()!;
    assert.equal(turn.summaryMerged, true);
    f.finish(turn, { revision: "b".repeat(40) });
    const second = claimMerge("b".repeat(40), "Review of the sort order");
    const id = second.delivery.id;
    assert.equal(second.commit!.body, "Review of the sort order");
    store.put("deliveries", {
      ...store.require("deliveries", id),
      summary: undefined,
    });
    assert.equal(body(id), "");

    // One recorded in the merge's own instant is that merge's too.
    const same = summarize("Same instant", "a".repeat(40));
    store.put("artifacts", { ...same, createdAt: mergedAt! });
    assert.equal(body(id), "");
    // So is a later one of the merged revision itself, but not of new work.
    const later = new Date(Date.parse(mergedAt!) + 1000).toISOString();
    const merged = summarize("Still the filter", squash);
    store.put("artifacts", { ...merged, createdAt: later });
    assert.equal(body(id), "");
    const fresh = summarize("Adds the sort order", "b".repeat(40));
    store.put("artifacts", { ...fresh, createdAt: later });
    assert.equal(body(id), "Adds the sort order");
  } finally {
    store.close();
  }
});

test("a pass stored before today's rules is reviewed again, never reused", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    f.finish(f.domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .find((a) => a.kind === "review")!;
    f.store.put("artifacts", {
      ...artifact,
      content: JSON.stringify({ passed: true, findings: [] }),
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: "c".repeat(40),
      conflictPaths: [],
      reusedReviewId: artifact.id,
    });
    assert.equal(f.store.require("deliveries", d.id).status, "reviewing");
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("reuse needs a review stored as passing, and for a delivery with rounds its last one", () => {
  const f = domainFixture();
  try {
    f.domain.requestReviewFix(f.session.id, "owner", "review");
    f.finish(f.domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
    const artifact = f.store
      .recent("artifacts", f.session.id, 100)
      .find((a) => a.kind === "review")!;
    // Saved as failing under the older bar, though today's would pass it.
    f.store.put("artifacts", {
      ...artifact,
      content: JSON.stringify({
        passed: false,
        findings: ["F1 (P0, pre-existing): old bug"],
        items: [
          { id: "F1", severity: "P0", introduced: false, text: "old bug" },
        ],
      }),
    });
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    const integrate = () =>
      f.finish(f.domain.claim()!, {
        mainRevision: "c".repeat(40),
        conflictPaths: [],
        reusedReviewId: artifact.id,
      });
    integrate();
    assert.equal(f.store.require("deliveries", d.id).status, "reviewing");
    // Stored as passing, it would be reused, but not once the delivery
    // has rounds of its own, which it doesn't account for.
    f.store.put("artifacts", {
      ...artifact,
      content: JSON.stringify({ passed: true, findings: [], items: [] }),
    });
    f.finish(f.domain.claim()!, rated({ L1: "Fix a regression" }));
    f.finish(f.domain.claim()!, { revision: "b".repeat(40) });
    f.finish(f.domain.claim()!, {
      revision: "b".repeat(40),
      review: { passed: true, findings: [], items: [] },
    });
    assert.equal(f.store.require("deliveries", d.id).findings.length, 0);
    integrate();
    const after = f.store.require("deliveries", d.id);
    assert.equal(after.status, "reviewing");
    assert.notEqual(after.reviewReused, true);
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("a delivery whose publication stopped reuses its own last passing review for the same code", () => {
  const f = domainFixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    const delivery = () => f.store.require("deliveries", d.id);
    const integrate = (reusedReviewId?: string) =>
      f.finish(f.domain.claim()!, {
        mainRevision: "c".repeat(40),
        conflictPaths: [],
        reusedReviewId,
      });
    integrate();
    f.finish(f.domain.claim()!, rated({ L1: "Fix a regression" }));
    const blocking = delivery().rounds!.at(-1)!.artifactVersion!;
    f.finish(f.domain.claim()!, { revision: "b".repeat(40) });
    f.finish(f.domain.claim()!, {
      revision: "b".repeat(40),
      ...rated({}, ["L1"]),
    });
    assert.equal(delivery().status, "ready");
    const passing = delivery().rounds!.at(-1)!.artifactVersion!;
    const stop = () => {
      const { leaseToken } = f.domain.claimDelivery(d.id);
      f.domain.updateDelivery(d.id, {
        leaseToken,
        status: "blocked",
        error: "GitHub is down",
      });
      f.domain.retryDeliveryReview(f.session.id, "owner", crypto.randomUUID());
    };
    stop();
    integrate(passing);
    assert.equal(delivery().status, "ready");
    assert.equal(delivery().reviewReused, true);
    assert.equal(delivery().rounds!.length, 2);
    assert.equal(f.domain.claim(), null);
    // An earlier round never passes it.
    stop();
    integrate(blocking);
    assert.equal(delivery().status, "reviewing");
  } finally {
    f.store.close();
  }
});
