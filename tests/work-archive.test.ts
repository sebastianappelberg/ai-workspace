import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, entity } from "../server/store.ts";
import { seed } from "../server/seed.ts";
import { projectDiagnostics } from "../server/diagnostics.ts";
import {
  archiveWork,
  claimRun,
  createWorkItem,
  enqueue,
  validateScope,
  workAction,
} from "../server/workflow.ts";
import { archiveProblem } from "../shared/work-archive.ts";
import type { Run } from "../shared/types.ts";

function setup() {
  const store = new Store();
  seed(store);
  const settings = store.require("settings", "settings");
  for (const role of Object.values(settings.roles)) role.model = "test-model";
  store.put("settings", settings);
  return store;
}
function addRun(store: Store, fields: Partial<Run>) {
  return store.put("runs", {
    ...entity(),
    projectId: "workspace",
    workItemId: "first-improvement",
    role: "planning",
    harness: "codex",
    model: "test-model",
    effort: "high",
    status: "queued",
    attempt: 1,
    checkpoint: "",
    output: "",
    ...fields,
  });
}

test("an untouched queued implementation can be archived and never claimed", () => {
  const store = setup();
  try {
    const work = store.put("workItems", {
      ...store.require("workItems", "first-improvement"),
      planApprovedAt: new Date().toISOString(),
      plan: "Approved plan",
    });
    const run = enqueue(store, "implementation", work);
    assert.equal(store.require("workItems", work.id).status, "implementing");
    const archived = archiveWork(store, work.id);
    assert.ok(archived.archivedAt);
    assert.equal(archiveWork(store, work.id).archivedAt, archived.archivedAt);
    assert.equal(claimRun(store), null);
    assert.equal(store.require("runs", run.id).status, "queued");
    assert.throws(() => workAction(store, work.id, "resume"), /read-only/);
  } finally {
    store.close();
  }
});

test("acknowledged plan review findings do not block archiving before implementation starts", () => {
  const store = setup();
  try {
    const review = addRun(store, {
      role: "plan_review",
      status: "succeeded",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      reviewPassed: false,
      output: JSON.stringify({
        passed: false,
        findings: ["Name the test files"],
        summary: "Minor gap.",
      }),
    });
    store.put("workItems", {
      ...store.require("workItems", "first-improvement"),
      status: "awaiting_approval",
      plan: "Approved plan",
      planReviewRunId: review.id,
    });
    workAction(store, "first-improvement", "approve", undefined, {
      acknowledgeFindings: true,
    });
    const approved = store.require("workItems", "first-improvement");
    const implementation = store
      .list("runs")
      .find(
        (run) =>
          run.workItemId === approved.id && run.role === "implementation",
      );
    assert.ok(approved.findingsAcknowledgedAt);
    assert.match(approved.feedback!, /Name the test files/);
    assert.equal(implementation?.status, "queued");
    assert.equal(implementation?.startedAt, undefined);
    assert.equal(
      archiveProblem(approved, store.list("runs"), store.list("workItems")),
      undefined,
    );
    assert.ok(archiveWork(store, approved.id).archivedAt);
    assert.equal(claimRun(store), null);
    assert.match(
      store.require("workItems", approved.id).feedback!,
      /Name the test files/,
    );
  } finally {
    store.close();
  }
});

test("planning history and source attention are retained while attention resolves", () => {
  const store = setup();
  try {
    const work = store.require("workItems", "first-improvement");
    const chat = store.put("conversations", {
      ...entity(),
      projectId: work.projectId,
      title: work.title,
      workItemId: work.id,
    });
    store.put("workItems", {
      ...work,
      conversationId: chat.id,
      plan: "Keep this plan",
    });
    const run = addRun(store, {
      workItemId: undefined,
      conversationId: chat.id,
      status: "succeeded",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: "Review evidence",
    });
    const attention = store.put("attention", {
      ...entity(),
      projectId: work.projectId,
      kind: "reply",
      subjectId: chat.id,
      title: "Reply",
      detail: "Review",
    });
    const unrelated = store.put("attention", {
      ...entity(),
      projectId: work.projectId,
      kind: "run",
      subjectId: "other",
      title: "Other",
      detail: "Keep",
    });
    archiveWork(store, work.id);
    assert.equal(store.require("workItems", work.id).plan, "Keep this plan");
    assert.equal(store.require("runs", run.id).output, "Review evidence");
    assert.ok(store.require("attention", attention.id).resolvedAt);
    assert.equal(
      store.require("attention", unrelated.id).resolvedAt,
      undefined,
    );
  } finally {
    store.close();
  }
});

test("running, claimed, interrupted and delivered histories block archive without writes", () => {
  for (const fields of [
    { status: "running", startedAt: new Date().toISOString() },
    {
      role: "implementation",
      status: "paused",
      startedAt: new Date().toISOString(),
    },
    {
      role: "implementation",
      status: "failed",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    },
    { role: "planning", status: "queued", startedAt: new Date().toISOString() },
    { role: "planning", status: "paused", stopReason: "interrupted" },
    {
      role: "delivery",
      status: "succeeded",
      finishedAt: new Date().toISOString(),
    },
  ] as Partial<Run>[]) {
    const store = setup();
    try {
      addRun(store, fields);
      const before = store.require("workItems", "first-improvement");
      assert.ok(
        archiveProblem(before, store.list("runs"), store.list("workItems")),
      );
      assert.throws(() => archiveWork(store, before.id));
      assert.equal(store.require("workItems", before.id).archivedAt, undefined);
    } finally {
      store.close();
    }
  }
});

test("dependent active work blocks archive, and archived work cannot be selected as a dependency", () => {
  const store = setup();
  try {
    const target = store.require("workItems", "first-improvement");
    const dependent = store.put("workItems", {
      ...target,
      ...entity("dependent"),
      title: "Needs original",
      dependsOn: [target.id],
    });
    assert.match(
      archiveProblem(target, store.list("runs"), store.list("workItems"))!,
      /Needs original/,
    );
    assert.throws(() => archiveWork(store, target.id), /Needs original/);
    store.put("workItems", {
      ...dependent,
      archivedAt: new Date().toISOString(),
    });
    archiveWork(store, target.id);
    const fresh = { ...target, ...entity("fresh"), dependsOn: [target.id] };
    assert.throws(() => validateScope(store, fresh), /Archived work/);
  } finally {
    store.close();
  }
});

test("archived unstarted paused runs release their repository lock", () => {
  const store = setup();
  try {
    store.put("repositories", {
      ...entity("repo"),
      projectId: "workspace",
      name: "Workspace",
      path: "/selected/repo",
      remote: "https://github.com/example/workspace",
      defaultBranch: "main",
      setupStatus: "ready",
    });
    const original = store.put("workItems", {
      ...store.require("workItems", "first-improvement"),
      repositoryId: "repo",
    });
    const paused = addRun(store, {
      role: "planning",
      status: "paused",
      retryAt: new Date(0).toISOString(),
    });
    archiveWork(store, original.id);
    const next = store.put("workItems", {
      ...original,
      ...entity("next"),
      title: "Next work",
      repositoryId: "repo",
      conversationId: undefined,
      dependsOn: [],
    });
    enqueue(store, "planning", next);
    assert.equal(claimRun(store)?.run.workItemId, next.id);
    assert.equal(store.require("runs", paused.id).status, "paused");
  } finally {
    store.close();
  }
});

test("a claimed planning run blocks archive before the worker responds", () => {
  const store = setup();
  try {
    const work = store.require("workItems", "first-improvement");
    enqueue(store, "planning", work);
    const claimed = claimRun(store);
    assert.ok(claimed?.run.startedAt);
    assert.throws(() => archiveWork(store, work.id), /running agent/);
    assert.equal(store.require("workItems", work.id).archivedAt, undefined);
  } finally {
    store.close();
  }
});

test("legacy implementing status without an untouched implementation run requires reconciliation", () => {
  const store = setup();
  try {
    const work = store.put("workItems", {
      ...store.require("workItems", "first-improvement"),
      status: "implementing",
    });
    assert.throws(() => archiveWork(store, work.id), /reconciliation/);
  } finally {
    store.close();
  }
});

test("archive marker survives reopen and an archived fix does not absorb a new source fix", () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-archive-"));
  let store = new Store(join(dir, "workspace.db"));
  try {
    seed(store);
    const attention = store.put("attention", {
      ...entity(),
      projectId: "workspace",
      kind: "run",
      subjectId: "failure",
      title: "Failed setup",
      detail: "The setup failed",
    });
    const first = createWorkItem(store, {
      projectId: "workspace",
      sources: [{ kind: "attention", id: attention.id }],
    });
    archiveWork(store, first.workItem.id);
    store.close();
    store = new Store(join(dir, "workspace.db"));
    assert.ok(store.require("workItems", first.workItem.id).archivedAt);
    const second = createWorkItem(store, {
      projectId: "workspace",
      sources: [{ kind: "attention", id: attention.id }],
    });
    assert.equal(second.created, true);
    assert.notEqual(second.workItem.id, first.workItem.id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archived failures leave default diagnostics but stay available by selected run", () => {
  const store = setup();
  try {
    const run = addRun(store, {
      status: "failed",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      output: "Planning failed",
    });
    archiveWork(store, "first-improvement");
    const normal = projectDiagnostics(store, "workspace");
    assert.equal(
      normal.failedRuns.some((item) => item.id === run.id),
      false,
    );
    const historical = projectDiagnostics(store, "workspace", run.id);
    assert.ok(historical.selectedRun?.archivedAt);
    assert.equal(historical.selectedRun?.output, "Planning failed");
  } finally {
    store.close();
  }
});
