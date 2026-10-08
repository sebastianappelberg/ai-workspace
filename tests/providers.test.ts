import test from "node:test";
import assert from "node:assert/strict";
import { harnessArgs } from "../server/execution.ts";
import { parseProvider, progressEvent } from "../server/providers.ts";

const log = (...events: unknown[]) =>
  events.map((e) => JSON.stringify(e)).join("\n");
const text = (value: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text: value }] },
});

test("Claude can continue beyond the old cap and retains native resume arguments", () => {
  const args = harnessArgs(
    { harness: "claude", model: "opus", effort: "high", sessionId: "native" },
    "Continue",
  );
  assert.ok(!args.includes("--max-turns"));
  assert.equal(args[args.indexOf("--resume") + 1], "native");
});

test("Claude failures preserve progress and extract the actual error without result metadata", () => {
  const result = parseProvider(
    "claude",
    log(
      { type: "system", session_id: "native", model: "actual-model" },
      text("Implemented the setting."),
      text("Checking browser coverage."),
      {
        type: "result",
        is_error: true,
        subtype: "error_max_turns",
        errors: ["Reached maximum number of turns (40)"],
        usage: { input_tokens: 123 },
        num_turns: 41,
      },
    ),
  );
  assert.equal(
    result.output,
    "Implemented the setting.\n\nChecking browser coverage.",
  );
  assert.equal(result.error, "Reached maximum number of turns (40)");
  assert.equal(result.nativeId, "native");
  assert.equal(result.actualModel, "actual-model");
  assert.equal(result.failed, true);
  assert.equal(result.limited, false);
});

test("Claude cancellation retains partial text but never becomes a successful response", () => {
  const delta = {
    type: "stream_event",
    event: { delta: { type: "text_delta", text: "Working on tests" } },
  };
  const result = parseProvider("claude", log(text("Changes saved."), delta));
  assert.equal(result.output, "Changes saved.\n\nWorking on tests");
  assert.equal(result.failed, true);
  assert.equal(result.error, "Provider stopped before completing its response");
});

test("completed Claude messages do not duplicate stream deltas and final answers replace commentary", () => {
  const events = [
    {
      type: "stream_event",
      event: { delta: { type: "text_delta", text: "Checking" } },
    },
    text("Checking tests."),
  ];
  assert.equal(
    parseProvider("claude", log(...events)).output,
    "Checking tests.",
  );
  const result = parseProvider(
    "claude",
    log(...events, {
      type: "result",
      is_error: false,
      result: "Done. Tests pass.",
    }),
  );
  assert.equal(result.output, "Done. Tests pass.");
  assert.equal(result.failed, false);
  assert.equal(result.error, undefined);
});

test("provider limits remain distinct from other failures and empty responses fail closed", () => {
  for (const harness of ["codex", "claude"] as const) {
    const event =
      harness === "claude"
        ? { type: "result", is_error: true, result: "Usage limit reached" }
        : { type: "turn.failed", error: { message: "Usage limit reached" } };
    const result = parseProvider(harness, log(event));
    assert.equal(result.failed, true);
    assert.equal(result.limited, true);
    assert.equal(result.error, "Usage limit reached");
    assert.equal(result.output, "");
    assert.equal(parseProvider(harness, "").failed, true);
  }
});

test("Codex failure preserves assistant output and its causal error", () => {
  const result = parseProvider(
    "codex",
    log(
      { type: "thread.started", thread_id: "native" },
      {
        type: "item.completed",
        item: { type: "agent_message", text: "Changes saved." },
      },
      { type: "turn.failed", error: { message: "Connection lost" } },
    ),
  );
  assert.equal(result.output, "Changes saved.");
  assert.equal(result.error, "Connection lost");
  assert.equal(result.failed, true);
});

test("live provider events expose native identity before completion for crash recovery", () => {
  assert.deepEqual(
    progressEvent(
      "claude",
      log({ type: "system", session_id: "claude-native" }),
    ),
    { nativeId: "claude-native" },
  );
  assert.deepEqual(
    progressEvent(
      "codex",
      log({ type: "thread.started", thread_id: "codex-native" }),
    ),
    { nativeId: "codex-native" },
  );
  assert.deepEqual(
    progressEvent(
      "claude",
      log({
        type: "assistant",
        session_id: "native",
        message: { content: [{ type: "tool_use", name: "Bash" }] },
      }),
    ),
    { nativeId: "native", progress: "Using Bash" },
  );
  assert.deepEqual(
    progressEvent(
      "claude",
      log({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      }),
    ),
    { reply: "\n\n" },
  );
});

test("usage limits printed outside JSON events pause instead of failing", () => {
  const notice = "You've hit your usage limit. Try again at 3pm.";
  const codex = parseProvider(
    "codex",
    [
      JSON.stringify({ type: "thread.started", thread_id: "native" }),
      notice,
    ].join("\n"),
  );
  assert.equal(codex.failed, true);
  assert.equal(codex.error, "Provider returned no response");
  assert.equal(codex.limited, true);
  const claude = parseProvider(
    "claude",
    [log(text("Updating the parser.")), notice].join("\n"),
  );
  assert.equal(claude.output, "Updating the parser.");
  assert.equal(claude.limited, true);
  // Assistant text that mentions limits is not evidence of a provider limit.
  assert.equal(
    parseProvider("claude", log(text("Added a rate limit to the API.")))
      .limited,
    false,
  );
});
