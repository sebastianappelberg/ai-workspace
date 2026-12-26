import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import { Domain, inferIntent, DomainError, redact } from "../server/domain.ts";
import { createActions } from "../server/actions.ts";
import { harnessArgs } from "../server/execution.ts";
import type { Gateway } from "../server/gateway.ts";
import type { PriorFinding } from "../shared/types.ts";
import { configured, model, closeAfterTest, rated } from "./fixtures.ts";
function setup(t: TestContext) {
  const store = closeAfterTest(t, new Store()),
    domain = new Domain(store),
    project = domain.createProject("local-owner", "Example");
  configured(store);
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "What are our options?",
    requestId: "initial",
    model: model(),
  });
  return { store, domain, project, session };
}
/** For tests of what happens once a delivery's automatic retry is used up. */
function spendAutomaticRetry(store: Store, id: string) {
  store.put("deliveries", {
    ...store.require("deliveries", id),
    autoRetry: "spent",
  });
}
function finish(
  domain: Domain,
  job: NonNullable<ReturnType<Domain["claim"]>>,
  options: object = {},
) {
  return domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    revision: "a".repeat(40),
    ...options,
  });
}
test("failed completion preserves streamed progress and records a separate redacted stop reason", (t) => {
  for (const status of ["paused", "failed"] as const) {
    for (const output of ["", "Connection lost"]) {
      const { domain, store, session } = setup(t);
      try {
        const job = domain.claim()!;
        domain.heartbeat(
          job.execution.id,
          job.execution.leaseToken!,
          "Testing",
          "Implemented the changes; checking tests.",
        );
        finish(domain, job, { status, output, error: "Connection lost" });
        const view = domain.view(session.id, "local-owner");
        assert.equal(
          view.messages.at(-1)?.content,
          "Implemented the changes; checking tests.",
        );
        assert.equal(view.messages.at(-1)?.state, "complete");
        assert.equal(view.executions.at(-1)?.error, "Connection lost");
        assert.equal(view.session.activeExecutionId, undefined);
        assert.equal(view.session.writer, null);
        assert.equal(
          view.session.status,
          status === "paused" ? "paused" : "blocked",
        );
        domain.resume(session.id, "local-owner");
        assert.equal(domain.claim()?.execution.id, job.execution.id);
      } finally {
        store.close();
      }
    }
  }
});

test("failures without progress have a readable reply, and successful answers replace commentary", (t) => {
  const { domain, store, session } = setup(t);
  try {
    const first = domain.claim()!;
    finish(domain, first, {
      status: "failed",
      output: "",
      error: "Connection lost",
    });
    assert.equal(
      domain.view(session.id, "local-owner").messages.at(-1)?.content,
      "Connection lost",
    );
    domain.resume(session.id, "local-owner");
    const retry = domain.claim()!;
    domain.heartbeat(
      retry.execution.id,
      retry.execution.leaseToken!,
      "Testing",
      "Still checking.",
    );
    finish(domain, retry, { output: "Done. Tests passed." });
    assert.equal(
      domain.view(session.id, "local-owner").messages.at(-1)?.content,
      "Done. Tests passed.",
    );
  } finally {
    store.close();
  }
});
test("one conversation moves from exploration into implementation; follow-ups remain queued", (t) => {
  const { domain, session, store } = setup(t);
  const a = domain.claim()!;
  assert.equal(a.execution.editable, false);
  domain.message(session.id, "local-owner", {
    content: "Implement a live experiment",
    attachments: [],
    requestId: "followup",
  });
  assert.equal(domain.claim(), null);
  finish(domain, a);
  const b = domain.claim()!;
  assert.equal(b.session.id, session.id);
  assert.equal(b.execution.editable, true);
  assert.equal(
    store
      .list("messages", { sessionId: session.id })
      .filter((m) => m.role === "user").length,
    2,
  );
  store.close();
});
test("question wording stays exploratory and explicit code requests authorize edits", () => {
  for (const s of [
    "How would you implement this?",
    "What should we change?",
    "Can you explain the bug?",
    "How do I start a writable turn?",
    "Should we proceed with implementation?",
    "I would like to discuss alternatives",
  ])
    assert.equal(inferIntent(s), "discuss");
  for (const s of [
    "Implement this",
    "Can you fix the bug?",
    "Please add a live experiment",
    "I would like to add a filter for online events",
    "I would like you to implement the filter",
    "Go ahead with implementation",
    "Please proceed with the code changes",
  ])
    assert.equal(inferIntent(s), "edit");
  assert.equal(inferIntent("Review this"), "review");
  assert.equal(inferIntent("Open a PR"), "deliver");
});
const commandWordings = {
  merge: [
    "Merge to main",
    "Merge this into main",
    "please merge this branch to the main branch.",
    "Can you merge the changes into main please?",
    "Merge it to main and push",
    "Merge this session into the default branch now!",
  ],
  deliver: [
    "Open a draft PR",
    "Open a PR",
    "Create a pull request for these changes",
    "Please open a PR against main",
  ],
  review: [
    "Review",
    "Review this",
    "review the changes.",
    "Can you review it?",
  ],
  review_fix: [
    "Review and fix",
    "Review this and fix blocking findings",
    "Review the current changes and fix any issues",
    "Review and fix the current changes",
  ],
} as const;
const requestWordings = [
  "Merge the two parsing helpers into the main module",
  "Merge the settings pages into the main navigation",
  "Merge the dependency updates to main",
  "Merge this into main once the tests pass",
  "Merge to main\n\nFirst rename the setting, though",
  "Merge this into main?",
  "Don't merge to main",
  "Create a PR template for the repo",
  "Open a PR titled Fix login and list the open questions",
  "Submit the PR form when Enter is pressed",
  "Review server/turn.ts and explain how leases work",
  "Review the parser and fix the crash on empty input",
  "Review page needs a title",
  `Merge ${"this ".repeat(20_000)}to main`,
];
test("with an explicit mode only a whole-message command is a delivery or a review", () => {
  for (const [intent, wordings] of Object.entries(commandWordings))
    for (const text of wordings) {
      assert.equal(inferIntent(text, "build"), intent, text);
      // Plan reviews, and says to switch for a review with fixes; it never delivers.
      assert.equal(
        inferIntent(text, "plan"),
        intent.startsWith("review") ? intent : "discuss",
        text,
      );
      assert.equal(inferIntent(text), intent, text);
    }
  for (const text of requestWordings) {
    assert.equal(inferIntent(text, "build"), "edit", text.slice(0, 80));
    assert.equal(inferIntent(text, "plan"), "discuss", text.slice(0, 80));
  }
});
test("without a mode, wording that only starts like a command is never a delivery or a review", () => {
  for (const text of requestWordings)
    assert.match(inferIntent(text)!, /^(?:edit|discuss)$/, text.slice(0, 80));
  for (const text of [
    "Merge the two parsing helpers into the main module",
    "Create a PR template for the repo",
    "Review the parser and fix the crash on empty input",
  ])
    assert.equal(inferIntent(text), "edit", text);
  assert.equal(
    inferIntent("Review server/turn.ts and explain how leases work"),
    "discuss",
  );
});
test("ordinary Build and Plan requests that mention merging, PRs or reviews run as turns", (t) => {
  const { store, domain, session } = setup(t);
  try {
    finish(domain, domain.claim()!);
    for (const mode of ["build", "plan"] as const)
      for (const content of [
        "Merge the two parsing helpers into the main module",
        "Create a PR template for the repo",
        "Review server/turn.ts and explain how leases work",
      ]) {
        domain.message(session.id, "local-owner", {
          content,
          mode,
          attachments: [],
          requestId: `${mode}-${content}`,
        });
        const job = domain.claim()!;
        assert.equal(job.execution.kind, "turn", content);
        assert.equal(job.execution.editable, mode === "build", content);
        finish(domain, job);
      }
    assert.equal(store.list("deliveries", { sessionId: session.id }).length, 0);
  } finally {
    store.close();
  }
});
test("natural edit requests and implementation approvals create writable turns while the lock still fences edits", (t) => {
  const { store, domain, project } = setup(t);
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "I would like to add a filter for online events",
    requestId: "natural-request",
  });
  const first = domain.claim()!;
  finish(domain, first);
  const implementation = domain.claim()!;
  assert.equal(implementation.session.id, session.id);
  assert.equal(implementation.execution.editable, true);
  finish(domain, implementation);
  domain.message(session.id, "local-owner", {
    content: "Go ahead with implementation",
    attachments: [],
    requestId: "approval",
  });
  const approval = domain.claim()!;
  assert.equal(approval.execution.editable, true);
  finish(domain, approval);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.throws(
    () =>
      domain.message(session.id, "local-owner", {
        content: "Go ahead with implementation",
        attachments: [],
        requestId: "locked-approval",
      }),
    /read-only lock/,
  );
  store.close();
});
test("create and send are idempotent, with atomic events and rollback", (t) => {
  const { store, domain, project, session } = setup(t);
  assert.equal(
    domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "What are our options?",
      requestId: "initial",
    }).id,
    session.id,
  );
  const a = domain.message(session.id, "local-owner", {
      content: "Discuss",
      attachments: [],
      requestId: "same",
    }),
    cursor = store.cursor();
  assert.equal(
    domain.message(session.id, "local-owner", {
      content: "Discuss",
      attachments: [],
      requestId: "same",
    }).id,
    a.id,
  );
  assert.equal(store.cursor(), cursor);
  assert.throws(() =>
    store.transaction(() => {
      store.put("projects", { ...project, name: "Rolled back" });
      store.event("test", {}, project.id);
      throw new Error("rollback");
    }),
  );
  assert.equal(store.require("projects", project.id).name, "Example");
  assert.equal(store.cursor(), cursor);
});
test("durable cursor resumes events without duplication", (t) => {
  const { store, domain, session } = setup(t);
  const initial = store.events(0, 500),
    cursor = initial.at(-1)!.cursor;
  domain.message(session.id, "local-owner", {
    content: "A follow-up",
    attachments: [],
    requestId: "later",
  });
  const later = store.events(cursor, 500);
  assert.ok(later.length > 0);
  assert.ok(later.every((x) => x.cursor > cursor));
  assert.deepEqual(store.events(later.at(-1)!.cursor), []);
});
test("ownership rejects cross-project sessions, context and attachments", (t) => {
  const { store, domain, session, project } = setup(t);
  const other = domain.createProject("different-owner", "Private");
  assert.throws(
    () => domain.session(session.id, "different-owner"),
    DomainError,
  );
  assert.throws(() =>
    domain.createSession("local-owner", {
      projectId: other.id,
      prompt: "Inspect",
      requestId: "bad",
    }),
  );
  const s2 = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Discuss",
    requestId: "second",
  });
  const attachment = domain.artifact(s2, {
    kind: "attachment",
    name: "Private",
    content: "YQ==",
    mime: "text/plain",
  });
  assert.throws(() =>
    domain.message(session.id, "local-owner", {
      content: "Inspect",
      requestId: "cross",
      attachments: [attachment.id],
    }),
  );
  assert.equal(store.list("executions", { sessionId: session.id }).length, 1);
});
test("multiple repositories need visible selection, single repository is automatic", (t) => {
  const { store, domain, project } = setup(t);
  const repo = {
    id: "repository",
    profile: "git_source" as const,
    remote: "https://github.com/example/app",
    name: "app",
  };
  store.put("projects", { ...project, sources: [repo] });
  assert.equal(
    domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Discuss",
      requestId: "one",
    }).sourceId,
    repo.id,
  );
  store.put("projects", {
    ...project,
    sources: [repo, { ...repo, id: "other" }],
  });
  assert.throws(() =>
    domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Discuss",
      requestId: "two",
    }),
  );
  assert.throws(() =>
    domain.createSession("local-owner", {
      projectId: project.id,
      sourceId: "not-in-project",
      prompt: "Discuss",
      requestId: "three",
    }),
  );
});
test("interruption pauses only the agent and leaves environment ready", (t) => {
  const { store, domain, session } = setup(t);
  store.put("environments", {
    ...store.require("environments", session.id),
    status: "ready",
    services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
  });
  const job = domain.claim()!;
  domain.interrupt(session.id, "local-owner");
  assert.equal(
    domain.heartbeat(job.execution.id, job.execution.leaseToken!).interrupt,
    true,
  );
  finish(domain, job, { status: "paused" });
  assert.equal(store.require("environments", session.id).status, "ready");
  assert.equal(store.require("sessions", session.id).status, "paused");
  domain.resume(session.id, "local-owner");
  assert.equal(domain.claim()!.execution.id, job.execution.id);
});
test("a session stuck in the queue can be stopped, archived and later resumed", (t) => {
  const { store, domain, session } = setup(t);
  const queued = store
    .list("executions", { sessionId: session.id, limit: 5 })
    .at(-1)!;
  domain.interrupt(session.id, "local-owner");
  assert.equal(store.require("sessions", session.id).status, "paused");
  assert.equal(domain.claim(), null);
  domain.resume(session.id, "local-owner");
  assert.equal(store.require("sessions", session.id).status, "queued");
  // Archiving holds the queued turn instead of refusing.
  domain.archive(session.id, "local-owner", true);
  const archived = store.require("sessions", session.id);
  assert.ok(archived.archivedAt);
  assert.equal(archived.status, "paused");
  assert.equal(domain.claim(), null);
  // Even a queued status never lets an archived session start.
  store.put("sessions", { ...archived, status: "queued" });
  assert.equal(domain.claim(), null);
  domain.archive(session.id, "local-owner", false);
  domain.resume(session.id, "local-owner");
  assert.equal(domain.claim()!.execution.id, queued.id);
});
test("archiving a project holds its queued sessions", (t) => {
  const { store, domain, project, session } = setup(t);
  const cursor = store.cursor();
  domain.archiveProject(project.id, "local-owner", true);
  assert.equal(store.require("sessions", session.id).status, "paused");
  // A view of the session open in another tab hears that it changed.
  assert.ok(
    store
      .events(cursor, 100)
      .some((e) => e.type === "session.updated" && e.sessionId === session.id),
  );
  assert.equal(domain.claim(), null);
  domain.archiveProject(project.id, "local-owner", false);
  domain.resume(session.id, "local-owner");
  assert.ok(domain.claim());
});
test("handoff fences queued work until manual control is released", (t) => {
  const { store, domain, session } = setup(t);
  const job = domain.claim()!;
  domain.interrupt(session.id, "local-owner", true);
  finish(domain, job, { status: "paused" });
  assert.equal(store.require("sessions", session.id).writer, "handoff");
  assert.equal(domain.claim(), null);
  assert.throws(() => domain.resume(session.id, "local-owner"));
});
test("read-only lock prevents new implementation and delivery", (t) => {
  const { store, domain, session } = setup(t);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    readOnly: true,
  });
  assert.throws(() =>
    domain.message(session.id, "local-owner", {
      content: "Fix it",
      attachments: [],
      requestId: "fix",
    }),
  );
  assert.throws(() => domain.requestDelivery(session.id, "local-owner"));
});
test("project capacity distributes slots across independent projects", (t) => {
  const { domain, store, session } = setup(t);
  const p = domain.createProject("local-owner", "Other");
  domain.createSession("local-owner", {
    projectId: p.id,
    prompt: "Discuss other project",
    requestId: "other",
  });
  const first = domain.claim()!,
    second = domain.claim()!;
  assert.notEqual(first.session.projectId, second.session.projectId);
  assert.equal(domain.claim(), null);
  assert.equal(store.require("sessions", session.id).writer, "agent");
});
test("expired worker lease pauses recoverably and rejects stale completion", (t) => {
  const { domain, store, session } = setup(t);
  const job = domain.claim()!;
  store.put("executions", {
    ...store.require("executions", job.execution.id),
    leaseExpiresAt: new Date(Date.now() - 1).toISOString(),
  });
  store.transaction(() => domain.recover());
  assert.equal(store.require("sessions", session.id).status, "paused");
  assert.throws(() => finish(domain, job));
  domain.resume(session.id, "local-owner");
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.id, job.execution.id);
  assert.notEqual(resumed.execution.leaseToken, job.execution.leaseToken);
});
test("background events do not reorder projects or sessions", (t) => {
  const { domain, store, session, project } = setup(t);
  const s2 = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Second session",
    requestId: "second",
  });
  const order = store.list("sessions").map((s) => s.id);
  const job = domain.claim()!;
  domain.heartbeat(
    job.execution.id,
    job.execution.leaseToken!,
    "Running a test",
    "Streaming reply",
  );
  domain.artifact(session, {
    kind: "test",
    name: "Result",
    content: "passed",
    mime: "text/plain",
  });
  assert.deepEqual(
    store.list("sessions").map((s) => s.id),
    order,
  );
  assert.ok(order.includes(s2.id));
});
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
test("diagnostics redact logs and exclude credentials and worker leases", (t) => {
  const { domain, project } = setup(t);
  const job = domain.claim()!;
  domain.heartbeat(
    job.execution.id,
    job.execution.leaseToken!,
    "Bearer private-secret",
  );
  const d = JSON.stringify(domain.diagnostics(project.id, "local-owner"));
  assert.ok(!d.includes(job.execution.leaseToken!));
  assert.ok(!d.includes("private-secret"));
  assert.ok(d.includes("[redacted]"));
});
test("persistent sessions page recent messages and exclude queued follow-ups from an earlier turn", (t) => {
  const { domain, session } = setup(t);
  for (let n = 0; n < 120; n++)
    domain.message(session.id, "local-owner", {
      content: "Discuss " + n,
      attachments: [],
      requestId: "page-" + n,
    });
  const view = domain.view(session.id, "local-owner");
  assert.equal(view.messages.length, 100);
  assert.equal(view.messageOffset, 21);
  assert.ok(view.messages.at(-1)?.content.endsWith("119"));
  const job = domain.claim()!;
  assert.equal(job.messages.filter((m) => m.role === "user").length, 1);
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
test("JSON credential fields and diagnostic bearer tokens are redacted", async () => {
  const { redact } = await import("../server/domain.ts");
  const value = redact(
    '{"access_token":"opaque-fixture-access", "refreshToken":"opaque-fixture-refresh", "password":"private-password"}',
  );
  assert.ok(!value.includes("opaque-fixture"));
  assert.ok(!value.includes("private-password"));
});
test("preview owner credentials are redacted from environment, JSON and header output", () => {
  const credential = "synthetic-preview-owner";
  const formats = [
    `WORKBENCH_OWNER_TOKEN=${credential}`,
    `export workbench_owner_token = '${credential}'`,
    JSON.stringify({ WORKBENCH_OWNER_TOKEN: credential, port: 5173 }),
    JSON.stringify([`WORKBENCH_OWNER_TOKEN=${credential}`, "PORT=5173"]),
    `X-Workbench-Owner: ${credential}`,
    JSON.stringify({ "x-workbench-owner": credential, port: 5173 }),
  ];
  for (const input of formats) {
    const safe = redact(input);
    assert.ok(!safe.includes(credential));
    assert.ok(safe.includes("[redacted]"));
    assert.equal(redact(safe), safe);
    if (input.startsWith("{") || input.startsWith("["))
      assert.doesNotThrow(() => JSON.parse(safe));
  }
});

test("manual mode belongs to each queued turn, so a follow-up cannot change active write permissions", (t) => {
  const { store, domain, session } = setup(t);
  try {
    finish(domain, domain.claim()!);
    domain.message(session.id, "local-owner", {
      content: "Go ahead",
      mode: "build",
      attachments: [],
      requestId: "build-mode",
    });
    const active = domain.claim()!;
    assert.equal(active.execution.editable, true);
    domain.message(session.id, "local-owner", {
      content: "Fix the bug",
      mode: "plan",
      attachments: [],
      requestId: "plan-mode",
    });
    assert.equal(
      store.require("executions", active.execution.id).editable,
      true,
    );
    assert.equal(domain.claim(), null);
    finish(domain, active);
    const next = domain.claim()!;
    assert.equal(next.execution.editable, false);
    assert.equal(
      next.messages.find((m) => m.id === next.execution.messageId)!.mode,
      "plan",
    );
  } finally {
    store.close();
  }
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

test("releasing a handoff resumes precisely the interrupted turn, while idle handoffs never restart old failures", (t) => {
  const { store, domain, session } = setup(t);
  const job = domain.claim()!;
  domain.interrupt(session.id, "local-owner", true);
  finish(domain, job, { status: "paused" });
  // A retry while waiting for manual control must preserve the interrupted ID.
  domain.interrupt(session.id, "local-owner", true);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: "owner",
  });
  const released = domain.releaseControl(session.id, "local-owner");
  assert.equal(released.status, "queued");
  assert.equal(released.writer, null);
  assert.equal(released.handoffExecutionId, undefined);
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.id, job.execution.id);
  finish(domain, resumed, { status: "failed" });
  domain.message(session.id, "local-owner", {
    content: "Discuss another idea",
    attachments: [],
    requestId: "new-work",
  });
  finish(domain, domain.claim()!);
  domain.interrupt(session.id, "local-owner", true);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: "owner",
  });
  assert.equal(domain.releaseControl(session.id, "local-owner").status, "idle");
  assert.equal(domain.claim(), null);
  assert.equal(store.require("executions", job.execution.id).status, "failed");
});
test("releasing control unblocks queued follow-ups and preserves explicit read-only locks", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  domain.interrupt(session.id, "local-owner", true);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: "owner",
  });
  domain.message(session.id, "local-owner", {
    content: "Add a label",
    attachments: [],
    requestId: "queued-owner",
  });
  assert.equal(
    domain.releaseControl(session.id, "local-owner").status,
    "queued",
  );
  const edit = domain.claim()!;
  domain.interrupt(session.id, "local-owner", true);
  finish(domain, edit, { status: "paused" });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: "owner",
    readOnly: true,
  });
  assert.equal(
    domain.releaseControl(session.id, "local-owner").status,
    "paused",
  );
  assert.equal(domain.claim(), null);
});

test("a paused current turn can be edited manually and continues on release", (t) => {
  const { domain, store, session } = setup(t);
  const job = domain.claim()!;
  domain.interrupt(session.id, "local-owner");
  finish(domain, job, { status: "paused" });
  domain.interrupt(session.id, "local-owner", true);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: "owner",
  });
  assert.equal(
    domain.releaseControl(session.id, "local-owner").status,
    "queued",
  );
  assert.equal(domain.claim()!.execution.id, job.execution.id);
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
test("unset models default to the reported catalog without replacing explicit choices", (t) => {
  const store = closeAfterTest(t, new Store()),
    domain = new Domain(store),
    project = domain.createProject("local-owner", "Example");
  const unset = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "What are our options?",
    requestId: "unset",
  });
  const catalog = (harness: "codex" | "claude", ids: string[]) =>
    store.put("harnesses", {
      ...entity(harness),
      harness,
      version: "1",
      checkedAt: new Date().toISOString(),
      models: ids.map((id) => ({
        id,
        name: id,
        efforts: ["low", "medium"] as ("low" | "medium")[],
      })),
    });
  assert.equal(domain.claim(), null);
  catalog("codex", ["codex-first", "codex-second"]);
  catalog("claude", ["sonnet", "opus"]);
  store.put("settings", {
    ...store.require("settings", "settings"),
    review: { harness: "claude", model: "chosen", effort: "high" },
  });
  domain.applyCatalogDefaults();
  const settings = store.require("settings", "settings");
  assert.deepEqual(settings.providers.codex, {
    harness: "codex",
    model: "codex-first",
    effort: "low",
  });
  assert.equal(settings.providers.claude.model, "opus");
  assert.deepEqual(settings.automation, {
    harness: "codex",
    model: "codex-first",
    effort: "low",
  });
  assert.deepEqual(settings.review, {
    harness: "claude",
    model: "chosen",
    effort: "high",
  });
  const first = domain.claim()!;
  assert.equal(first.execution.model, "codex-first");
  assert.equal(store.require("sessions", unset.id).model.model, "");
  finish(domain, first);
  store.put("settings", {
    ...settings,
    review: { harness: "codex", model: "", effort: "high" },
  });
  domain.requestDelivery(unset.id, "local-owner");
  store.put("settings", {
    ...settings,
    providers: {
      ...settings.providers,
      codex: { harness: "codex", model: "provider-choice", effort: "high" },
    },
    review: { harness: "codex", model: "review-choice", effort: "high" },
  });
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.execution.model, "review-choice");
});
test("models without effort levels strip stale effort on claim and omit effort in defaults", (t) => {
  const store = closeAfterTest(t, new Store()),
    domain = new Domain(store),
    project = domain.createProject("local-owner", "Example");
  // Queue a session before the catalog is reported, carrying a stale effort.
  const stale = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "use orchestrator",
    requestId: "stale-effort",
    model: {
      harness: "antigravity",
      model: "gemini-pro-orchestrator-neon",
      effort: "high",
    },
  });
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.5.27",
    checkedAt: new Date().toISOString(),
    models: [
      {
        id: "gemini-pro-orchestrator-neon",
        name: "Orchestrator (Neon)",
        efforts: [],
      },
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
    ],
  });
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
  });
  domain.applyCatalogDefaults();
  assert.deepEqual(
    store.require("settings", "settings").providers.antigravity,
    { harness: "antigravity", model: "gemini-pro-orchestrator-neon" },
  );

  // Even a queued execution saved before the catalog arrived runs without effort.
  const claimed = domain.claim()!;
  assert.equal(claimed.execution.sessionId, stale.id);
  assert.equal(claimed.execution.model, "gemini-pro-orchestrator-neon");
  assert.equal(claimed.execution.effort, undefined);
  // The session itself was corrected when the catalog arrived.
  assert.deepEqual(store.require("sessions", stale.id).model, {
    harness: "antigravity",
    model: "gemini-pro-orchestrator-neon",
  });

  // An effort-capable model omitting effort resolves to a supported default.
  assert.deepEqual(
    domain.resolveModel({ harness: "antigravity", model: "gemini-4-neon" }),
    { harness: "antigravity", model: "gemini-4-neon", effort: "high" },
  );
});
test("a saved effort its model rejects is corrected on load, on save and before a run", (t) => {
  const store = closeAfterTest(t, new Store());
  new Domain(store);
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.6.4",
    checkedAt: new Date().toISOString(),
    models: [
      { id: "gemini-pro-orchestrator", name: "Orchestrator", efforts: [] },
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
    ],
  });
  const stale = {
    harness: "antigravity" as const,
    model: "gemini-pro-orchestrator",
    effort: "high" as const,
  };
  const clean = { harness: stale.harness, model: stale.model };
  const unsupported = {
    harness: "antigravity" as const,
    model: "gemini-4-neon",
    effort: "max" as const,
  };
  const corrected = { ...unsupported, effort: "high" as const };
  const unlisted = { ...unsupported, model: "not-in-the-catalog" };
  const settings = store.require("settings", "settings");
  store.put("settings", {
    ...settings,
    providers: { ...settings.providers, antigravity: stale },
    review: unsupported,
    automation: unlisted,
  });

  // Starting on data an earlier version saved corrects Settings by itself.
  const domain = new Domain(store);
  const loaded = store.require("settings", "settings");
  assert.deepEqual(loaded.providers.antigravity, clean);
  assert.deepEqual(loaded.review, corrected);
  assert.deepEqual(loaded.automation, unlisted);

  // Every way of saving a selection stores only what its model accepts.
  const actions = createActions(store, domain, {} as Gateway);
  const saved = actions.updateSettings({
    providers: { antigravity: stale },
    review: stale,
    automation: unsupported,
    capacity: 2,
  });
  assert.deepEqual(saved.providers.antigravity, clean);
  assert.deepEqual(saved.review, clean);
  assert.deepEqual(saved.automation, corrected);
  const project = domain.createProject("local-owner", "Example");
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Use the orchestrator",
    requestId: "saved-effort",
    model: stale,
    reviewModel: unsupported,
  });
  assert.deepEqual(session.model, clean);
  assert.deepEqual(session.reviewModel, corrected);
  const updated = actions.updateSession("local-owner", session.id, {
    model: unsupported,
    reviewModel: stale,
  });
  assert.deepEqual(updated.model, corrected);
  assert.deepEqual(updated.reviewModel, clean);
  const automation = actions.automations.create("local-owner", {
    projectId: project.id,
    name: "Audit",
    trigger: { kind: "ops.check_down" },
    action: { prompt: "Audit", model: stale },
    grant: "read",
  });
  assert.deepEqual(automation.action.model, clean);
  assert.deepEqual(
    actions.automations.update("local-owner", automation.id, {
      action: { model: unsupported },
    }).action.model,
    corrected,
  );

  // Sessions and automations saved before this rule are corrected on load too.
  store.put("sessions", { ...updated, model: stale, reviewModel: unsupported });
  store.put("automations", {
    ...store.require("automations", automation.id),
    action: { ...automation.action, model: unsupported },
  });
  new Domain(store);
  const reloaded = store.require("sessions", session.id);
  assert.deepEqual(reloaded.model, clean);
  assert.deepEqual(reloaded.reviewModel, corrected);
  assert.deepEqual(
    store.require("automations", automation.id).action.model,
    corrected,
  );
  // With nothing left to correct, loading again writes nothing.
  const events = store.events(0, 500).length;
  new Domain(store);
  assert.equal(store.events(0, 500).length, events);

  // An execution queued with a stale effort reaches the CLI without it.
  const [queued] = store.list("executions", { sessionId: session.id });
  store.put("executions", { ...queued, ...stale });
  const { execution } = domain.claim()!;
  assert.equal(execution.id, queued.id);
  assert.equal(execution.effort, undefined);
  assert.ok(!harnessArgs(execution, "Prompt").includes("--effort"));
});
test("Antigravity runs without an effort until its catalog confirms the model takes one", (t) => {
  const store = closeAfterTest(t, new Store());
  const domain = new Domain(store);
  const project = domain.createProject("local-owner", "Example");
  const args = (
    harness: "antigravity" | "claude",
    model: string,
    requestId: string,
  ) => {
    const selection = { harness, model, effort: "high" as const };
    const session = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Start",
      requestId,
      model: selection,
    });
    // The owner's choice is kept for when the catalog arrives.
    assert.deepEqual(session.model, selection);
    const job = domain.claim()!;
    assert.equal(job.session.id, session.id);
    finish(domain, job);
    return harnessArgs(job.execution, "Prompt");
  };
  // The worker claims before it has reported any catalog.
  for (const id of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"])
    assert.ok(!args("antigravity", id, id).includes("--effort"));
  // Other harnesses accept an effort for any model.
  assert.ok(args("claude", "opus", "claude").includes("--effort"));
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.6.4",
    checkedAt: new Date().toISOString(),
    models: [{ id: "gemini-4-neon", name: "Neon", efforts: ["low", "high"] }],
  });
  // A catalog that doesn't list the model confirms nothing; one that does, does.
  assert.ok(
    !args("antigravity", "gemini-pro-orchestrator", "unlisted").includes(
      "--effort",
    ),
  );
  assert.ok(
    args("antigravity", "gemini-4-neon", "listed").includes("--effort"),
  );
});
test("checkpoint history records each code state once", (t) => {
  const { domain, store, session } = setup(t);
  const start = domain.checkpoint(session, {
    revision: "a".repeat(40),
    label: "Session start",
  });
  const repeated = domain.checkpoint(session, {
    revision: "a".repeat(40),
    label: "Before turn",
  });
  assert.equal(repeated.id, start.id);
  domain.checkpoint(session, {
    revision: "b".repeat(40),
    label: "Add default session model setting",
  });
  domain.checkpoint(session, { revision: "a".repeat(40), label: "Restored" });
  assert.deepEqual(
    store.list("checkpoints", { sessionId: session.id }).map((c) => c.label),
    ["Session start", "Add default session model setting", "Restored"],
  );
});
test("the latest change summary stays visible and versioned behind many newer artifacts", (t) => {
  const { domain, store, session } = setup(t);
  const summary = (content: string) =>
    domain.systemArtifact(session, "summary", {
      kind: "summary",
      name: "Session summary",
      content,
      mime: "text/markdown",
      revision: "a".repeat(40),
    });
  summary("First change");
  for (let i = 0; i < 120; i++)
    domain.systemArtifact(session, "checks", {
      kind: "test",
      name: "Checks",
      content: `Exit code: 0\nrun ${i}`,
      mime: "text/plain",
    });
  assert.equal(
    domain.view(session.id, "local-owner").summary?.content,
    "First change",
  );
  assert.equal(summary("Second change").version, 2);
  assert.equal(
    store.latestArtifact(session.id, "test", "Checks")?.version,
    120,
  );
  const job = domain.claim()!;
  assert.equal(job.summary?.content, "Second change");
  assert.equal(job.summary?.version, 2);
});

test("the view and turns keep the latest version of each named result, however many came after", (t) => {
  const { domain, store, session } = setup(t);
  const add = (
    kind: "plan" | "document" | "test" | "diff",
    name: string,
    content: string,
  ) =>
    domain.artifact(session, {
      kind,
      name,
      content,
      mime: "text/markdown",
      artifactId: store.latestArtifact(session.id, kind, name)?.artifactId,
    });
  const first = add("plan", "Plan", "First plan");
  for (const n of [1, 2]) add("document", "Notes", `Notes ${n}`);
  for (const name of ["photo.png", "photo.png"])
    domain.artifact(session, {
      kind: "attachment",
      name,
      content: "aGVsbG8=",
      mime: "image/png",
    });
  for (let i = 0; i < 120; i++) add("test", `Check ${i}`, "Exit code: 0");
  add("diff", "Current changes", "+ legacy diff");
  const second = add("plan", "Plan", "Second plan");
  const view = domain.view(session.id, "local-owner");
  assert.equal(view.artifacts.length, 100);
  assert.equal(view.artifacts.at(-1)?.id, second.id);
  assert.equal(view.artifacts.filter((a) => a.kind === "plan").length, 1);
  assert.equal(
    view.artifacts.some((a) => a.kind === "diff"),
    false,
  );
  assert.deepEqual(
    view.artifactIndex
      .filter((v) => v.kind === "plan")
      .map((v) => [v.id, v.version]),
    [
      [first.id, 1],
      [second.id, 2],
    ],
  );
  assert.equal(
    view.artifactIndex.some((v) => "content" in v),
    false,
  );
  const latest = store.latestArtifacts(session.id, 500);
  assert.deepEqual(
    latest.filter((a) => a.kind === "document").map((a) => a.content),
    ["Notes 2"],
  );
  assert.equal(latest.filter((a) => a.kind === "attachment").length, 2);
  const job = domain.claim()!;
  assert.equal(job.artifacts.at(-1)?.id, second.id);
});

test("project diagnostics report the newest executions and evidence, not the first ones", (t) => {
  const { domain, store, session, project } = setup(t);
  for (let i = 0; i < 520; i++)
    domain.artifact(session, {
      kind: "log",
      name: `Log ${i}`,
      content: `log ${i}`,
      mime: "text/plain",
    });
  const evidence = domain.diagnostics(project.id, "local-owner").evidence;
  assert.equal(evidence.length, 12);
  assert.equal(evidence.at(-1)?.content, "log 519");
  assert.equal(evidence[0].content, "log 508");
  assert.deepEqual(
    store
      .list("artifacts", { sessionId: session.id, limit: 3, newest: true })
      .map((a) => a.content),
    ["log 519", "log 518", "log 517"],
  );
});

test("startup logs and causal errors redact local owner sign-in links", () => {
  const input =
    "Preview failed. Sign in once with: http://session.localhost:41000/auth/local?key=fixture-private-owner-key\nMore context";
  const safe = redact(input);
  assert.ok(!safe.includes("fixture-private-owner-key"));
  assert.ok(!safe.includes("/auth/local?key="));
  assert.match(safe, /Preview failed/);
  assert.match(safe, /More context/);
});
test("a run paused by a provider limit resumes on the model configured since", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  const limited = {
    status: "paused",
    error: "Provider limit reached; resume after the limit resets",
    retryAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  finish(domain, review, limited);
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  const claude = {
    harness: "claude" as const,
    model: "opus",
    effort: "high" as const,
  };
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: claude,
  });
  domain.resume(session.id, "local-owner");
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.id, review.execution.id);
  assert.deepEqual(
    {
      harness: resumed.execution.harness,
      model: resumed.execution.model,
      retryAt: resumed.execution.retryAt,
    },
    { harness: "claude", model: "opus", retryAt: undefined },
  );

  // Turns follow the session's model; an unchanged model retries as before.
  finish(domain, resumed, rated({ L1: "Bug" }));
  const repair = domain.claim()!;
  finish(domain, repair, limited);
  domain.resume(session.id, "local-owner");
  const same = domain.claim()!;
  assert.equal(same.execution.id, repair.execution.id);
  assert.equal(same.execution.model, "test-model");
  finish(domain, same, limited);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    model: claude,
  });
  domain.resume(session.id, "local-owner");
  const moved = domain.claim()!;
  assert.equal(moved.execution.id, repair.execution.id);
  assert.equal(moved.execution.harness, "claude");

  // Pauses without a provider limit keep their model and native conversation.
  domain.interrupt(session.id, "local-owner");
  finish(domain, moved, { status: "paused" });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    model: model(),
  });
  domain.resume(session.id, "local-owner");
  assert.equal(domain.claim()!.execution.harness, "claude");
});
test("a provider limit retries at the reported quota reset, else after the backoff", (t) => {
  const { domain, store, session } = setup(t);
  const backoff = new Date(Date.now() + 3_600_000).toISOString(),
    reset = new Date(Date.now() + 3 * 3_600_000).toISOString(),
    later = new Date(Date.now() + 50 * 3_600_000).toISOString();
  const pause = () => {
    const job = domain.claim()!;
    finish(domain, job, { status: "paused", retryAt: backoff });
    const { retryAt } = store.require("executions", job.execution.id);
    domain.resume(session.id, "local-owner");
    return { retryAt };
  };
  assert.equal(pause().retryAt, backoff);
  store.put("quotas", {
    ...entity("codex"),
    provider: "codex",
    buckets: [
      {
        id: "codex",
        windows: [
          { usedPercent: 100, windowMinutes: 300, resetsAt: reset },
          { usedPercent: 40, windowMinutes: 10080, resetsAt: later },
        ],
      },
      // Another model's exhausted bucket does not hold this one.
      {
        id: "codex_other",
        name: "Other-Model",
        windows: [{ usedPercent: 100, windowMinutes: 10080, resetsAt: later }],
      },
    ],
  });
  assert.equal(pause().retryAt, reset);
  // A window that has already reset leaves the backoff.
  store.put("quotas", {
    ...store.require("quotas", "codex"),
    buckets: [
      {
        id: "codex",
        windows: [
          {
            usedPercent: 100,
            windowMinutes: 300,
            resetsAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      },
    ],
  });
  assert.equal(pause().retryAt, backoff);
});
test("a provider-reported reset sets the retry, unless the quota snapshot knows a later exhausted window", (t) => {
  const { domain, store, session } = setup(t);
  const start = Date.now(),
    at = (h: number) => new Date(start + h * 3_600_000).toISOString();
  const pause = (options: object) => {
    const job = domain.claim()!;
    finish(domain, job, {
      status: "paused",
      error: "Provider limit reached; resume after the limit resets",
      ...options,
    });
    const { status, retryAt } = store.require("executions", job.execution.id);
    assert.equal(status, "paused");
    assert.equal(store.require("sessions", session.id).status, "paused");
    domain.resume(session.id, "local-owner");
    return retryAt;
  };
  // The worker sends the reported reset as both retryAt and resetAt.
  assert.equal(pause({ retryAt: at(4), resetAt: at(4) }), at(4));
  store.put("quotas", {
    ...entity("codex"),
    provider: "codex",
    buckets: [
      {
        id: "codex",
        windows: [{ usedPercent: 100, windowMinutes: 300, resetsAt: at(2) }],
      },
    ],
  });
  // An earlier snapshot reset would only hit the limit again.
  assert.equal(pause({ retryAt: at(4), resetAt: at(4) }), at(4));
  // A later exhausted window in the snapshot holds the retry longer.
  assert.equal(pause({ retryAt: at(1), resetAt: at(1) }), at(2));
  // A reported reset that already passed falls back to the snapshot.
  assert.equal(pause({ retryAt: at(1), resetAt: at(-1) }), at(2));
});
test("a run paused by a provider limit resumes by itself once the limit resets", (t) => {
  const { domain, store, session } = setup(t);
  const past = new Date(Date.now() - 60_000).toISOString(),
    future = new Date(Date.now() + 3_600_000).toISOString();
  const job = domain.claim()!;
  finish(domain, job, { status: "paused", retryAt: future });
  assert.equal(domain.claim(), null);
  store.put("executions", {
    ...store.require("executions", job.execution.id),
    retryAt: past,
  });
  // Manual control holds it like any other paused work.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: "owner",
  });
  assert.equal(domain.claim(), null);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: null,
  });
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.id, job.execution.id);
  assert.equal(resumed.execution.retryAt, undefined);

  // Later work supersedes a limited turn, which then never restarts.
  finish(domain, resumed, { status: "paused", retryAt: past });
  domain.message(session.id, "local-owner", {
    content: "Try something else",
    attachments: [],
    requestId: "later",
  });
  finish(domain, domain.claim()!);
  domain.interrupt(session.id, "local-owner");
  assert.equal(domain.claim(), null);
  assert.equal(store.require("executions", job.execution.id).status, "paused");

  // A delivery's limited step continues its delivery.
  const d = domain.requestDelivery(session.id, "local-owner");
  const review = domain.claim()!;
  finish(domain, review, { status: "paused", retryAt: past });
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(domain.claim()!.execution.id, review.execution.id);
  assert.equal(store.require("deliveries", d.id).status, "reviewing");
});
test("token usage adds up over attempts and appears in diagnostics with title usage", (t) => {
  const { domain, store, session, project } = setup(t);
  try {
    const run = {
      input: 100,
      cacheRead: 900,
      cacheWrite: 50,
      output: 20,
      reasoning: 5,
      calls: 2,
      peakContext: 600,
      opening: { prompt: 500, cacheRead: 0 },
    };
    const context = {
      bytes: 9000,
      promptBytes: 4000,
      resumed: false,
      messages: 1,
      artifacts: 0,
    };
    domain.generatedTitle(session.id, "Options", {
      input: 180,
      cacheRead: 0,
      cacheWrite: 0,
      output: 6,
      reasoning: 0,
    });
    const first = domain.claim()!;
    finish(domain, first, {
      status: "paused",
      error: "Provider limit reached",
      usage: run,
      context,
    });
    domain.resume(session.id, "local-owner");
    const retry = domain.claim()!;
    assert.equal(retry.execution.id, first.execution.id);
    finish(domain, retry, {
      usage: { ...run, peakContext: 800, opening: undefined },
      context: { ...context, resumed: true },
    });
    const e = domain.view(session.id, "local-owner").executions.at(-1)!;
    assert.deepEqual(e.usage, {
      ...run,
      input: 200,
      cacheRead: 1800,
      cacheWrite: 100,
      output: 40,
      reasoning: 10,
      calls: 4,
      peakContext: 800,
    });
    assert.equal(e.context?.resumed, true);
    const usage = domain.sessionDiagnostics(session.id, "local-owner").usage;
    assert.deepEqual(usage, [
      {
        sessionId: session.id,
        executionKind: "turn",
        model: "test-model",
        executions: 1,
        input: 200,
        cacheRead: 1800,
        cacheWrite: 100,
        output: 40,
        reasoning: 10,
        calls: 4,
        peakContext: 800,
        freshConversations: 0,
      },
      {
        sessionId: session.id,
        executionKind: "title",
        input: 180,
        cacheRead: 0,
        cacheWrite: 0,
        output: 6,
        reasoning: 0,
      },
    ]);
    assert.deepEqual(domain.usage(project.id), usage);
  } finally {
    store.close();
  }
});

test("trusted evidence streams survive title changes without absorbing same-title agent artifacts", (t) => {
  const { domain, session, store } = setup(t);
  const content = {
    kind: "test" as const,
    name: "Initial checks",
    content: "Exit code: 1",
    mime: "text/plain",
  };
  const first = domain.systemArtifact(session, "configured-checks", content);
  const agent = domain.artifact(session, content);
  const second = domain.systemArtifact(session, "configured-checks", {
    ...content,
    name: "Renamed checks",
    content: "Exit code: 0",
  });
  assert.equal(second.artifactId, first.artifactId);
  assert.equal(second.version, 2);
  assert.notEqual(agent.artifactId, first.artifactId);
  assert.equal(store.latestArtifacts(session.id).length, 2);
  assert.equal(store.require("artifacts", first.id).content, "Exit code: 1");
  store.close();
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

test("each project session snapshots its review model and runs independent reviews on it", (t) => {
  const { domain, store, project, session } = setup(t);
  const initialReview = store.require("settings", "settings").review;
  assert.deepEqual(session.reviewModel, initialReview);

  // Changing Settings later does not change an existing session's review model.
  const other = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "medium" as const,
  };
  store.put("settings", {
    ...store.require("settings", "settings"),
    review: other,
  });
  finish(domain, domain.claim()!);
  domain.message(session.id, "local-owner", {
    content: "Review this change independently.",
    attachments: [],
    intent: "review",
    requestId: "review-initial",
  });
  const firstReview = domain.claim()!;
  assert.equal(firstReview.execution.kind, "review");
  assert.equal(firstReview.execution.harness, initialReview.harness);
  assert.equal(firstReview.execution.model, initialReview.model);
  finish(domain, firstReview, {
    review: { passed: true, findings: [], items: [] },
  });

  // Updating the session's reviewModel changes subsequent reviews on that session.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: other,
  });
  domain.requestDelivery(session.id, "local-owner");
  const deliveryReview = domain.claim()!;
  assert.equal(deliveryReview.execution.kind, "review");
  assert.equal(deliveryReview.execution.harness, other.harness);
  assert.equal(deliveryReview.execution.model, other.model);
  assert.equal(deliveryReview.execution.effort, other.effort);

  // A new session can pick an explicit reviewModel; Workspace sessions omit and reject it.
  const explicit = {
    harness: "antigravity" as const,
    model: "gemini-pro-orchestrator-neon",
  };
  const custom = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Check custom review model",
    reviewModel: explicit,
    requestId: "custom-review-session",
  });
  assert.deepEqual(custom.reviewModel, explicit);
  const workspace = domain.workspace("local-owner");
  const wsSession = domain.createSession("local-owner", {
    projectId: workspace.id,
    prompt: "Workspace turn",
    requestId: "ws-no-review",
  });
  assert.equal(wsSession.reviewModel, undefined);
  assert.throws(
    () =>
      domain.createSession("local-owner", {
        projectId: workspace.id,
        prompt: "Workspace turn with reviewModel",
        reviewModel: other,
        requestId: "ws-bad-review",
      }),
    /Workspace sessions do not run independent reviews/,
  );
});

test("review provider chosen before its catalog loads waits within that provider and persists once resolved", (t) => {
  const { domain, store, project, session } = setup(t);
  finish(domain, domain.claim()!);

  // Global Settings review uses Codex; Antigravity has no catalog/model yet.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
    review: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });

  // Queueing a review stays on Antigravity (empty model) and stays queued rather
  // than falling back to Codex or a later Settings review provider.
  domain.message(session.id, "local-owner", {
    content: "Review on Antigravity once ready.",
    attachments: [],
    intent: "review",
    requestId: "review-awaiting-catalog",
  });
  assert.equal(domain.claim(), null);

  store.put("settings", {
    ...store.require("settings", "settings"),
    review: { harness: "claude", model: "claude-opus-4-6", effort: "high" },
  });
  assert.equal(domain.claim(), null);

  // Once Antigravity's catalog arrives, the queued review claims on Antigravity
  // and persists the resolved choice on the session.
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.5.28",
    checkedAt: new Date().toISOString(),
    models: [
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
      {
        id: "gemini-4-flash",
        name: "Gemini 4 Flash",
        efforts: ["low", "medium"],
      },
    ],
  });
  domain.applyCatalogDefaults();
  const claimed = domain.claim()!;
  assert.equal(claimed.execution.kind, "review");
  assert.equal(claimed.execution.harness, "antigravity");
  assert.equal(claimed.execution.model, "gemini-4-neon");
  assert.equal(claimed.execution.effort, "high");
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
  });
  finish(domain, claimed, {
    review: { passed: true, findings: [], items: [] },
  });

  // Later Settings changes to Antigravity or global review do not move this session.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
    review: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  domain.message(session.id, "local-owner", {
    content: "Second review keeps resolved model.",
    attachments: [],
    intent: "review",
    requestId: "review-persisted",
  });
  const second = domain.claim()!;
  assert.equal(second.execution.harness, "antigravity");
  assert.equal(second.execution.model, "gemini-4-neon");
  finish(domain, second, {
    review: { passed: true, findings: [], items: [] },
  });

  // Enqueueing when the provider already has a default resolves and persists immediately.
  const ready = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Check enqueue resolution",
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
    requestId: "enqueue-resolve-session",
  });
  finish(domain, domain.claim()!);
  domain.message(ready.id, "local-owner", {
    content: "Review with already-loaded provider default.",
    attachments: [],
    intent: "review",
    requestId: "review-enqueue-resolve",
  });
  assert.deepEqual(store.require("sessions", ready.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-flash",
    effort: "medium",
  });
  const third = domain.claim()!;
  assert.equal(third.execution.harness, "antigravity");
  assert.equal(third.execution.model, "gemini-4-flash");
  finish(domain, third, {
    review: { passed: true, findings: [], items: [] },
  });

  // Rate-limited review requeued after switching to an unloaded provider also waits
  // within that provider instead of re-running on the old or Settings provider.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      claude: { harness: "claude", model: "", effort: "high" },
    },
  });
  store.put("sessions", {
    ...store.require("sessions", ready.id),
    reviewModel: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  domain.message(ready.id, "local-owner", {
    content: "Review that hits a limit.",
    attachments: [],
    intent: "review",
    requestId: "review-rate-limit",
  });
  const limited = domain.claim()!;
  finish(domain, limited, {
    status: "paused",
    retryAt: new Date(Date.now() - 1000).toISOString(),
  });
  store.put("sessions", {
    ...store.require("sessions", ready.id),
    reviewModel: { harness: "claude", model: "", effort: "high" },
  });
  assert.equal(domain.claim(), null);
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      claude: { harness: "claude", model: "claude-opus-4-6", effort: "high" },
    },
  });
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.harness, "claude");
  assert.equal(resumed.execution.model, "claude-opus-4-6");
  assert.deepEqual(store.require("sessions", ready.id).reviewModel, {
    harness: "claude",
    model: "claude-opus-4-6",
    effort: "high",
  });
});

test("draft PR, retry, and resume preserve resolved reviewModel, keep coding resume on base behavior, and avoid stale claim overwrite", (t) => {
  const { domain, store, project, session } = setup(t);
  finish(domain, domain.claim()!);

  // Configure Antigravity with a loaded default and Codex with an explicit model.
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.5.28",
    checkedAt: new Date().toISOString(),
    models: [
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
      {
        id: "gemini-4-flash",
        name: "Gemini 4 Flash",
        efforts: ["low", "medium"],
      },
    ],
  });
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    },
  });

  // F1 (requestDelivery): draft PR with provider-only reviewModel preserves the resolved
  // model across touch(s) at the end of requestDelivery.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  const d = domain.requestDelivery(session.id, "local-owner");
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
  });
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
  });
  spendAutomaticRetry(store, d.id);
  const firstDeliveryReview = domain.claim()!;
  assert.equal(firstDeliveryReview.execution.harness, "antigravity");
  assert.equal(firstDeliveryReview.execution.model, "gemini-4-neon");
  // Fail the review so the delivery becomes blocked for retryDeliveryReview, then test F1 on retry.
  finish(domain, firstDeliveryReview, { status: "failed", error: "Crashed" });
  assert.equal(store.require("deliveries", d.id).status, "blocked");

  // F1 (retryDeliveryReview): retrying the blocked draft PR with a provider-only reviewModel
  // persists the resolved model on the session without touch(s) overwriting it.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  domain.retryDeliveryReview(session.id, "local-owner", "retry-preserve");
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-flash",
    effort: "medium",
  });
  const retriedReview = domain.claim()!;
  assert.equal(retriedReview.execution.model, "gemini-4-flash");
  finish(domain, retriedReview, {
    review: { passed: true, findings: [], items: [] },
    pr: { number: 42, url: "https://github.com/org/repo/pull/42" },
  });

  // F1 (resumeLimited, resume, releaseControl): rate-limited review switched to a
  // provider-only reviewModel preserves the resolved choice across session status updates.
  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const checkResumePersistence = (
    name: string,
    expectedModel: string,
    trigger: (s: ReturnType<typeof domain.createSession>) => void,
  ) => {
    const s = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: `Check ${name}`,
      reviewModel: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
      requestId: `session-${name}`,
    });
    finish(domain, domain.claim()!);
    domain.message(s.id, "local-owner", {
      content: "Review before limit.",
      attachments: [],
      intent: "review",
      requestId: `rev-${name}`,
    });
    const job = domain.claim()!;
    finish(domain, job, {
      status: "paused",
      retryAt: name === "resumeLimited" ? past : future,
    });
    store.put("settings", {
      ...store.require("settings", "settings"),
      providers: {
        ...store.require("settings", "settings").providers,
        antigravity: {
          harness: "antigravity",
          model: expectedModel,
          effort: "medium",
        },
      },
    });
    store.put("sessions", {
      ...store.require("sessions", s.id),
      reviewModel: { harness: "antigravity", model: "", effort: "high" },
    });
    trigger(s);
    assert.deepEqual(
      store.require("sessions", s.id).reviewModel,
      {
        harness: "antigravity",
        model: expectedModel,
        effort: "medium",
      },
      name,
    );
    finish(domain, domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
  };
  checkResumePersistence("resumeLimited", "gemini-4-neon", () => {
    domain.resumeLimited();
  });
  checkResumePersistence("resume", "gemini-4-flash", (s) => {
    domain.resume(s.id, "local-owner");
  });
  checkResumePersistence("releaseControl", "gemini-4-neon", (s) => {
    domain.interrupt(s.id, "local-owner", true);
    store.put("executions", {
      ...store.all("executions", { sessionId: s.id }).at(-1)!,
      retryAt: past,
    });
    domain.releaseControl(s.id, "local-owner");
  });

  // F5: A rate-limited coding turn paused on Codex stays on Codex when session.model
  // switches to a provider whose model ID is still empty, rather than getting stuck queued.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      claude: { harness: "claude", model: "", effort: "high" },
    },
  });
  const coding = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Coding turn hits limit",
    model: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
    requestId: "coding-rate-limit",
  });
  const limitedCoding = domain.claim()!;
  finish(domain, limitedCoding, { status: "paused", retryAt: past });
  store.put("sessions", {
    ...store.require("sessions", coding.id),
    model: { harness: "claude", model: "", effort: "high" },
  });
  const resumedCoding = domain.claim()!;
  assert.equal(resumedCoding.execution.id, limitedCoding.execution.id);
  assert.equal(resumedCoding.execution.harness, "codex");
  assert.equal(resumedCoding.execution.model, "gpt-6.2-sol");
  finish(domain, resumedCoding);

  // F6: Claiming an older queued review with a concrete model ID never overwrites
  // a newer provider-only reviewModel selection for the same provider.
  const newer = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Hold queue while selecting provider",
    reviewModel: {
      harness: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    },
    requestId: "f6-session",
  });
  // Take manual control so the queued review waits behind handoff while reviewModel updates.
  const activeTurn = domain.claim()!;
  domain.message(newer.id, "local-owner", {
    content: "Older review queued on Neon.",
    attachments: [],
    intent: "review",
    requestId: "f6-older-review",
  });
  finish(domain, activeTurn);
  domain.interrupt(newer.id, "local-owner", true);
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
  });
  store.put("sessions", {
    ...store.require("sessions", newer.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  domain.releaseControl(newer.id, "local-owner");
  const olderClaimed = domain.claim()!;
  assert.equal(olderClaimed.execution.model, "gemini-4-neon");
  assert.deepEqual(store.require("sessions", newer.id).reviewModel, {
    harness: "antigravity",
    model: "",
    effort: "high",
  });
  finish(domain, olderClaimed, {
    review: { passed: true, findings: [], items: [] },
  });
  domain.message(newer.id, "local-owner", {
    content: "Newer review resolves owner's provider-only choice.",
    attachments: [],
    intent: "review",
    requestId: "f6-newer-review",
  });
  const newerClaimed = domain.claim()!;
  assert.equal(newerClaimed.execution.model, "gemini-4-flash");
  assert.deepEqual(store.require("sessions", newer.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-flash",
    effort: "medium",
  });
  finish(domain, newerClaimed, {
    review: { passed: true, findings: [], items: [] },
  });
});

test("queued empty-model reviews resolve from current session reviewModel without shifting on Settings changes or blocking behind unavailable providers", (t) => {
  const { domain, store, project, session } = setup(t);
  finish(domain, domain.claim()!);

  // Case A: Two reviews queued before the catalog arrives resolve consistently to the
  // session's persisted model even if Settings changes before the second review claims.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
    review: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  domain.message(session.id, "local-owner", {
    content: "First review queued before catalog.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-a-1",
  });
  domain.message(session.id, "local-owner", {
    content: "Second review queued before catalog.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-a-2",
  });
  assert.equal(domain.claim(), null);

  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    },
  });
  const firstClaim = domain.claim()!;
  assert.equal(firstClaim.execution.harness, "antigravity");
  assert.equal(firstClaim.execution.model, "gemini-4-neon");
  // No catalog confirms the effort yet, so only the session keeps it.
  assert.equal(firstClaim.execution.effort, undefined);
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
  });
  finish(domain, firstClaim, {
    review: { passed: true, findings: [], items: [] },
  });

  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
  });
  const secondClaim = domain.claim()!;
  assert.equal(secondClaim.execution.harness, "antigravity");
  assert.equal(secondClaim.execution.model, "gemini-4-neon");
  assert.equal(secondClaim.execution.effort, undefined);
  finish(domain, secondClaim, {
    review: { passed: true, findings: [], items: [] },
  });

  // Case B: An unavailable provider with an empty model ID stops holding the queue once
  // the owner updates session.reviewModel to a working provider/model.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
  });
  const blocked = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Switch away from unavailable review provider",
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
    requestId: "f7-case-b-session",
  });
  finish(domain, domain.claim()!);
  domain.message(blocked.id, "local-owner", {
    content: "First review queued on unavailable provider.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-b-1",
  });
  assert.equal(domain.claim(), null);

  const chosen = {
    harness: "codex" as const,
    model: "gpt-6.2-sol",
    effort: "high" as const,
  };
  store.put("sessions", {
    ...store.require("sessions", blocked.id),
    reviewModel: chosen,
  });
  domain.message(blocked.id, "local-owner", {
    content: "Second review queued after selecting Codex.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-b-2",
  });
  const unblockedFirst = domain.claim()!;
  assert.equal(unblockedFirst.execution.harness, "codex");
  assert.equal(unblockedFirst.execution.model, "gpt-6.2-sol");
  assert.equal(unblockedFirst.execution.effort, "high");
  finish(domain, unblockedFirst, {
    review: { passed: true, findings: [], items: [] },
  });
  const unblockedSecond = domain.claim()!;
  assert.equal(unblockedSecond.execution.harness, "codex");
  assert.equal(unblockedSecond.execution.model, "gpt-6.2-sol");
  assert.equal(unblockedSecond.execution.effort, "high");
  finish(domain, unblockedSecond, {
    review: { passed: true, findings: [], items: [] },
  });
});

test("sessionDiagnostics scopes executions, evidence, usage, environment and worker resources to the target session", (t) => {
  const { store, domain, project, session } = setup(t);
  const other = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Noisy sibling session",
    requestId: "noisy-sibling",
  });
  domain.reportWorker({
    id: "worker",
    status: "ready",
    resources: {
      checkedAt: new Date().toISOString(),
      host: { cpus: 4, load: [0, 0, 0] },
      sessions: [
        { sessionId: session.id, cpuPercent: 1 },
        { sessionId: other.id, cpuPercent: 99 },
      ],
    },
  });
  // Give the target session one execution (with usage) and one log + screenshot.
  const first = domain.claim()!;
  assert.equal(first.session.id, session.id);
  finish(domain, first, {
    usage: {
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 5,
      reasoning: 0,
    },
  });
  domain.artifact(session, {
    kind: "log",
    name: "Target log",
    content: "target-evidence",
    mime: "text/plain",
  });
  const shot = domain.artifact(session, {
    kind: "screenshot",
    name: "Target shot",
    content: Buffer.from("secret-image-bytes").toString("base64"),
    mime: "image/png",
  });
  // Flood the sibling session with >30 executions and >12 evidence artifacts.
  for (let i = 0; i < 35; i++)
    store.put("executions", {
      ...entity(`other-exec-${i}`),
      projectId: project.id,
      sessionId: other.id,
      messageId: `msg-${i}`,
      harness: "codex",
      model: "gpt",
      status: "succeeded",
      kind: "turn",
      editable: false,
      attempt: 1,
      progress: `other-${i}`,
      usage: {
        input: 100,
        cacheRead: 0,
        cacheWrite: 0,
        output: 50,
        reasoning: 0,
      },
    });
  for (let i = 0; i < 15; i++)
    domain.artifact(other, {
      kind: "log",
      name: `Noisy ${i}`,
      content: `noisy-${i}`,
      mime: "text/plain",
    });

  const diag = domain.sessionDiagnostics(session.id, "local-owner");
  assert.deepEqual(
    diag.sessions.map((s) => s.id),
    [session.id],
  );
  assert.deepEqual(
    diag.environments.map((e) => e.id),
    [session.id],
  );
  assert.deepEqual(
    diag.executions.map((e) => e.sessionId),
    [session.id],
  );
  assert.deepEqual(
    diag.usage.map((u) => u.sessionId),
    [session.id],
  );
  assert.deepEqual(
    diag.evidence.map((e) => e.sessionId),
    [session.id, session.id],
  );
  assert.equal(diag.evidence.find((e) => e.id === shot.id)?.content, "");
  assert.deepEqual(
    (
      diag.worker.resources as { sessions: { sessionId: string }[] }
    ).sessions.map((r) => r.sessionId),
    [session.id],
  );
});
