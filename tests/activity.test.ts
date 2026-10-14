import test from "node:test";
import assert from "node:assert/strict";
import { activityEvents } from "../server/providers.ts";

const claude = (value: unknown) =>
  activityEvents("claude", JSON.stringify(value));
const codex = (value: unknown) =>
  activityEvents("codex", JSON.stringify(value));

test("Claude error results cannot appear as successful activity", () => {
  const entries = claude({
    type: "result",
    subtype: "success",
    is_error: true,
    num_turns: 1,
  });
  assert.equal(entries[0].kind, "error");
  assert.equal(entries[0].title, "Finished: failed after 1 turns");
});

test("Claude activity shows reasoning, tool calls with full input, results and run events but not token deltas", () => {
  assert.deepEqual(
    claude({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "Check the tests\nthen edit" },
          { type: "text", text: "Running the tests." },
          {
            type: "tool_use",
            name: "Bash",
            input: { command: "npm test", description: "Run tests" },
          },
        ],
      },
    }),
    [
      {
        kind: "thinking",
        title: "Check the tests",
        detail: "Check the tests\nthen edit",
      },
      {
        kind: "message",
        title: "Running the tests.",
        detail: "Running the tests.",
      },
      {
        kind: "tool",
        title: "Bash · npm test",
        detail: JSON.stringify(
          { command: "npm test", description: "Run tests" },
          null,
          2,
        ),
      },
    ],
  );
  assert.deepEqual(
    claude({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            is_error: true,
            content: [{ type: "text", text: "1 failing\nexpected 2" }],
          },
        ],
      },
    }),
    [{ kind: "error", title: "1 failing", detail: "1 failing\nexpected 2" }],
  );
  assert.deepEqual(
    claude({
      type: "stream_event",
      event: { delta: { type: "text_delta", text: "Run" } },
    }),
    [],
  );
  const [init] = claude({ type: "system", subtype: "init", model: "opus" });
  assert.equal(init.kind, "event");
  assert.equal(init.title, "system · init");
  assert.match(init.detail!, /"model": "opus"/);
  assert.equal(
    claude({ type: "result", subtype: "success", num_turns: 3 })[0].title,
    "Finished: success after 3 turns",
  );
  assert.deepEqual(activityEvents("claude", "plain output"), [
    { kind: "event", title: "plain output", detail: "plain output" },
  ]);
});
test("Codex activity shows commands with their output, reasoning, file changes and failures", () => {
  assert.deepEqual(
    codex({
      type: "item.started",
      item: { type: "command_execution", command: "bash -lc 'npm test'" },
    }),
    [
      {
        kind: "tool",
        title: "Shell · bash -lc 'npm test'",
        detail: "bash -lc 'npm test'",
      },
    ],
  );
  assert.deepEqual(
    codex({
      type: "item.completed",
      item: {
        type: "command_execution",
        command: "npm test",
        exit_code: 1,
        aggregated_output: "1 failing",
      },
    }),
    [{ kind: "error", title: "Exit code 1", detail: "1 failing" }],
  );
  assert.deepEqual(
    codex({
      type: "item.updated",
      item: { type: "todo_list", items: [] },
    }),
    [],
  );
  assert.equal(
    codex({
      type: "item.completed",
      item: { type: "reasoning", text: "Plan" },
    })[0].kind,
    "thinking",
  );
  assert.equal(
    codex({
      type: "item.completed",
      item: {
        type: "file_change",
        changes: [{ path: "web/App.tsx", kind: "update" }],
      },
    })[0].title,
    "Changed web/App.tsx",
  );
  assert.equal(
    codex({ type: "turn.failed", error: { message: "Usage limit" } })[0].kind,
    "error",
  );
  assert.equal(
    codex({ type: "turn.completed", usage: { input_tokens: 5 } })[0].title,
    "turn.completed",
  );
});
