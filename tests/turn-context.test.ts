import test from "node:test";
import assert from "node:assert/strict";
import {
  contextFor,
  contextParts,
  promptFor,
  turnCommitMessage,
  shouldRunFullTests,
  tunesEnvironment,
  withoutRuntime,
} from "../server/turn-context.ts";
import { Store } from "../server/store.ts";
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
        artifactId: "notes",
        kind: "document",
        name: "Notes",
        content: "Old notes",
      },
      {
        id: "new-notes",
        artifactId: "notes",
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
  // Toolchains the image lacks are installed by setup, not baked into it.
  assert.match(promptFor(j), /into \$WORKBENCH_TOOLCHAINS/);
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
  assert.match(promptFor(j), /operation needs_owner/);
  j.execution.kind = "repair";
  assert.equal(turnCommitMessage(j), "Fix review findings");
  j.execution.kind = "review";
  assert.match(promptFor(j), /self-contained/);
  assert.doesNotMatch(promptFor(j), /needs_owner/);
  assert.match(promptFor(j), /"validation"/);
  assert.match(promptFor(j), /Report every item you find, not only the first/);
  j.execution.kind = "turn";
  assert.doesNotMatch(promptFor(j), /not only the first/);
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
  // Only a turn that changed code owes one, written as a commit body.
  assert.match(
    promptFor(j),
    /If this turn changed code, also call operation summary/,
  );
  assert.match(promptFor(j), /Changes panel shows it.*body of the commit/);
  assert.match(promptFor(j), /under about 2,500 characters/);
  assert.match(promptFor(j), /rather than logging turns or repair rounds/);
  assert.doesNotMatch(promptFor(j), /context\.summary\.merged/);
  j.summaryMerged = true;
  assert.match(promptFor(j), /context\.summary\.merged means/);
  delete j.summaryMerged;
  assert.doesNotMatch(promptFor(j), /remaining/);
  // A project session's turns hear of sub-sessions; reviews don't.
  assert.match(promptFor(j), /operation sessions/);
  assert.match(promptFor(j), /Mode defaults to build\./);
  j.execution.editable = false;
  assert.doesNotMatch(promptFor(j), /operation summary/);
  // A Plan turn can start sub-sessions that only plan.
  assert.match(
    promptFor(j),
    /In this Plan turn you can start and message them only in plan mode/,
  );
  j.execution.kind = "review";
  assert.doesNotMatch(promptFor(j), /operation summary/);
  assert.doesNotMatch(promptFor(j), /operation sessions/);
});

test("context parts size each section and name the largest items", () => {
  const value = {
    ...contextFor(job(), { worker: { status: "ready" } }, { status: "ready" }),
    artifacts: [
      { kind: "test", name: "npm test", content: "x".repeat(5000) },
      { kind: "diff", name: "Current changes", content: "y".repeat(800) },
    ],
  };
  const { sections, largest } = contextParts(value);
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v, null, 2));
  assert.deepEqual(sections[0], {
    name: "artifacts",
    bytes: bytes(value.artifacts),
  });
  assert.ok(sections.some((s) => s.name === "messages"));
  // Undefined sections, such as a missing summary, are left out.
  assert.ok(!sections.some((s) => s.name === "summary"));
  assert.deepEqual(largest.slice(0, 2), [
    {
      name: "artifacts: test “npm test”",
      bytes: bytes(value.artifacts[0]),
    },
    {
      name: "artifacts: diff “Current changes”",
      bytes: bytes(value.artifacts[1]),
    },
  ]);
  assert.ok(largest.some((p) => p.name === "messages: user message 1"));
  assert.ok(largest.some((p) => p.name === "diagnostics.worker"));
  assert.ok(largest.length <= 8);
});
test("recently updated results are never crowded out", () => {
  const j = job();
  const artifact = (id: string, kind: string, name: string, content = id) =>
    ({ id, artifactId: name, kind, name, content }) as Job["artifacts"][number];
  j.artifacts = [
    artifact("plan-1", "plan", "Plan"),
    ...Array.from({ length: 15 }, (_, i) =>
      artifact(`check-${i}`, "test", `Check ${i}`),
    ),
    artifact("legacy-diff", "diff", "Current changes"),
    artifact("notes-1", "document", "Notes"),
    artifact("notes-2", "document", "Notes", "x".repeat(30_000)),
  ];
  const context = contextFor(j, { executions: [], environments: [] }, {});
  const ids = context.artifacts.map((a) => a.id);
  assert.equal(ids.length, 12);
  assert.equal(ids.at(-1), "notes-2");
  assert.equal(ids.includes("notes-1"), false);
  assert.equal(ids.includes("legacy-diff"), false);
  assert.equal(ids.includes("plan-1"), false);
  assert.equal(context.artifacts.at(-1)?.content?.length, 20_000);
});
test("planning keeps the original guidance without a required plan tool or format", () => {
  const j = job();
  for (const editable of [true, false]) {
    j.execution.editable = editable;
    j.messages[1].mode = editable ? "build" : "plan";
    const prompt = promptFor(j);
    assert.doesNotMatch(
      prompt,
      /operation plan|plan \{content\}|This is a Plan turn/,
    );
    assert.match(
      prompt,
      /Use artifacts for substantial plans or reusable results/,
    );
    assert.equal(
      "plan" in contextFor(j, { executions: [], environments: [] }, {}),
      false,
    );
  }
});
test("context.json leaves out execution token figures, which only the owner reads", () => {
  const execution = {
    id: "e",
    status: "succeeded",
    usage: { input: 1, cacheRead: 2, cacheWrite: 0, output: 3, reasoning: 0 },
    context: {
      bytes: 1,
      promptBytes: 1,
      resumed: true,
      messages: 1,
      artifacts: 0,
      sections: [{ name: "artifacts", bytes: 9000 }],
    },
  };
  const context = contextFor(
    job(),
    { executions: [execution, execution, execution, execution] },
    {},
  );
  assert.equal(context.diagnostics.executions!.length, 3);
  for (const e of context.diagnostics.executions!) {
    assert.deepEqual(e, { id: "e", status: "succeeded" });
  }
});

test("a locked session is told it can only list and read its sub-sessions", () => {
  const j = job();
  j.session.readOnly = true;
  j.execution.editable = false;
  const prompt = promptFor(j);
  assert.match(
    prompt,
    /read-only lock is enabled you can only look at them, with operation sessions \{action,input\}: list \{archived\?\} and read \{sessionId,offset\?\};/,
  );
  // server/sub-sessions.ts refuses every write under the lock, plan mode included.
  assert.doesNotMatch(
    prompt,
    /start \{prompt|message \{sessionId|await \{sessionIds|In this Plan turn|Mode defaults to build/,
  );
  assert.doesNotMatch(prompt, /itself a sub-session/);
  j.session.parentId = "parent";
  assert.match(promptFor(j), /itself a sub-session/);
  j.execution.kind = "review";
  assert.doesNotMatch(promptFor(j), /operation sessions/);
});
test("only turns that may edit code are told how to revert a file without Git's index", () => {
  const checkpoints =
    /Git history is read-only; the worker creates checkpoints\./;
  const revert = /git show HEAD:|git checkout --|git restore|index\.lock/;
  const j = job();
  for (const kind of ["turn", "repair", "integration"] as const) {
    j.execution.kind = kind;
    const prompt = promptFor(j);
    assert.match(prompt, checkpoints);
    assert.match(
      prompt,
      /git checkout -- <path> and git restore fail on \.git\/index\.lock/,
    );
    // HEAD:<path> is relative to the root, the redirect to the working directory.
    assert.match(
      prompt,
      /git show HEAD:<path> > <path> from \/repo, with <path> relative to it/,
    );
  }
  for (const [kind, editable] of [
    ["turn", false],
    ["review", false],
    ["review", true],
  ] as const) {
    j.execution.kind = kind;
    j.execution.editable = editable;
    assert.match(promptFor(j), checkpoints);
    assert.doesNotMatch(promptFor(j), revert);
  }
});
test("only writable turns are told of the operations only they may call", () => {
  const writableOnly =
    /Writable turns can also use|operation command|WORKBENCH_TOOLCHAINS|Operation validate|commit_message|flag:\{reason\}/;
  const j = job();
  for (const kind of ["turn", "repair", "integration"] as const) {
    j.execution.kind = kind;
    j.execution.editable = true;
    const prompt = promptFor(j);
    assert.match(prompt, /operation command/);
    assert.match(prompt, /operation commit_message/);
    assert.match(prompt, /wait_preview/);
    assert.match(prompt, /0\.0\.0\.0/);
    assert.match(prompt, /app network alias/);
    assert.match(prompt, /preview\.status stopped/);
    assert.match(prompt, /For a small label or copy edit/);
    assert.match(prompt, /Do not create a plan document/);
  }
  j.execution.kind = "turn";
  j.execution.editable = false;
  const planPrompt = promptFor(j);
  assert.doesNotMatch(planPrompt, writableOnly);
  for (const omitted of [
    /wait_preview/,
    /0\.0\.0\.0/,
    /app network alias/,
    /preview\.status stopped/,
    /For a small label or copy edit/,
    /Do not create a plan document/,
  ])
    assert.doesNotMatch(planPrompt, omitted);
  // What Plan turns keep: read-only inspection, diagnostics, artifacts, connections, failed env, sub-sessions.
  assert.match(
    planPrompt,
    /diagnostics, logs, diff, or artifact \(described below\)/,
  );
  assert.match(planPrompt, /in a read-only turn, report the cause/);
  assert.match(planPrompt, /does not start the session's runtime/);
  assert.match(
    planPrompt,
    /Use artifacts for substantial plans or reusable results\./,
  );
  assert.match(planPrompt, /connection_catalogue/);
  assert.match(planPrompt, /needs_owner/);
  assert.match(planPrompt, /operation sessions/);
  j.session.readOnly = true;
  assert.doesNotMatch(promptFor(j), writableOnly);
  j.session.readOnly = false;
  j.execution.kind = "review";
  const reviewPrompt = promptFor(j);
  assert.doesNotMatch(reviewPrompt, writableOnly);
  assert.match(reviewPrompt, /operation wait_preview/);
  assert.match(reviewPrompt, /0\.0\.0\.0/);
});
test("a project's Build turns tune its untuned environment, and read-only turns start no runtime", () => {
  const j = job();
  assert.equal(tunesEnvironment(j), true);
  assert.match(promptFor(j), /has not been tuned yet/);
  assert.match(promptFor(j), /Environment profile/);
  assert.equal(withoutRuntime(j), false);
  assert.doesNotMatch(promptFor(j), /does not start the session's runtime/);
  // Once someone settles the definition, turns leave it alone.
  j.project.tuned = { by: "owner", at: "2026-10-15T00:00:00.000Z" };
  assert.equal(tunesEnvironment(j), false);
  assert.doesNotMatch(promptFor(j), /has not been tuned yet/);
  delete j.project.tuned;
  // Plan turns neither tune nor start the runtime.
  j.execution.editable = false;
  assert.equal(tunesEnvironment(j), false);
  assert.equal(withoutRuntime(j), true);
  assert.match(promptFor(j), /does not start the session's runtime/);
  // Reviews keep their prepared environment and never tune.
  j.execution.kind = "review";
  assert.equal(withoutRuntime(j), false);
  assert.equal(tunesEnvironment(j), false);
  // A read-only lock blocks tuning even in Build mode.
  j.execution.kind = "turn";
  j.execution.editable = true;
  j.session.readOnly = true;
  assert.equal(tunesEnvironment(j), false);
  // Workspace sessions have no application to run or tune.
  j.session.readOnly = false;
  j.project.scope = "workspace";
  assert.equal(withoutRuntime(j), true);
  assert.equal(tunesEnvironment(j), false);
});
test("Build turns learn how definitions are proven, and a flagged definition is put in front of them", () => {
  const j = job();
  j.project.tuned = { by: "agent", at: "2026-10-16T00:00:00.000Z" };
  const prompt = promptFor(j);
  assert.match(
    prompt,
    /runs its test command exactly as post-turn validation does/,
  );
  assert.match(prompt, /flag:\{reason\}/);
  assert.match(prompt, /Operation validate runs the test command/);
  assert.match(
    prompt,
    /make it the last step with validate instead of running the test command by hand, and don't change code afterwards: if the worker tests after the turn, it reuses a passing validate/,
  );
  assert.match(
    prompt,
    /a failure comes back to you in this conversation to fix, at most 2 times/,
  );
  assert.doesNotMatch(prompt, /is flagged/);
  assert.equal(contextFor(j, {}, {}).project.environmentValidation, undefined);
  j.project.tuned.validation = {
    status: "flagged",
    step: "test",
    exitCode: 1,
    reason: "Upstream tests are red",
    at: "2026-10-16T00:00:00.000Z",
  };
  assert.match(promptFor(j), /environment definition is flagged/);
  assert.equal(
    contextFor(j, {}, {}).project.environmentValidation?.reason,
    "Upstream tests are red",
  );
  // Read-only turns can neither fix it nor are told validation follows.
  j.execution.editable = false;
  assert.doesNotMatch(promptFor(j), /is flagged/);
  assert.doesNotMatch(promptFor(j), /comes back to you/);
  assert.doesNotMatch(promptFor(j), /last step with validate/);
  // An unfinished merge has no reusable result, so integrations aren't
  // promised one.
  j.execution.editable = true;
  j.execution.kind = "integration";
  assert.doesNotMatch(promptFor(j), /last step with validate/);
});

test("the bounded plan index survives continuation without repeating included content", () => {
  const j = job();
  j.artifacts = Array.from(
    { length: 25 },
    (_, i) =>
      ({
        id: `version-${i}`,
        artifactId: `plan-${i}`,
        kind: "plan",
        name: `Plan ${i}`,
        version: 1,
        content: "Decisions",
      }) as Job["artifacts"][number],
  );
  j.plans = j.artifacts.slice().reverse();
  const fresh = contextFor(j, {}, {});
  assert.equal(fresh.artifacts.length, 12);
  assert.equal(fresh.planIndex.more, true);
  assert.equal(fresh.planIndex.items.length, 8);
  assert.ok(
    fresh.planIndex.items.every(
      (a) => !fresh.artifacts.some((b) => a.artifactId === b.artifactId),
    ),
  );
  const resumed = contextFor(
    j,
    {},
    {},
    { artifactIds: j.artifacts.map((a) => a.id) },
  );
  assert.equal(resumed.artifacts.length, 0);
  assert.equal(resumed.planIndex.items.length, 20);
  assert.equal("content" in resumed.planIndex.items[0], false);
  assert.equal(resumed.planIndex.items[0].id, "version-24");
});

test("identity grouping handles renamed plans and keeps independent same-title plans", () => {
  const j = job();
  j.artifacts = [
    {
      id: "first",
      artifactId: "one",
      kind: "plan",
      name: "Plan",
      content: "Original",
    },
    {
      id: "other",
      artifactId: "two",
      kind: "plan",
      name: "Plan",
      content: "Independent",
    },
    {
      id: "second",
      artifactId: "one",
      kind: "plan",
      name: "Renamed",
      content: "x".repeat(30_000),
    },
  ] as Job["artifacts"];
  const context = contextFor(j, {}, {});
  assert.deepEqual(
    context.artifacts.map((a) => a.id),
    ["other", "second"],
  );
  assert.equal(context.artifacts[1].contentTruncated, true);
  assert.equal(context.artifacts[1].contentLength, 30_000);
  const prompt = promptFor(j);
  assert.match(prompt, /expectedVersionId/);
  assert.match(prompt, /complete revised contents/);
  assert.match(
    prompt,
    /If you need owner decisions, end with the necessary concise questions\./,
  );
  assert.doesNotMatch(prompt, /If you need an owner decision|numbered list/);
  j.project.scope = "workspace";
  assert.match(
    promptFor(j),
    /If you need owner decisions, end with the necessary concise questions\./,
  );
  j.project.scope = undefined;
  j.execution.kind = "integration";
  assert.match(
    promptFor(j),
    /If product decisions are necessary.*necessary concise questions for the owner/,
  );
});

test("reviews are given the review bar and return rated items", () => {
  const j = job();
  j.execution.kind = "review";
  const prompt = promptFor(j);
  assert.doesNotMatch(prompt, /This is a re-review/);
  assert.match(prompt, /a credential format it misses is P2 hardening/);
  // A delivery with rounds gets the re-review rules.
  const reReview = {
    ...j,
    delivery: {
      rounds: [{ reviewExecutionId: "r", revision: "a".repeat(40), items: [] }],
    } as never,
  };
  assert.match(
    promptFor(reReview),
    /This is a re-review: context\.delivery\.rounds[\s\S]*no blockers, so add no "prior"\.[\s\S]*Then review the current change against environment\.baseRevision/,
  );
  assert.doesNotMatch(promptFor(reReview), /\blate\b|reproduction/);
  // Scope still matters when the repairer replaces the implementation.
  assert.match(
    promptFor(reReview),
    /Expanding scope well beyond the owner's request is a strategic P1/,
  );
  // Introduced means worse than the base, and fixes stay within the request.
  assert.match(
    prompt,
    /a scenario where the change behaves no worse than the base, such as new best-effort handling that doesn't cover every case, is a P2 follow-up and not introduced, unless it is the very case the owner asked to fix\./,
  );
  assert.match(
    prompt,
    /"text":"location, scenario, cause and impact","evidence":/,
  );
  assert.match(prompt, /underlying design problems/);
  assert.doesNotMatch(
    promptFor(reReview),
    /smallest fix|fixed by cutting back/,
  );
  assert.match(prompt, /"items":\[\{"id":"F1","severity":"P0\|P1\|P2\|P3"/);
  assert.match(prompt, /Only introduced items block delivery, a P0 or P1\./);
  assert.match(prompt, /never blocks, whatever its rating, P0 included/);
  assert.match(prompt, /a credential format it misses is P2 hardening/);
  assert.match(prompt, /recover from any single fault at any point/);
  assert.match(
    prompt,
    /guarantees, failure model and design expectations the repository guidance states/,
  );
  j.execution.kind = "turn";
  assert.doesNotMatch(promptFor(j), /Only introduced items block/);
});

test("the prompt carries the turn's message, so a continued conversation can't miss it", () => {
  const j = job();
  // The owner's own words, verbatim, at the end of the prompt.
  j.messages[1].typed = true;
  assert.match(
    promptFor(j),
    /\n\nThe owner's message for this turn \(message new in context\.messages\):\nRename "Online only" to "Online"$/,
  );
  // Long ones are cut, and the rest is in the context.
  j.messages[1].content = "x".repeat(25_000);
  assert.match(
    promptFor(j),
    /x{20000}\n\[… it continues in context\.messages\]$/,
  );
  // Anyone else's message (a parent session, a report, the Workspace, the
  // delivery flow) is only pointed to, where the context marks who sent it.
  j.messages[1].typed = undefined;
  assert.match(
    promptFor(j),
    /This turn answers message new in context\.messages, new since your last turn: read it there first\.$/,
  );
  assert.doesNotMatch(promptFor(j), /x{100}/);
  // A parent session's agent wrote it: the context says so.
  j.messages[1].fromSession = { sessionId: "parent" };
  const sent = (contextFor(j, {}, {}).messages as any[]).find(
    (m) => m.id === "new",
  );
  assert.equal(sent.fromParentSession, "parent");
  j.execution.kind = "review";
  assert.doesNotMatch(promptFor(j), /message new in context\.messages/);
});

test("contextFor honors pre-trimmed ClaimArtifact lengths without leaking contentLength on short or binary artifacts", () => {
  const j = job();
  j.artifacts = [
    {
      id: "tailed-doc",
      artifactId: "doc",
      kind: "document",
      name: "Long",
      content: "t".repeat(20_000),
      contentLength: 45_678,
    },
    {
      id: "short-doc",
      artifactId: "short",
      kind: "document",
      name: "Short",
      content: "hello",
      contentLength: 5,
    },
    {
      id: "shot-1",
      artifactId: "shot",
      kind: "screenshot",
      name: "Screen",
      content: "",
      contentLength: 99_999,
    },
  ] as Job["artifacts"];
  const ctx = contextFor(j, {}, {});
  const byId = new Map(ctx.artifacts.map((a) => [a.id, a]));
  assert.equal(byId.get("tailed-doc")!.contentTruncated, true);
  assert.equal(byId.get("tailed-doc")!.contentLength, 45_678);
  assert.equal(byId.get("short-doc")!.contentTruncated, undefined);
  assert.equal("contentLength" in byId.get("short-doc")!, false);
  assert.equal(byId.get("shot-1")!.content, undefined);
  assert.equal(byId.get("shot-1")!.path, "/context/attachments/shot-1");
  assert.equal("contentLength" in byId.get("shot-1")!, false);
});

test("contextFor reports exact UTF-16 truncation and tails for emoji and embedded-NUL artifacts from Store", () => {
  const store = new Store();
  try {
    const emojiDoc = "🚀".repeat(21_000);
    const nulDoc = "prefix\0" + "a".repeat(21_000) + "-TAIL";
    store.put("artifacts", {
      id: "emoji-art",
      artifactId: "emoji",
      projectId: "project",
      sessionId: "session",
      kind: "document",
      name: "Emoji",
      version: 1,
      mime: "text/plain",
      content: emojiDoc,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    store.put("artifacts", {
      id: "nul-art",
      artifactId: "nul",
      projectId: "project",
      sessionId: "session",
      kind: "document",
      name: "Nul",
      version: 1,
      mime: "text/plain",
      content: nulDoc,
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    });
    const j = job();
    j.artifacts = store.claimArtifacts("session", 100, 20_000, "project");
    const ctx = contextFor(j, {}, {});
    const byId = new Map(ctx.artifacts.map((a) => [a.id, a]));
    assert.equal(byId.get("emoji-art")!.contentTruncated, true);
    assert.equal(byId.get("emoji-art")!.contentLength, 42_000);
    assert.equal(byId.get("emoji-art")!.content!.length, 20_000);
    assert.equal(byId.get("emoji-art")!.content, emojiDoc.slice(-20_000));
    assert.equal(byId.get("nul-art")!.contentTruncated, true);
    assert.equal(byId.get("nul-art")!.contentLength, 21_012);
    assert.equal(byId.get("nul-art")!.content!.length, 20_000);
    assert.equal(byId.get("nul-art")!.content, nulDoc.slice(-20_000));
  } finally {
    store.close();
  }
});

test("orchestrate sessions get their own focused prompt without edit, preview, or environment instructions", () => {
  const j = job();
  j.session.orchestrate = true;
  j.execution.editable = false;
  j.execution.mode = "orchestrate";
  j.execution.harness = "claude";
  j.execution.model = "claude-opus-4-6";
  j.execution.effort = "medium";
  const ctx = contextFor(j, {}, {});
  assert.equal(ctx.session.orchestrate, true);
  assert.equal(ctx.execution.mode, "orchestrate");
  assert.deepEqual(ctx.execution.model, {
    harness: "claude",
    model: "claude-opus-4-6",
    effort: "medium",
  });
  delete j.execution.effort;
  assert.deepEqual(contextFor(j, {}, {}).execution.model, {
    harness: "claude",
    model: "claude-opus-4-6",
  });
  assert.equal(withoutRuntime(j), true);
  assert.equal(tunesEnvironment(j), false);
  const activePrompt = promptFor(j);
  assert.match(activePrompt, /dedicated orchestration session/);
  assert.match(activePrompt, /mode\?:plan\|build\|orchestrate/);
  assert.match(activePrompt, /model\?:\{harness,model,effort\?\}/);
  assert.match(activePrompt, /default coding model/);
  assert.match(activePrompt, /context\.execution\.model/);
  assert.match(activePrompt, /cancel_delivery/);
  assert.match(activePrompt, /archive_self \{\}/);
  assert.match(
    activePrompt,
    /free to merge finished sub-sessions with merge_main on your own/,
  );
  assert.match(
    activePrompt,
    /call archive_self \{\} so this session archives itself/,
  );
  assert.match(activePrompt, /non-blocking/);
  assert.match(activePrompt, /concurrently/);
  assert.match(activePrompt, /finish quietly/);
  assert.match(activePrompt, /waitsToLand/);
  for (const noise of [
    /wait_preview/,
    /0\.0\.0\.0/,
    /operation environment/,
    /operation validate/,
    /operation command/,
    /commit_message/,
    /operation summary/,
    /resolve_conflicts/,
  ])
    assert.doesNotMatch(activePrompt, noise);

  // Automation orchestrate turn with grant below merge_main omits freedom-to-merge guidance.
  j.execution.origin = {
    kind: "automation",
    automationId: "auto-1",
    runId: "run-1",
    grant: "draft_pr",
    depth: 1,
  };
  const draftAutoPrompt = promptFor(j);
  assert.match(draftAutoPrompt, /archive_self \{\}/);
  assert.match(
    draftAutoPrompt,
    /call archive_self \{\} so this session archives itself/,
  );
  assert.doesNotMatch(draftAutoPrompt, /free to merge finished sub-sessions/);
  delete j.execution.origin;

  j.execution.mode = "plan";
  const planPrompt = promptFor(j);
  assert.match(planPrompt, /In this Plan turn/);
  assert.match(planPrompt, /Orchestrate mode/);
  assert.match(planPrompt, /default coding model/);
  assert.match(planPrompt, /context\.execution\.model/);
  assert.doesNotMatch(planPrompt, /merge_main/);
  assert.doesNotMatch(planPrompt, /archive_self/);
  assert.doesNotMatch(planPrompt, /free to merge finished sub-sessions/);

  j.execution.mode = "orchestrate";
  j.session.readOnly = true;
  const lockedPrompt = promptFor(j);
  assert.match(lockedPrompt, /read-only lock is enabled/);
  assert.doesNotMatch(lockedPrompt, /start \{prompt/);
  assert.doesNotMatch(lockedPrompt, /archive_self/);
  assert.doesNotMatch(lockedPrompt, /free to merge finished sub-sessions/);

  // Defense in depth: orchestration sessions never start a runtime, even for reviews.
  j.execution.kind = "review";
  assert.equal(withoutRuntime(j), true);
});
