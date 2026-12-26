// The agent's session tools during a real turn: environment proofs, flags
// and artifacts, and how an unsaved failing definition ends the turn.
import test from "node:test";
import assert from "node:assert/strict";
import { defaultDefinition } from "../shared/types.ts";
import { runTool } from "../server/agent-tools.ts";
import { DomainError } from "../contract/errors.ts";
import { turn } from "./turn-fixture.ts";

test(
  "the agent's environment tool proves a definition, refuses an untried flag and saves a flag after a failed attempt",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const definition = {
      ...defaultDefinition(),
      setup: "",
      start: "",
      test: "go test ./...",
      testOnTurn: true,
      ports: [],
      idleMinutes: 15,
    };
    const flag = { reason: "Upstream tests are red" };
    const r = await turn(Infinity, [
      { operation: "environment", definition, flag },
      { operation: "environment", definition },
      { operation: "environment", definition, flag },
    ]);
    const [untried, failed, flagged] = r.tools;
    assert.equal(untried.status, 409);
    assert.match(untried.body.error, /Try to fix the failure first/);
    assert.equal(failed.status, 422);
    assert.equal(failed.body.step, "test");
    assert.equal(failed.body.exitCode, 1);
    assert.equal(failed.body.savedToProject, false);
    assert.match(failed.body.error, /permission denied/);
    assert.equal(flagged.status, 200, JSON.stringify(flagged.body));
    assert.equal(flagged.body.savedToProject, true);
    assert.equal(flagged.body.validation.status, "flagged");
    // Only the flagged definition reached the project, with its record.
    assert.equal(r.saved.length, 1);
    assert.equal(r.saved[0].definition.idleMinutes, 15);
    assert.equal(r.saved[0].validation.reason, flag.reason);
    assert.equal(r.saved[0].validation.step, "test");
    // Its failing test is the known failure the flag records: no fix rounds.
    assert.equal(r.runs.length, 1);
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.ok(r.activity.some((a) => /still fails as flagged/.test(a.title)));
  },
);

test(
  "a failing definition the agent leaves unsaved goes back to it, and is flagged at the end only when the project has none that passed",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const definition = {
      ...defaultDefinition(),
      setup: "",
      start: "",
      test: "go test ./...",
      testOnTurn: true,
      ports: [],
      idleMinutes: 15,
    };
    for (const tuned of [true, false]) {
      const r = await turn(
        Infinity,
        [{ operation: "environment", definition }],
        tuned,
      );
      assert.equal(r.tools[0].status, 422);
      assert.equal(r.runs.length, 3);
      assert.match(r.runs[1].join(" "), /Environment definition not saved/);
      assert.equal(r.completed.status, "failed");
      assert.equal(r.completed.question, true);
      if (tuned) {
        // The project's settled definition is kept.
        assert.equal(r.saved.length, 0);
        assert.match(r.completed.error, /Environment definition not saved/);
      } else {
        assert.equal(r.saved.length, 1);
        assert.equal(r.saved[0].validation.status, "flagged");
        assert.match(
          r.saved[0].validation.reason,
          /without fixing or flagging/,
        );
        assert.match(r.completed.error, /saved flagged for a later turn/);
      }
    }
  },
);

test(
  "the session artifact endpoint rejects obsolete payloads and attempts to publish trusted evidence",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const content = {
      kind: "plan",
      name: "Plan",
      content: "Decisions",
      mime: "text/markdown",
    };
    const r = await turn(1, [
      { operation: "artifact", artifact: content },
      {
        operation: "artifact",
        artifact: {
          ...content,
          action: "create",
          requestId: "review",
          kind: "review",
        },
      },
      {
        operation: "artifact",
        artifact: {
          ...content,
          action: "create",
          requestId: "stream",
          stream: "summary",
        },
      },
      {
        operation: "artifact",
        artifact: { ...content, action: "create", requestId: "plan" },
      },
      { operation: "artifact", artifact: { action: "list", kind: "plan" } },
      { operation: "artifact", artifact: { action: "read", id: "version-id" } },
    ]);
    for (const result of r.tools.slice(0, 3)) assert.equal(result.status, 400);
    assert.match(r.tools[0].body.error, /explicit action.*create.*update/);
    assert.match(r.tools[1].body.error, /without a Git revision/);
    assert.match(r.tools[2].body.error, /[Uu]nrecognized key.*stream/);
    for (const result of r.tools.slice(3)) assert.equal(result.status, 200);
    assert.deepEqual(
      r.artifactCalls.map((r) => [r.path, r.body.artifact.action]),
      [
        ["/executions/fix-execution/evidence", "create"],
        ["/executions/fix-execution/artifacts", "list"],
        ["/executions/fix-execution/artifacts", "read"],
      ],
    );
    assert.equal(r.completed.status, "succeeded");
  },
);

test(
  "the summary tool saves the latest summary",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(0, [
      { operation: "summary", content: "First" },
      { operation: "summary", content: "Built M1" },
      { operation: "messages", offset: 0, limit: 10 },
    ]);
    assert.deepEqual(
      r.tools.map((t) => t.status),
      [200, 200, 200],
    );
    assert.equal(r.summaries.at(-1).content, "Built M1");
  },
);

test(
  "needs_owner decides whether the finished turn waits for the owner",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const offer = "Added the feed. Want me to open a draft PR?";
    const noTests = { testOnTurn: false };
    for (const [tools, reply, question] of [
      [[{ needed: true, reason: "Pick a region" }], "Stopped here.", true],
      [[{ needed: false }], offer, false],
      // The last answer counts.
      [[{ needed: true }, { needed: false, reason: "" }], offer, false],
      [[], offer, true],
      [[], "Added the feed.", false],
    ] as const) {
      const r = await turn(
        0,
        tools.map((t) => ({ operation: "needs_owner", ...t })),
        true,
        noTests,
        { reply },
      );
      for (const t of r.tools) assert.equal(t.status, 200);
      assert.equal(r.completed.status, "succeeded");
      assert.equal(r.completed.question, question, JSON.stringify(tools));
      assert.equal(
        r.activity.some((a) => a.title === "Needs the owner: Pick a region"),
        tools.some((t) => "reason" in t && !!t.reason),
      );
    }
  },
);

test(
  "a fix round starts without the earlier needs_owner answer, and validation that still fails waits whatever it said",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const fixed = await turn(1, [{ operation: "needs_owner", needed: true }]);
    assert.equal(fixed.runs.length, 2);
    assert.equal(fixed.completed.status, "succeeded");
    assert.equal(fixed.completed.question, false);
    assert.deepEqual(
      fixed.turnSaves.filter((s) => "needsOwner" in s),
      [{ needsOwner: { needed: true } }, { needsOwner: null }],
    );
    const failing = await turn(Infinity, [
      { operation: "needs_owner", needed: false },
    ]);
    assert.equal(failing.completed.status, "failed");
    assert.equal(failing.completed.question, true);
  },
);

const attempt = (turn: object, execution: object = {}) => ({
  job: {
    execution: {
      id: "fix-execution",
      kind: "turn",
      harness: "codex",
      model: "fixture",
      effort: "low",
      editable: true,
      leaseToken: "fixture-lease",
      createdAt: new Date().toISOString(),
      attempt: 2,
      turn,
      ...execution,
    },
  },
});

test(
  "an ordinary Build turn that leaves conflicts waits for the owner, whatever needs_owner said",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(
      0,
      [{ operation: "needs_owner", needed: false }],
      true,
      { testOnTurn: false },
      { conflict: true, reply: "All done." },
    );
    assert.equal(r.tools[0].status, 200);
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.equal(r.completed.question, true);
    // Only a main integration reports its paths to the delivery.
    assert.equal(r.completed.conflictPaths, undefined);
  },
);

test(
  "a resumed attempt answers for itself: an interrupted run's needs_owner never decides for another run",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const asks = "Which region should it use?";
    const noTests = { testOnTurn: false };
    // The interrupted run saved no result, so the model runs again.
    const again = await turn(0, [], true, noTests, {
      ...attempt({ needsOwner: { needed: false } }),
      reply: asks,
    });
    assert.equal(again.runs.length, 1);
    assert.equal(again.completed.question, true);
    // A finished run keeps its own answer, not the one a cut-short fix round
    // left behind, and is not repeated.
    for (const [own, output, question] of [
      [{ needed: true }, "The deploy key is missing.", true],
      [{ needed: false }, asks, false],
      [undefined, asks, true],
    ] as const) {
      const recovered = await turn(
        0,
        [],
        true,
        noTests,
        attempt({
          provider: {
            harness: "codex",
            revision: "a".repeat(40),
            output,
            ...(own && { needsOwner: own }),
          },
          needsOwner: { needed: !question },
        }),
      );
      assert.equal(recovered.runs.length, 0);
      assert.equal(recovered.completed.question, question, output);
    }
    // And a run that finishes saves its answer with its result.
    const finished = await turn(
      0,
      [{ operation: "needs_owner", needed: false }],
      true,
      noTests,
    );
    assert.deepEqual(
      finished.turnSaves.find((s) => s.provider).provider.needsOwner,
      { needed: false },
    );
  },
);

test(
  "a main integration recovered after its agent resolved the merge still asks what the agent asked",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const { job } = attempt(
      {
        provider: {
          harness: "codex",
          revision: "a".repeat(40),
          output: "Resolved both files. The retention period is undecided.",
          needsOwner: { needed: true },
        },
        summary: "Merges main.",
      },
      { kind: "integration", deliveryId: "delivery" },
    );
    const mainRevision = "b".repeat(40);
    const r = await turn(
      0,
      [],
      true,
      {},
      {
        job: {
          ...job,
          delivery: {
            id: "delivery",
            mode: "merge_main",
            baseBranch: "main",
            mainRevision,
            conflictPaths: ["code.ts"],
          },
        },
      },
    );
    assert.equal(r.runs.length, 0);
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.equal(r.completed.question, true);
    assert.match(r.completed.output, /retention period is undecided/);
    assert.equal(r.completed.mainRevision, mainRevision);
    assert.deepEqual(r.completed.conflictPaths, []);
    assert.equal(r.summaries.at(-1).content, "Merges main.");
  },
);

test("needs_owner works in every turn but a review, under the turn's lease, with its reason redacted", async () => {
  const call = async (
    execution: object,
    body: object = { needed: true, reason: "Set password=hunter2" },
    held = true,
  ) => {
    const saves: any[] = [];
    await runTool(
      {} as any,
      (async () => {
        if (!held) throw new DomainError("Lease is no longer valid", 409);
        return {};
      }) as any,
      {
        job: { execution: { id: "e", leaseToken: "l", ...execution } },
        turn: { save: async (patch: object) => void saves.push(patch) },
        record: () => {},
      } as any,
      { operation: "needs_owner", ...body } as any,
    ).catch((error) => saves.push(error.status));
    return saves;
  };
  for (const execution of [
    { kind: "turn", editable: false },
    { kind: "turn", editable: true },
    { kind: "repair", editable: true },
    { kind: "integration", editable: true },
  ]) {
    const [saved] = await call(execution);
    assert.equal(saved.needsOwner.needed, true);
    assert.match(saved.needsOwner.reason, /^Set password=/);
    assert.doesNotMatch(saved.needsOwner.reason, /hunter2/);
  }
  assert.deepEqual(await call({ kind: "review", editable: false }), [409]);
  assert.deepEqual(await call({ kind: "turn" }, undefined, false), [409]);
});
