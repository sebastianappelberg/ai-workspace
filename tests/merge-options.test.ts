import test from "node:test";
import assert from "node:assert/strict";
import { Domain } from "../server/domain.ts";
import { Store, entity } from "../server/store.ts";
import { afterStep } from "../server/delivery-machine.ts";
import { promptFor } from "../server/turn-context.ts";
import type { Delivery, Job, Origin, Project } from "../shared/types.ts";
import { configured, model } from "./fixtures.ts";

const main = "c".repeat(40);
const changedRevision = "b".repeat(40);

function fixture(options: Partial<Project> = {}) {
  const store = new Store(),
    domain = new Domain(store);
  configured(store);
  const project = domain.createProject("owner", "Project");
  store.put("projects", {
    ...project,
    ...options,
    sources: [
      {
        id: "repo",
        name: "owner/test",
        profile: "git_source",
        remote: "https://github.com/owner/test",
      },
    ],
  });
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Discuss",
    requestId: "initial",
    model: model(),
  });
  const finish = (job: Job, result: object = {}) =>
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision: "a".repeat(40),
      ...result,
    });
  finish(domain.claim()!);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    sourceId: "repo",
  });
  /** Sends a message and runs its turn to the given end. */
  const turn = (
    content: string,
    result: object = { revision: changedRevision, differs: true },
    extra: { mode?: "plan" | "build"; origin?: Origin; intent?: any } = {},
  ) => {
    domain.message(session.id, "owner", {
      content,
      mode: "build",
      requestId: content,
      attachments: [],
      typed: true,
      ...extra,
    });
    const job = domain.claim()!;
    assert.equal(job.execution.kind, "turn");
    finish(job, result);
    return job;
  };
  const deliveries = () => store.all("deliveries", { sessionId: session.id });
  return { store, domain, project, session, finish, turn, deliveries };
}

test("without review before merging, Merge to main integrates and goes straight to the push", () => {
  const f = fixture({ reviewBeforeMerge: false });
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    assert.equal(d.unreviewed, true);
    const integration = f.domain.claim()!;
    assert.equal(integration.execution.kind, "integration");
    assert.match(promptFor(integration), /without independent review/);
    f.finish(integration, { mainRevision: main, conflictPaths: [] });
    // No review or repair: the integrated revision is what gets pushed.
    assert.equal(f.domain.claim(), null);
    const ready = f.store.require("deliveries", d.id);
    assert.equal(ready.status, "ready");
    assert.equal(ready.reviewedRevision, "a".repeat(40));
    assert.equal(ready.mainRevision, main);
    // Publication claims it like any reviewed merge.
    assert.equal(f.domain.claimDelivery(d.id).delivery.id, d.id);
  } finally {
    f.store.close();
  }
});

test("a direct merge can release the writer and leave the session open", () => {
  const f = fixture({ reviewBeforeMerge: false, archiveOnMerge: false });
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, { mainRevision: main, conflictPaths: [] });
    const { delivery, leaseToken } = f.domain.claimDelivery(d.id);
    f.domain.recordSquash(d.id, leaseToken, {
      revision: changedRevision,
      mainRevision: main,
      reviewedRevision: delivery.reviewedRevision!,
      date: "2026-11-10T18:00:00Z",
      message: "Update project",
    });
    f.domain.updateDelivery(d.id, {
      status: "merged",
      leaseToken,
      revision: changedRevision,
    });
    const session = f.store.require("sessions", f.session.id);
    assert.equal(session.archivedAt, undefined);
    assert.equal(session.writer, null);
    assert.equal(session.status, "idle");
  } finally {
    f.store.close();
  }
});

test("an unreviewed merge still waits on conflicts, and its retry integrates again without review", () => {
  const f = fixture({ reviewBeforeMerge: false });
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    f.finish(f.domain.claim()!, {
      mainRevision: main,
      conflictPaths: ["notes.md"],
      question: true,
    });
    assert.equal(f.store.require("deliveries", d.id).status, "awaiting_input");
    const failed = f.domain.claim();
    assert.equal(failed, null);
    // The integration fails outright; the owner's Retry integrates again.
    f.store.put("deliveries", {
      ...f.store.require("deliveries", d.id),
      status: "blocked",
      conflictPaths: [],
      awaitingStep: undefined,
    });
    f.store.put("sessions", {
      ...f.store.require("sessions", f.session.id),
      status: "idle",
    });
    f.domain.retryDeliveryReview(f.session.id, "owner", "retry");
    const retry = f.domain.claim()!;
    assert.equal(retry.execution.kind, "integration");
    f.finish(retry, { mainRevision: main, conflictPaths: [] });
    assert.equal(f.store.require("deliveries", d.id).status, "ready");
    assert.equal(f.domain.claim(), null);
  } finally {
    f.store.close();
  }
});

test("review before merging is the default: an unset project reviews after integration", () => {
  const f = fixture();
  try {
    const d = f.domain.requestMerge(f.session.id, "owner", "merge");
    assert.equal(d.unreviewed, undefined);
    f.finish(f.domain.claim()!, { mainRevision: main, conflictPaths: [] });
    assert.equal(f.store.require("deliveries", d.id).status, "reviewing");
    assert.equal(f.domain.claim()!.execution.kind, "review");
    // Turning it back on reviews the next request.
    const g = fixture({ reviewBeforeMerge: true });
    try {
      const e = g.domain.requestMerge(g.session.id, "owner", "merge");
      g.finish(g.domain.claim()!, { mainRevision: main, conflictPaths: [] });
      assert.equal(g.store.require("deliveries", e.id).status, "reviewing");
    } finally {
      g.store.close();
    }
  } finally {
    f.store.close();
  }
});

test("draft PRs are reviewed whatever the merge setting", () => {
  const delivery: Delivery = {
    ...entity("d"),
    projectId: "p",
    sessionId: "s",
    requestedBy: "owner",
    mode: "merge_main",
    unreviewed: true,
    status: "integrating",
    findings: [],
    repairs: 0,
    maxRepairs: 3,
  };
  // An integration without a revision still stops, as for a reviewed merge.
  assert.equal(
    afterStep(
      delivery,
      {
        executionId: "e",
        kind: "integration",
        status: "succeeded",
        mainRevision: main,
      },
      "t",
    ).delivery.status,
    "blocked",
  );
  const f = fixture({ reviewBeforeMerge: false });
  try {
    const d = f.domain.requestDelivery(f.session.id, "owner");
    assert.equal(d.unreviewed, undefined);
    assert.equal(f.domain.claim()!.execution.kind, "review");
  } finally {
    f.store.close();
  }
});

test("merging automatically requests Merge to main after the owner's Build turn", () => {
  const f = fixture({ autoMerge: true });
  try {
    const job = f.turn("Add a section");
    assert.equal(job.execution.editable, true);
    const [d] = f.deliveries();
    assert.equal(d.mode, "merge_main");
    assert.equal(d.origin, undefined);
    assert.equal(d.requestedBy, "owner");
    assert.equal(d.status, "integrating");
    // Exactly what the Merge button queues.
    assert.equal(f.domain.claim()!.execution.kind, "integration");
    // The project asked for it, so it isn't one of the owner's messages.
    const [row] = f.domain.metrics("owner").sessions;
    assert.equal(row.deliveries.length, 1);
    assert.equal(row.ownerMessages.merge, undefined);
  } finally {
    f.store.close();
  }
});

test("merging automatically combines with merging without review", () => {
  const f = fixture({ autoMerge: true, reviewBeforeMerge: false });
  try {
    f.turn("Add a note");
    f.finish(f.domain.claim()!, { mainRevision: main, conflictPaths: [] });
    const [d] = f.deliveries();
    assert.equal(d.status, "ready");
    assert.equal(f.domain.claim(), null);
  } finally {
    f.store.close();
  }
});

test("only a successful owner Build turn merges automatically", () => {
  const cases: [string, Partial<Project>, object, object?][] = [
    ["off by default", {}, { revision: changedRevision, differs: true }],
    [
      "turned off",
      { autoMerge: false },
      { revision: changedRevision, differs: true },
    ],
    ["failed", { autoMerge: true }, { status: "failed", differs: true }],
    ["paused", { autoMerge: true }, { status: "paused", differs: true }],
    ["asks a question", { autoMerge: true }, { question: true, differs: true }],
    ["Plan mode", { autoMerge: true }, { differs: true }, { mode: "plan" }],
    [
      "Workspace delegation",
      { autoMerge: true },
      { differs: true },
      {
        intent: "edit",
        origin: { kind: "workspace", sessionId: "workspace-session" },
      },
    ],
  ];
  for (const [name, options, result, extra] of cases) {
    const f = fixture(options);
    try {
      f.turn(name, result, extra as any);
      assert.equal(f.deliveries().length, 0, name);
      assert.equal(f.domain.claim(), null, name);
    } finally {
      f.store.close();
    }
  }
});

test("a turn from an automation never merges automatically", () => {
  const f = fixture({ autoMerge: true });
  try {
    f.domain.message(f.session.id, "owner", {
      content: "Automation work",
      mode: "build",
      requestId: "automation",
      attachments: [],
      typed: true,
    });
    const job = f.domain.claim()!;
    // The run's origin, as the workbench records it on an automation's turn.
    const origin: Origin = {
      kind: "automation",
      automationId: "a",
      runId: "r",
      grant: "build",
      depth: 0,
    };
    f.store.put("executions", {
      ...f.store.require("executions", job.execution.id),
      origin,
    });
    f.finish(job, { revision: changedRevision, differs: true });
    assert.equal(f.deliveries().length, 0);
  } finally {
    f.store.close();
  }
});

test("an open delivery or queued owner work leaves merging to the owner", () => {
  // A draft PR already in progress is not replaced or joined.
  const f = fixture({ autoMerge: true });
  try {
    const draft = f.domain.requestDelivery(f.session.id, "owner");
    f.finish(f.domain.claim()!, {
      review: { passed: false, findings: ["Fix it"] },
    });
    f.finish(f.domain.claim()!); // repair
    f.finish(f.domain.claim()!, { status: "failed" }); // re-review fails
    f.finish(f.domain.claim()!, { status: "failed" }); // its automatic retry
    assert.equal(f.store.require("deliveries", draft.id).status, "blocked");
    f.turn("Tweak wording");
    assert.deepEqual(
      f.deliveries().map((d) => d.id),
      [draft.id],
    );
    // A delivery's own steps never trigger another merge either.
    const g = fixture({ autoMerge: true });
    try {
      const d = g.domain.requestMerge(g.session.id, "owner", "merge");
      g.finish(g.domain.claim()!, {
        mainRevision: main,
        conflictPaths: [],
      });
      g.finish(g.domain.claim()!, {
        review: { passed: false, findings: ["Fix it"] },
      });
      g.finish(g.domain.claim()!, { revision: changedRevision, differs: true });
      assert.equal(g.deliveries().length, 1);
      assert.equal(g.store.require("deliveries", d.id).status, "reviewing");
    } finally {
      g.store.close();
    }
    // Owner work queued behind the turn runs first; the Merge button stays.
    const h = fixture({ autoMerge: true });
    try {
      h.domain.message(h.session.id, "owner", {
        content: "First",
        mode: "build",
        requestId: "first",
        attachments: [],
        typed: true,
      });
      const first = h.domain.claim()!;
      h.domain.message(h.session.id, "owner", {
        content: "Second",
        mode: "build",
        requestId: "second",
        attachments: [],
        typed: true,
      });
      h.finish(first, { revision: changedRevision, differs: true });
      assert.equal(h.deliveries().length, 0);
      const second = h.domain.claim()!;
      assert.equal(second.execution.kind, "turn");
      h.finish(second, { revision: "d".repeat(40), differs: true });
      assert.equal(h.deliveries().length, 1);
    } finally {
      h.store.close();
    }
  } finally {
    f.store.close();
  }
});

test("all of the session's work merges, whatever the turn changed; files at main end quietly", () => {
  const f = fixture({ autoMerge: true });
  try {
    // The session's work (earlier turns, manual edits) differs from main; a
    // turn that left the files as they were still merges it.
    f.turn("Check the intro", { revision: changedRevision, differs: true });
    assert.equal(f.deliveries().length, 1);
  } finally {
    f.store.close();
  }
  // Nothing verified to merge (an edit later reverted: other commits, main's
  // files; or a failed lookup): no delivery, message or notification.
  const g = fixture({ autoMerge: true });
  try {
    const before = {
      messages: g.store.all("messages", { sessionId: g.session.id }).length,
      pushes: g.store.all("pushes").length,
    };
    g.turn("Revert the intro", { revision: changedRevision });
    assert.deepEqual(g.deliveries(), []);
    assert.equal(g.domain.claim(), null);
    // Only the turn's own request and reply were added.
    assert.equal(
      g.store.all("messages", { sessionId: g.session.id }).length,
      before.messages + 2,
    );
    assert.equal(g.store.all("pushes").length, before.pushes);
    assert.equal(g.store.require("sessions", g.session.id).status, "idle");
  } finally {
    g.store.close();
  }
});
