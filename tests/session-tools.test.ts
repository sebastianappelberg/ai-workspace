// The agent's session tools during a real turn: environment proofs, flags
// and artifacts, and how an unsaved failing definition ends the turn.
import test from "node:test";
import assert from "node:assert/strict";
import { defaultDefinition } from "../shared/types.ts";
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
  "the summary tool saves what remains with the summary, and the latest summary decides",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const declared = await turn(0, [
      { operation: "summary", content: "First" },
      { operation: "summary", content: "Built M1", remaining: "M2 and M3" },
      { operation: "messages", offset: 0, limit: 10 },
    ]);
    assert.deepEqual(
      declared.tools.map((t) => t.status),
      [200, 200, 200],
    );
    assert.equal(declared.summaries.at(-1).content, "Built M1");
    assert.equal(declared.summaries.at(-1).remaining, "M2 and M3");
    const cleared = await turn(0, [
      { operation: "summary", content: "Built M1", remaining: "M2" },
      { operation: "summary", content: "Built it all" },
    ]);
    assert.equal(cleared.summaries.at(-1).content, "Built it all");
    assert.equal("remaining" in cleared.summaries.at(-1), false);
  },
);
