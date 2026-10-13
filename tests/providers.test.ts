import test from "node:test";
import assert from "node:assert/strict";
import { harnessArgs } from "../server/execution.ts";
import {
  codexRolloutUsage,
  parseProvider,
  progressEvent,
  UsageMeter,
} from "../server/providers.ts";
import {
  addUsage,
  cacheHitRate,
  conversationBreakdown,
  usageLine,
} from "../shared/usage.ts";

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

// Shapes as Claude Code 2.1 streams them with --include-partial-messages.
const request = (
  id: string,
  cacheRead: number,
  cacheWrite: number,
  output: number,
) => [
  {
    type: "stream_event",
    event: {
      type: "message_start",
      message: {
        id,
        usage: {
          input_tokens: 2,
          cache_creation_input_tokens: cacheWrite,
          cache_read_input_tokens: cacheRead,
          output_tokens: 1,
        },
      },
    },
  },
  // Assistant events repeat the request's usage per block, before its final output count.
  {
    type: "assistant",
    message: {
      id,
      content: [{ type: "text", text: "Checking." }],
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: cacheRead,
        output_tokens: 1,
      },
    },
  },
  {
    type: "assistant",
    message: {
      id,
      content: [{ type: "tool_use", name: "Bash", input: {} }],
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: cacheRead,
        output_tokens: 1,
      },
    },
  },
  {
    type: "stream_event",
    event: { type: "message_delta", usage: { output_tokens: output } },
  },
];

test("Claude usage counts each request once with its final output", () => {
  const meter = new UsageMeter("claude");
  for (const e of [
    ...request("a", 47_173, 2_031, 167),
    ...request("b", 49_204, 230, 585),
  ])
    meter.line(JSON.stringify(e));
  // An interrupted run has no result event; its requests still count.
  assert.deepEqual(meter.usage(), {
    input: 4,
    cacheRead: 96_377,
    cacheWrite: 2_261,
    output: 752,
    reasoning: 0,
    calls: 2,
    peakContext: 49_436,
    opening: { prompt: 49_206, cacheRead: 47_173 },
  });
  // The result's usage covers this run, while its cost and modelUsage accumulate
  // over the resumed conversation and are not used.
  meter.line(
    JSON.stringify({
      type: "result",
      num_turns: 2,
      total_cost_usd: 12.5,
      modelUsage: { opus: { inputTokens: 900_000 } },
      usage: {
        input_tokens: 4,
        cache_creation_input_tokens: 2_261,
        cache_read_input_tokens: 96_377,
        output_tokens: 760,
        output_tokens_details: { thinking_tokens: 40 },
      },
    }),
  );
  const usage = meter.usage()!;
  assert.equal(usage.output, 760);
  assert.equal(usage.reasoning, 40);
  assert.equal(usage.calls, 2);
  assert.equal(
    parseProvider("claude", log(...request("a", 10, 5, 3))).usage?.output,
    3,
  );
});

// Shapes as codex exec 0.162 writes its rollout.
const tokenCount = (
  total: number,
  last: number,
  at = "2026-10-13T13:17:04.991Z",
) => ({
  timestamp: at,
  type: "event_msg",
  payload: {
    type: "token_count",
    info: {
      total_token_usage: {
        input_tokens: total,
        cached_input_tokens: total / 10,
        cache_write_input_tokens: 0,
        output_tokens: total / 100,
        reasoning_output_tokens: total / 1000,
        total_tokens: total + total / 100,
      },
      last_token_usage: {
        input_tokens: last,
        cached_input_tokens: last / 10,
        cache_write_input_tokens: 0,
        output_tokens: last / 100,
        reasoning_output_tokens: last / 1000,
        total_tokens: last + last / 100,
      },
      model_context_window: 258_400,
    },
  },
});

test("Codex usage is the run's share of the thread total in its rollout", () => {
  // turn.completed reports the thread's running total across resumed runs.
  const completed = (input: number) =>
    JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: input,
        cached_input_tokens: input / 10,
        cache_write_input_tokens: 0,
        output_tokens: input / 100,
        reasoning_output_tokens: input / 1000,
      },
    });
  assert.deepEqual(parseProvider("codex", completed(1000)).usage, {
    input: 900,
    cacheRead: 100,
    cacheWrite: 0,
    output: 10,
    reasoning: 1,
  });
  const before = log(tokenCount(1000, 1000));
  const appended = log(
    { type: "response_item", payload: { type: "message" } },
    tokenCount(3000, 2000),
    // A rate-limit update repeats the latest count without a request.
    tokenCount(3000, 2000),
    tokenCount(6000, 3000),
  );
  assert.deepEqual(codexRolloutUsage(before, appended), {
    input: 4500,
    cacheRead: 500,
    cacheWrite: 0,
    output: 50,
    reasoning: 5,
    calls: 2,
    peakContext: 3000,
    opening: { prompt: 2000, cacheRead: 200 },
  });
  // A new thread, or one whose total restarted, has nothing to subtract.
  assert.equal(codexRolloutUsage("", appended)?.input, 5400);
  assert.equal(
    codexRolloutUsage(log(tokenCount(9000, 9000)), appended)?.input,
    5400,
  );
  assert.equal(codexRolloutUsage(before, ""), undefined);
});

test("usage totals add runs and describe the cache hit rate", () => {
  const run = {
    input: 1000,
    cacheRead: 9000,
    cacheWrite: 0,
    output: 500,
    reasoning: 0,
  };
  const total = addUsage(
    {
      ...run,
      calls: 3,
      peakContext: 6000,
      opening: { prompt: 4000, cacheRead: 0 },
    },
    { ...run, calls: 2, peakContext: 8000 },
  )!;
  assert.equal(total.calls, 5);
  assert.equal(total.peakContext, 8000);
  assert.deepEqual(total.opening, { prompt: 4000, cacheRead: 0 });
  assert.equal(cacheHitRate(total), 0.9);
  assert.equal(
    usageLine(total),
    "20k in · 90% cached · 1k out · 5 calls · peak 8k",
  );
  assert.equal(addUsage(undefined, run), run);
});

test("tool results are sized per tool, with reads of the context files apart", () => {
  const claude = new UsageMeter("claude");
  const use = (id: string, name: string, input: object) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
  const result = (id: string, content: unknown) => ({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  });
  for (const e of [
    use("1", "Bash", { command: "cat /context/context.json" }),
    result("1", "x".repeat(3000)),
    use("2", "Read", { file_path: "/repo/server/a.ts" }),
    // Assistant events repeat a message's blocks; a tool is named once.
    use("2", "Read", { file_path: "/repo/server/a.ts" }),
    result("2", [{ type: "text", text: "y".repeat(800) }]),
    use("3", "Read", { file_path: "/repo/server/b.ts" }),
    result("3", "z".repeat(200)),
  ])
    claude.line(JSON.stringify(e));
  assert.deepEqual(claude.tools(), [
    { name: "Context files", bytes: 3000, calls: 1 },
    { name: "Read", bytes: 1000, calls: 2 },
  ]);
  const codex = new UsageMeter("codex");
  for (const item of [
    {
      type: "command_execution",
      command: "bash -lc 'npm test'",
      aggregated_output: "ok".repeat(100),
    },
    {
      type: "command_execution",
      command:
        "python3 -c 'import json; json.load(open(\"/context/context.json\"))'",
      aggregated_output: "{}",
    },
  ])
    codex.line(JSON.stringify({ type: "item.completed", item }));
  assert.deepEqual(codex.tools(), [
    { name: "Shell", bytes: 200, calls: 1 },
    { name: "Context files", bytes: 2, calls: 1 },
  ]);
});

test("a resumed turn's request is broken into the harness, earlier turns by source, this turn and the rest", () => {
  const turn = (
    id: string,
    resumed: boolean,
    opening: number,
    peakContext: number,
    tools: { name: string; bytes: number; calls: number }[],
  ) => ({
    id,
    harness: "claude" as const,
    sessionIdNative: "conversation",
    usage: {
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 3000,
      reasoning: 1000,
      calls: 5,
      peakContext,
      opening: { prompt: opening, cacheRead: 0 },
    },
    context: {
      bytes: 20_000,
      promptBytes: 8000,
      resumed,
      messages: 1,
      artifacts: 0,
      tools,
      output: [
        { name: "Messages", bytes: 2000 },
        { name: "Tool calls", bytes: 6000 },
      ],
    },
  });
  // A fresh turn: the harness part is its first request minus the instructions.
  const first = turn("a", false, 20_000, 40_000, [
    { name: "Bash", bytes: 40_000, calls: 9 },
    { name: "Context files", bytes: 8000, calls: 1 },
  ]);
  const fresh = conversationBreakdown([first], "a")!;
  assert.deepEqual(
    fresh.parts.map((p) => [p.group, p.name, p.tokens]),
    [
      ["harness", "Harness system prompt and tools", 18_000],
      ["current", "Workbench instructions", 2000],
      ["current", "Bash results", 10_000],
      ["current", "Context files results", 2000],
      ["current", "Agent tool calls", 1500],
      ["current", "Agent messages", 500],
      ["current", "Reasoning", 1000],
      ["rest", "Not attributed", 5000],
    ],
  );
  assert.equal(fresh.earlierTurns, 0);
  // A review in its own conversation and a turn before tracking are told apart.
  const review = { ...first, id: "review", sessionIdNative: "review" };
  const untracked = {
    id: "b",
    harness: "claude" as const,
    sessionIdNative: "conversation",
  };
  const resumed = turn("c", true, 40_000, 60_000, [
    { name: "Read", bytes: 20_000, calls: 4 },
  ]);
  const breakdown = conversationBreakdown(
    [first, review, untracked, resumed],
    "c",
  )!;
  assert.equal(breakdown.earlierTurns, 2);
  assert.equal(breakdown.measuredTurns, 1);
  assert.equal(breakdown.compacted, false);
  assert.deepEqual(
    breakdown.parts
      .filter((p) => p.group === "earlier")
      .map((p) => [p.name, p.tokens]),
    [
      ["Workbench instructions (×1)", 2000],
      ["Bash results", 10_000],
      ["Context files results", 2000],
      ["Agent tool calls", 1500],
      ["Agent messages", 500],
    ],
  );
  assert.equal(breakdown.parts.at(-1)?.name, "Not attributed");
  // When the harness compacted the conversation, earlier parts shrink to the
  // measured size: 24k first request - 18k harness - 2k instructions = 4k.
  const compacted = conversationBreakdown(
    [
      first,
      {
        ...resumed,
        usage: { ...resumed.usage, opening: { prompt: 24_000, cacheRead: 0 } },
      },
    ],
    "c",
  )!;
  assert.equal(compacted.compacted, true);
  assert.equal(
    compacted.parts
      .filter((p) => p.group === "earlier")
      .reduce((sum, p) => sum + p.tokens, 0),
    4000,
  );
  assert.equal(
    conversationBreakdown([{ ...first, context: undefined }], "a"),
    undefined,
  );
});

test("the meter sizes what the agent wrote: messages and tool calls", () => {
  const meter = new UsageMeter("claude");
  for (const block of [
    { type: "thinking", thinking: "Plan" },
    { type: "text", text: "Checking the tests." },
    { type: "tool_use", id: "1", name: "Bash", input: { command: "npm test" } },
  ])
    meter.line(
      JSON.stringify({
        type: "assistant",
        message: { id: "m", content: [block] },
      }),
    );
  assert.deepEqual(meter.output(), [
    { name: "Messages", bytes: 19 },
    {
      name: "Tool calls",
      bytes: JSON.stringify({ command: "npm test" }).length,
    },
  ]);
});
