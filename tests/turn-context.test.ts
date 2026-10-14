import test from "node:test";
import assert from "node:assert/strict";
import {
  contextFor,
  promptFor,
  turnCommitMessage,
  shouldRunFullTests,
} from "../server/turn-context.ts";
import type { Job } from "../shared/types.ts";
const job = (): Job =>
  ({
    environment: {} as Job["environment"],
    execution: {
      id: "execution",
      kind: "turn",
      editable: true,
      messageId: "new",
    },
    session: {
      id: "session",
      title: "Add filter",
      contextDocumentIds: ["doc"],
      readOnly: false,
    },
    project: {
      id: "project",
      name: "Project",
      instructions: "Keep scope",
      documents: [{ id: "doc", version: 2, content: "Current instructions" }],
    },
    messages: [
      { id: "old", role: "user", content: "Previous request", attachments: [] },
      {
        id: "new",
        role: "user",
        content: 'Rename "Online only" to "Online"',
        attachments: [],
      },
    ],
    artifacts: [
      {
        id: "old-notes",
        kind: "document",
        name: "Notes",
        content: "Old notes",
      },
      {
        id: "new-notes",
        kind: "document",
        name: "Notes",
        content: "Current notes",
      },
    ],
  }) as unknown as Job;
test("resumed turns receive new conversation and artifacts, with current instructions and environment; recovery receives full history", () => {
  const j = job(),
    diagnostics = {
      evidence: [{ content: "Duplicate large artifact" }],
      executions: [],
      environments: [],
    };
  const resumed = contextFor(
    j,
    diagnostics,
    { revision: "current" },
    { messageIds: ["old"], artifactIds: ["old-notes"] },
  );
  assert.deepEqual(
    resumed.messages.map((m) => m.id),
    ["new"],
  );
  assert.deepEqual(
    resumed.artifacts.map((a) => a.id),
    ["new-notes"],
  );
  assert.equal(resumed.project.documents[0].version, 2);
  assert.equal(resumed.continuation, true);
  assert.equal("history" in resumed, false);
  assert.equal("evidence" in resumed.diagnostics, false);
  const recovered = contextFor(j, diagnostics, { revision: "current" });
  assert.deepEqual(
    recovered.messages.map((m) => m.id),
    ["old", "new"],
  );
  assert.equal(recovered.continuation, false);
  assert.deepEqual(
    recovered.artifacts.map((a) => a.id),
    ["new-notes"],
  );
});
test("small changes need no generated plan or automatic full suite; requested repairs retain validation", () => {
  const j = job();
  assert.match(promptFor(j), /Do not create a plan document/);
  assert.match(promptFor(j), /run a targeted check/);
  assert.equal(shouldRunFullTests(j, true, { test: "expensive suite" }), false);
  assert.equal(
    shouldRunFullTests(j, true, { test: "suite", testOnTurn: true }),
    true,
  );
  assert.equal(
    shouldRunFullTests(j, false, { test: "suite", testOnTurn: true }),
    false,
  );
  j.execution.kind = "repair";
  assert.equal(shouldRunFullTests(j, true, { test: "suite" }), true);
  assert.equal(shouldRunFullTests(j, false, { test: "suite" }), false);
});
test("commit subjects describe the request and PR reviews produce reusable summaries without another invocation", () => {
  const j = job();
  assert.equal(turnCommitMessage(j), 'Rename "Online only" to "Online"');
  j.messages[1].content =
    "I would like to add an online filter\nLong explanation";
  assert.equal(turnCommitMessage(j), "Add an online filter");
  j.messages[1].content =
    "I want to be able to set the default session model in the global settings.";
  assert.equal(
    turnCommitMessage(j),
    "Set the default session model in the global settings",
  );
  assert.match(promptFor(j), /operation commit_message/);
  j.execution.kind = "repair";
  assert.equal(turnCommitMessage(j), "Fix review findings");
  j.execution.kind = "review";
  assert.match(promptFor(j), /self-contained/);
  assert.match(promptFor(j), /"validation"/);
});
test("the running change summary is always in context and only writable turns are asked to update it", () => {
  const j = job();
  j.artifacts.push({
    id: "summary-2",
    kind: "summary",
    name: "Session summary",
    content: "Added an online filter",
  } as Job["artifacts"][number]);
  j.summary = {
    id: "summary-2",
    kind: "summary",
    name: "Session summary",
    content: "Added an online filter",
    revision: "abc",
    version: 2,
    createdAt: "2026-10-08T00:00:00.000Z",
  } as Job["summary"];
  const diagnostics = { executions: [], environments: [] };
  for (const previous of [
    undefined,
    { messageIds: ["old"], artifactIds: ["summary-2"] },
  ]) {
    const context = contextFor(j, diagnostics, {}, previous);
    assert.deepEqual(context.summary, {
      content: "Added an online filter",
      revision: "abc",
      version: 2,
      updatedAt: "2026-10-08T00:00:00.000Z",
    });
    assert.equal(
      context.artifacts.some((a) => a.kind === "summary"),
      false,
    );
  }
  assert.match(promptFor(j), /operation summary/);
  j.execution.editable = false;
  assert.doesNotMatch(promptFor(j), /operation summary/);
  j.execution.kind = "review";
  assert.doesNotMatch(promptFor(j), /operation summary/);
});
test("the session plan is always complete in context, and recently updated results are never crowded out", () => {
  const j = job();
  const artifact = (id: string, kind: string, name: string, content = id) =>
    ({ id, kind, name, content }) as Job["artifacts"][number];
  j.artifacts = [
    artifact("plan-1", "plan", "Plan"),
    ...Array.from({ length: 15 }, (_, i) =>
      artifact(`check-${i}`, "test", `Check ${i}`),
    ),
    artifact("legacy-diff", "diff", "Current changes"),
    artifact("notes-1", "document", "Notes"),
    artifact("notes-2", "document", "Notes", "x".repeat(30_000)),
  ];
  j.plan = {
    ...artifact("plan-2", "plan", "Plan", "## Topic\n" + "p".repeat(30_000)),
    version: 2,
    createdAt: "2026-10-14T00:00:00.000Z",
  } as Job["plan"];
  const context = contextFor(j, { executions: [], environments: [] }, {});
  assert.equal(context.plan?.content, j.plan!.content);
  assert.equal(context.plan?.version, 2);
  const ids = context.artifacts.map((a) => a.id);
  assert.equal(ids.length, 12);
  assert.equal(ids.at(-1), "notes-2");
  assert.equal(ids.includes("notes-1"), false);
  assert.equal(ids.includes("legacy-diff"), false);
  assert.equal(ids.includes("plan-1"), false);
  assert.equal(context.artifacts.at(-1)?.content?.length, 20_000);
});
test("any turn but a review is told to record plans with the plan operation, and Plan turns are reminded", () => {
  const j = job();
  assert.match(promptFor(j), /plan \{content\}/);
  assert.match(promptFor(j), /owner asks for a plan.*call operation plan/);
  assert.doesNotMatch(promptFor(j), /This is a Plan turn/);
  assert.equal(
    contextFor(j, { executions: [], environments: [] }, {}).plan,
    null,
  );
  j.execution.editable = false;
  j.messages[1].mode = "plan";
  assert.match(promptFor(j), /operation plan/);
  assert.match(promptFor(j), /This is a Plan turn/);
  assert.match(promptFor(j), /Do not create a plan document/);
  j.execution.kind = "review";
  assert.doesNotMatch(promptFor(j), /operation plan|plan \{content\}/);
});
