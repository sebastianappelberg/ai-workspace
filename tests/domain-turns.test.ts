import test from "node:test";
import assert from "node:assert/strict";
import { inferIntent, DomainError } from "../server/domain.ts";
import { finish, setup } from "./domain-fixture.ts";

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
