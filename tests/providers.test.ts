import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { harnessArgs } from "../server/execution.ts";
import { executionContextSchema, type Provider } from "../shared/types.ts";
import {
  activityEvents,
  claudeConversation,
  codexConversation,
  codexRolloutUsage,
  parseJsonLine,
  parseProvider,
  progressFromEvent,
  ProviderStream,
  reviewOutputSchema,
  reviewVerdict,
  storedReview,
  TailBuffer,
  UsageMeter,
} from "../server/providers.ts";
import {
  claudeConversationReader,
  codexConversationReader,
  codexRolloutUsageReader,
  harnesses,
} from "../server/harness/index.ts";
import {
  harnessLogSize,
  streamConversationLog,
} from "../server/turn-harness.ts";
import { entries } from "../server/harness/common.ts";
import { limitRetry } from "../server/turn.ts";
import {
  addUsage,
  cacheHitRate,
  conversationBreakdown,
  usageLine,
} from "../shared/usage.ts";

/** What one line of a harness's stream reports, parsed as a turn does. */
const lineProgress = (harness: Provider, line: string) => {
  const parsed = parseJsonLine(line);
  return parsed.ok && parsed.event
    ? progressFromEvent(harness, parsed.event)
    : {};
};

const log = (...events: unknown[]) =>
  events.map((e) => JSON.stringify(e)).join("\n");
const text = (value: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text: value }] },
});

test("harnesses and their interpreter start from the image's own paths, never from PATH", () => {
  // A project's setup can write executables into the toolchains cache on
  // PATH; a planted codex, claude or node must not replace the harness.
  const codex = harnessArgs(
    { harness: "codex", model: "m", effort: "low" },
    "Prompt",
  );
  assert.deepEqual(codex.slice(0, 3), [
    "/usr/local/bin/node",
    "/usr/local/bin/codex",
    "exec",
  ]);
  const claude = harnessArgs(
    { harness: "claude", model: "m", effort: "low" },
    "Prompt",
  );
  assert.deepEqual(claude.slice(0, 2), ["/usr/local/bin/claude", "-p"]);
});

test("Claude can continue beyond the old cap and retains native resume arguments", () => {
  const args = harnessArgs(
    { harness: "claude", model: "opus", effort: "high", sessionId: "native" },
    "Continue",
  );
  assert.ok(!args.includes("--max-turns"));
  assert.equal(args[args.indexOf("--resume") + 1], "native");
  assert.equal(args[args.indexOf("--disallowedTools") + 1], "Agent,Task");
});

test("Codex takes its reasoning effort from --effort on new and resumed runs", () => {
  const args = (run: { effort?: "high"; sessionId?: string }) =>
    harnessArgs({ harness: "codex", model: "m", ...run }, "Prompt");
  for (const sessionId of [undefined, "native"]) {
    const set = args({ effort: "high", sessionId });
    assert.equal(set.includes("resume"), !!sessionId);
    assert.equal(set[set.indexOf("--effort") + 1], "high");
    const unset = args({ sessionId });
    assert.ok(!unset.includes("--effort"));
    for (const run of [set, unset])
      assert.ok(!run.some((a) => a.includes("model_reasoning_effort")));
  }
});

test("Codex gets the delegation flag only on models that obey it", () => {
  const off = (model: string) =>
    harnessArgs({ harness: "codex", model, effort: "low" }, "Prompt").includes(
      "features.multi_agent=false",
    );
  // Without the flag these would be offered spawn_agent, as would a model the
  // CLI doesn't know.
  for (const model of ["gpt-5.5", "gpt-5.4-mini", "gpt-5", "gpt-60", "other"])
    assert.ok(off(model), model);
  // These are offered it either way, so the flag would only mislead.
  for (const model of ["gpt-6.3-astra", "gpt-6-luna", "gpt-5.6-luna", "gpt-6"])
    assert.ok(!off(model), model);
});

test("Claude receives refreshed repository guidance while filesystem settings stay disabled", () => {
  const args = harnessArgs(
    {
      harness: "claude",
      model: "opus",
      effort: "low",
      sessionId: "native",
      instructionsFile: "/context/repository-instructions.md",
    },
    "Continue",
  );
  assert.equal(args[args.indexOf("--setting-sources") + 1], "");
  assert.equal(
    args[args.indexOf("--append-system-prompt-file") + 1],
    "/context/repository-instructions.md",
  );
  assert.equal(args[args.indexOf("--system-prompt-snapshot") + 1], "off");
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

test("provider adapters preserve continuation and fail closed on absent review verdicts or limits", () => {
  const codex = parseProvider(
    "codex",
    '{"type":"thread.started","thread_id":"native"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}',
  );
  assert.equal(codex.nativeId, "native");
  assert.equal(codex.failed, false);
  const limit = parseProvider(
    "claude",
    '{"type":"result","is_error":true,"result":"Usage limit reached"}',
  );
  assert.equal(limit.limited, true);
  assert.equal(reviewVerdict("Looks fine"), undefined);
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

/** Shaped like a real Claude 2.1.319 turn stopped by its five-hour limit on 2026-11-07. */
const fiveHourNotice = "You've hit your 5-hour limit · resets 11pm (UTC)";
const rateLimitEvent = (status: string, extra: object = {}) => ({
  type: "rate_limit_event",
  rate_limit_info: {
    status,
    rateLimitType: "five_hour",
    resetsAt: 1794092400,
    overageStatus: "rejected",
    unifiedWindows: {
      five_hour: { resetsAt: 1794092400 },
      // An allowed window resetting later never delays the retry.
      seven_day: { status: "allowed", resetsAt: 1794500000 },
    },
    ...extra,
  },
});
const limitResult = {
  type: "result",
  is_error: true,
  api_error_status: 429,
  api_error: "usage_limit_reached",
  terminal_reason: "api_error",
  result: fiveHourNotice,
};

test("a Claude usage-limit stop is limited, with the reset its rejected event reported", () => {
  const stopped = parseProvider(
    "claude",
    log(
      { type: "system", subtype: "init", session_id: "native" },
      rateLimitEvent("rejected"),
      text(fiveHourNotice),
      limitResult,
    ),
  );
  assert.equal(stopped.failed, true);
  assert.equal(stopped.limited, true);
  assert.equal(stopped.error, fiveHourNotice);
  assert.equal(stopped.resetAt, "2026-11-07T23:00:00.000Z");
  // The paused turn resumes at that reset rather than after the backoff.
  const now = Date.parse("2026-11-07T19:12:00Z");
  assert.deepEqual(limitRetry(stopped, now), {
    retryAt: "2026-11-07T23:00:00.000Z",
    resetAt: "2026-11-07T23:00:00.000Z",
  });
  // Without a known future reset, the 60-minute backoff applies.
  assert.deepEqual(limitRetry({}, now), {
    retryAt: "2026-11-07T20:12:00.000Z",
  });
  assert.deepEqual(limitRetry(stopped, Date.parse("2026-11-08T00:00:00Z")), {
    retryAt: "2026-11-08T01:00:00.000Z",
  });

  // Each structured signal suffices on its own, even when the notice wording
  // is not recognized.
  const quiet = { ...limitResult, result: "Stopped." };
  for (const events of [
    [
      rateLimitEvent("rejected"),
      { ...quiet, api_error_status: 400, api_error: "other" },
    ],
    [{ ...quiet, api_error: undefined }],
    [{ ...quiet, api_error_status: undefined }],
    [{ ...quiet, api_error_status: undefined, api_error: "rate_limit_error" }],
  ])
    assert.equal(parseProvider("claude", log(...events)).limited, true);
  // A run cut off after its rejection, without a result, is limited too.
  const cut = parseProvider(
    "claude",
    log(rateLimitEvent("rejected"), text("Working on it.")),
  );
  assert.equal(cut.limited, true);
  assert.equal(cut.resetAt, "2026-11-07T23:00:00.000Z");

  // The latest rejected window decides; reset times may be milliseconds or ISO.
  const weekly = parseProvider(
    "claude",
    log(
      rateLimitEvent("rejected", {
        resetsAt: 1794092400000,
        unifiedWindows: {
          five_hour: { status: "rejected", resetsAt: 1794092400 },
          seven_day: { status: "rejected", resetsAt: "2026-11-10T08:00:00Z" },
        },
      }),
      limitResult,
    ),
  );
  assert.equal(weekly.resetAt, "2026-11-10T08:00:00.000Z");
  // A limit known only from its wording has no reset time.
  const worded = parseProvider(
    "claude",
    log({ type: "result", is_error: true, result: fiveHourNotice }),
  );
  assert.equal(worded.limited, true);
  assert.equal(worded.resetAt, undefined);
});

test("a rate-limit event that does not stop the run is not a limit", () => {
  for (const events of [
    // A warning is informational.
    [
      rateLimitEvent("allowed_warning"),
      text("Done."),
      { type: "result", is_error: false, result: "Done." },
    ],
    // Claude continued after a rejection and finished.
    [
      rateLimitEvent("rejected"),
      text("Done."),
      { type: "result", is_error: false, result: "Done." },
    ],
  ]) {
    const result = parseProvider("claude", log(...events));
    assert.equal(result.failed, false);
    assert.equal(result.limited, false);
    assert.equal(result.resetAt, undefined);
  }
  // An unrelated failure after only a warning stays an ordinary failure.
  const failure = parseProvider(
    "claude",
    log(rateLimitEvent("allowed_warning"), text("Partial."), {
      type: "result",
      is_error: true,
      result: "Tool crashed",
    }),
  );
  assert.equal(failure.failed, true);
  assert.equal(failure.limited, false);
  // Ordinary failure wording that mentions resets or limits is not a limit.
  for (const result of [
    "The counter resets 3 times per run",
    "Reached the limit of 5 retries",
    "You hit your target",
  ])
    assert.equal(
      parseProvider("claude", log({ type: "result", is_error: true, result }))
        .limited,
      false,
      result,
    );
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

// The event order of a real Codex turn that lost its WebSocket and recovered.
const reconnectText = (attempt: number) =>
  `Reconnecting... ${attempt}/5 (stream disconnected before completion: websocket closed by server before response.completed)`;
const reconnects = [
  { type: "thread.started", thread_id: "native" },
  { type: "turn.started" },
  ...[2, 3, 4, 5].map((attempt) => ({
    type: "error",
    message: reconnectText(attempt),
  })),
];
const fallback = {
  type: "item.completed",
  item: {
    id: "item_0",
    type: "error",
    message: "Falling back from WebSockets to HTTPS transport...",
  },
};
const work = [
  {
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "Checking the parser." },
  },
  {
    type: "item.completed",
    item: {
      id: "item_2",
      type: "command_execution",
      command: "npm test",
      exit_code: 0,
    },
  },
  {
    type: "item.completed",
    item: { id: "item_3", type: "agent_message", text: "Fixed the parser." },
  },
];
const completedTurn = {
  type: "turn.completed",
  usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 },
};

test("Codex reconnect notices followed by turn.completed neither fail the run nor leave an error", () => {
  const result = parseProvider(
    "codex",
    log(...reconnects, fallback, ...work, completedTurn),
  );
  assert.equal(result.failed, false);
  assert.equal(result.error, undefined);
  assert.equal(result.limited, false);
  assert.equal(result.output, "Fixed the parser.");
  assert.equal(result.nativeId, "native");
  assert.equal(result.usage?.input, 60);
});

test("Codex reconnect notices stay visible in the activity log", () => {
  const entries = [...reconnects, fallback].flatMap((event) =>
    activityEvents("codex", JSON.stringify(event)),
  );
  assert.deepEqual(
    entries.filter((entry) => entry.kind === "error").map((e) => e.title),
    [
      ...[2, 3, 4, 5].map(reconnectText),
      "Falling back from WebSockets to HTTPS transport...",
    ],
  );
});

test("Codex turn.failed after reconnect notices fails the run with its own error", () => {
  const failure = {
    type: "turn.failed",
    error: { message: "stream disconnected: retries exhausted" },
  };
  const result = parseProvider(
    "codex",
    log(...reconnects, fallback, ...work, failure),
  );
  assert.equal(result.failed, true);
  assert.equal(result.error, "stream disconnected: retries exhausted");
  assert.equal(result.output, "Fixed the parser.");
  // A failed turn is not undone by anything else the same log reports.
  const later = parseProvider(
    "codex",
    log(...reconnects, failure, completedTurn),
  );
  assert.equal(later.failed, true);
  assert.equal(later.error, "stream disconnected: retries exhausted");
});

test("a Codex run ending on error events fails and keeps the last error's text", () => {
  for (const events of [
    reconnects,
    [...reconnects, fallback, ...work],
    [...reconnects.slice(0, 2), ...work, ...reconnects.slice(2)],
  ]) {
    const result = parseProvider("codex", log(...events));
    assert.equal(result.failed, true);
    assert.equal(result.error, reconnectText(5));
  }
  // An error after the turn completed is not covered by that completion.
  const after = parseProvider(
    "codex",
    log(...work, completedTurn, { type: "error", message: "Lost the thread" }),
  );
  assert.equal(after.failed, true);
  assert.equal(after.error, "Lost the thread");
});

test("Codex usage limits count only when the error events are not recovered from", () => {
  const limit = { type: "error", message: "You've hit your usage limit." };
  const stopped = parseProvider("codex", log(...reconnects, limit));
  assert.equal(stopped.failed, true);
  assert.equal(stopped.limited, true);
  assert.equal(stopped.error, "You've hit your usage limit.");
  const recovered = parseProvider(
    "codex",
    log(...reconnects, limit, ...work, completedTurn),
  );
  assert.equal(recovered.failed, false);
  assert.equal(recovered.limited, false);
  assert.equal(recovered.error, undefined);
});

test("a recovered Codex turn without a reply still fails as having no response", () => {
  const result = parseProvider("codex", log(...reconnects, completedTurn));
  assert.equal(result.failed, true);
  assert.equal(result.error, "Provider returned no response");
  assert.equal(result.output, "");
});

test("only the current run's log decides a resumed Codex thread's outcome", () => {
  // Each run of a thread has its own log, with the same thread_id throughout.
  const failure = {
    type: "turn.failed",
    error: { message: "Connection lost" },
  };
  const failedRun = log(...reconnects, failure);
  const completedRun = log(...reconnects, ...work, completedTurn);

  const earlier = parseProvider("codex", failedRun);
  const resumed = parseProvider("codex", completedRun);
  assert.equal(earlier.failed, true);
  assert.equal(resumed.failed, false);
  assert.equal(resumed.error, undefined);
  assert.equal(resumed.nativeId, earlier.nativeId);

  const resumedAgain = parseProvider("codex", failedRun);
  assert.equal(resumedAgain.failed, true);
  assert.equal(resumedAgain.error, "Connection lost");
  assert.equal(resumedAgain.nativeId, resumed.nativeId);
});

test("live provider events expose native identity before completion for crash recovery", () => {
  assert.deepEqual(
    lineProgress(
      "claude",
      log({ type: "system", session_id: "claude-native" }),
    ),
    { nativeId: "claude-native" },
  );
  assert.deepEqual(
    lineProgress(
      "codex",
      log({ type: "thread.started", thread_id: "codex-native" }),
    ),
    { nativeId: "codex-native" },
  );
  assert.deepEqual(
    lineProgress(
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
    lineProgress(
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
    closing: 49_436,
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

test("Claude usage adds up every result a run emits", () => {
  // A background command that ends after the first result starts another round
  // with its own result, which covers only the requests since the one before.
  const result = (turns: number, scale: number) => ({
    type: "result",
    subtype: "success",
    result: "Done",
    num_turns: turns,
    usage: {
      input_tokens: scale,
      cache_read_input_tokens: 10 * scale,
      cache_creation_input_tokens: 2 * scale,
      output_tokens: 3 * scale,
      output_tokens_details: { thinking_tokens: scale },
    },
  });
  const usage = (...events: unknown[]) =>
    parseProvider("claude", log(...events)).usage;
  const once = {
    input: 100,
    cacheRead: 1000,
    cacheWrite: 200,
    output: 300,
    reasoning: 100,
    calls: 2,
  };
  assert.deepEqual(usage(result(2, 100)), once);
  assert.deepEqual(usage(result(2, 100), result(1, 5)), {
    input: 105,
    cacheRead: 1050,
    cacheWrite: 210,
    output: 315,
    reasoning: 105,
    calls: 3,
  });
  // A result without usage or turns leaves the earlier totals as they are.
  assert.deepEqual(
    usage(result(2, 100), { type: "result", result: "Done" }),
    once,
  );
  // Streamed requests still give the call count and context sizes.
  assert.deepEqual(
    usage(
      ...request("a", 1000, 200, 300),
      result(1, 100),
      ...request("b", 50, 10, 15),
      result(1, 5),
    ),
    {
      input: 105,
      cacheRead: 1050,
      cacheWrite: 210,
      output: 315,
      reasoning: 105,
      calls: 2,
      peakContext: 1202,
      closing: 62,
      opening: { prompt: 1202, cacheRead: 1000 },
    },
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
    closing: 3000,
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

// Shapes as codex exec 0.162 writes its rollout.
const codexTurn = (prompt: string, command: string, output: string) => [
  {
    type: "response_item",
    payload: {
      type: "message",
      role: "developer",
      content: [
        {
          type: "input_text",
          text: "<system_instructions>" + "s".repeat(3996),
        },
      ],
    },
  },
  {
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: prompt }],
    },
  },
  {
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      call_id: command,
      name: "exec",
      input: `text(await tools.exec_command({cmd:"${command}",max_output_tokens:20000}))`,
    },
  },
  {
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: command,
      output: [{ type: "input_text", text: output }],
    },
  },
  {
    type: "response_item",
    payload: {
      type: "reasoning",
      summary: [],
      encrypted_content: "e".repeat(800),
    },
  },
  {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "a".repeat(400) }],
    },
  },
  { type: "event_msg", payload: { type: "token_count", info: null } },
];

test("a Codex rollout shows what the thread holds, split at where the run began", () => {
  const prompt = "p".repeat(4000);
  const earlier = log(
    {
      type: "session_meta",
      payload: { base_instructions: { text: "b".repeat(22_000) } },
    },
    ...codexTurn(prompt, "cat /context/context.json", "c".repeat(8000)),
    ...codexTurn(prompt, "cat internal/place/place.go", "g".repeat(36_000)),
  );
  const rollout = `${earlier}\n${log(
    ...codexTurn(prompt, "rg -n Search internal", "r".repeat(12_000)),
  )}`;
  const conversation = codexConversation(
    rollout,
    Buffer.byteLength(earlier) + 1,
  );
  assert.equal(conversation.system, 5500);
  const part = (when: string, name: string) =>
    conversation.parts.find((p) => p.when === when && p.name === name);
  assert.deepEqual(part("earlier", "Shell results"), {
    name: "Shell results",
    when: "earlier",
    tokens: 9000,
    items: 1,
  });
  assert.equal(part("earlier", "Context files results")?.tokens, 2000);
  assert.equal(part("earlier", "Workbench instructions")?.items, 2);
  assert.equal(part("earlier", "Harness instructions")?.tokens, 2008);
  assert.equal(part("earlier", "Reasoning")?.tokens, 400);
  assert.equal(part("current", "Shell results")?.tokens, 3000);
  assert.equal(part("current", "Workbench instructions")?.items, 1);
  assert.ok(part("current", "Agent tool calls"));
  assert.deepEqual(conversation.largest.slice(0, 2), [
    {
      name: "Shell: cat internal/place/place.go",
      when: "earlier",
      tokens: 9000,
    },
    { name: "Shell: rg -n Search internal", when: "current", tokens: 3000 },
  ]);
  // Compaction replaces what came before with its replacement history.
  const compacted = codexConversation(
    `${earlier}\n${log({
      type: "compacted",
      payload: {
        message: "",
        replacement_history: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "s".repeat(2000) }],
          },
        ],
      },
    })}`,
    0,
  );
  assert.equal(compacted.compacted, true);
  assert.deepEqual(
    compacted.parts.map((p) => [p.name, p.tokens]),
    [["Workbench instructions", 500]],
  );
  // It happened this run, and is not reported again by a run after it.
  assert.deepEqual(compacted.compaction, { count: 1 });
  const before = `${earlier}\n${log(
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 240_000 } },
      },
    },
    { type: "compacted", payload: { message: "Summary" } },
  )}`;
  assert.deepEqual(codexConversation(before, 0).compaction, {
    count: 1,
    preTokens: 240_000,
  });
  const later = codexConversation(before, Buffer.byteLength(before));
  assert.equal(later.compacted, true);
  assert.equal(later.compaction, undefined);
});

test("a Claude transcript shows what the conversation holds, with reasoning from measured output", () => {
  const assistant = (id: string, output: number, block: object) => ({
    type: "assistant",
    message: { id, usage: { output_tokens: output }, content: [block] },
  });
  const earlier = log(
    {
      type: "attachment",
      attachment: {
        type: "prompt_snapshot",
        systemPrompt: ["x".repeat(20_000)],
      },
    },
    { type: "user", message: { role: "user", content: "p".repeat(4000) } },
    // Thinking is stored without its text; the message's output covers it.
    assistant("m1", 900, {
      type: "thinking",
      thinking: "",
      signature: "s".repeat(5000),
    }),
    assistant("m1", 900, {
      type: "tool_use",
      id: "t1",
      name: "Bash",
      input: { command: "cat /context/context.json" },
    }),
    {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "c".repeat(8000) },
        ],
      },
    },
  );
  const transcript = `${earlier}\n${log(
    {
      type: "attachment",
      attachment: { type: "total_tokens_reminder", text: "r".repeat(400) },
    },
    { type: "user", message: { role: "user", content: "p".repeat(4000) } },
    assistant("m2", 50, {
      type: "tool_use",
      id: "t2",
      name: "Read",
      input: { file_path: "/repo/a.ts" },
    }),
    {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t2",
            content: [
              { type: "text", text: "a".repeat(20_000) },
              { type: "image", source: {} },
            ],
          },
        ],
      },
    },
    assistant("m3", 120, { type: "text", text: "d".repeat(400) }),
  )}`;
  const conversation = claudeConversation(
    transcript,
    Buffer.byteLength(earlier) + 1,
  );
  assert.equal(conversation.system, 5001);
  const part = (when: string, name: string) =>
    conversation.parts.find((p) => p.when === when && p.name === name)?.tokens;
  assert.equal(part("earlier", "Context files results"), 2000);
  assert.equal(part("earlier", "Workbench instructions"), 1000);
  // 900 output less the ~10-token tool call.
  assert.equal(part("earlier", "Reasoning"), 890);
  assert.equal(part("current", "Read results"), 5000 + 1600);
  assert.equal(part("current", "Harness reminders"), 100);
  // 50 less the ~7-token Read call, and 120 less the 100-token message.
  assert.equal(part("current", "Reasoning"), 43 + 20);
  assert.deepEqual(conversation.largest[0], {
    name: "Read · /repo/a.ts",
    when: "current",
    tokens: 6600,
  });
  // After a compaction boundary only what follows counts.
  const compacted = claudeConversation(
    `${transcript}\n${log(
      { type: "system", subtype: "compact_boundary" },
      {
        type: "user",
        isCompactSummary: true,
        message: { role: "user", content: "s".repeat(6000) },
      },
    )}`,
    0,
  );
  assert.equal(compacted.compacted, true);
  assert.deepEqual(
    compacted.parts.map((p) => [p.name, p.tokens]),
    [["Compaction summary", 1500]],
  );
  assert.deepEqual(compacted.compaction, { count: 1 });
  const boundary = `${transcript}\n${log({
    type: "system",
    subtype: "compact_boundary",
    compactMetadata: { trigger: "auto", preTokens: 967_000 },
  })}`;
  assert.deepEqual(claudeConversation(boundary, 0).compaction, {
    count: 1,
    preTokens: 967_000,
  });
  assert.equal(
    claudeConversation(boundary, Buffer.byteLength(boundary)).compaction,
    undefined,
  );
});

test("a turn's largest request is grouped into the system prompt, earlier turns, this turn and the rest", () => {
  const parts = conversationBreakdown({
    usage: {
      input: 0,
      cacheRead: 50_000,
      cacheWrite: 0,
      output: 400,
      reasoning: 0,
      peakContext: 56_833,
    },
    context: {
      bytes: 10_000,
      promptBytes: 4000,
      resumed: true,
      messages: 1,
      artifacts: 0,
      conversation: {
        system: 5500,
        parts: [
          { name: "Shell results", when: "earlier", tokens: 20_000, items: 6 },
          {
            name: "Context files results",
            when: "earlier",
            tokens: 10_000,
            items: 4,
          },
          {
            name: "Context files results",
            when: "current",
            tokens: 2700,
            items: 1,
          },
        ],
        largest: [],
      },
    },
  })!;
  assert.deepEqual(
    parts.map((p) => [p.group, p.name, p.tokens, p.items]),
    [
      ["harness", "Harness system prompt", 5500, undefined],
      ["earlier", "Shell results", 20_000, 6],
      ["earlier", "Context files results", 10_000, 4],
      ["current", "Context files results", 2700, 1],
      ["rest", "Tool definitions and estimate error", 18_633, undefined],
    ],
  );
  assert.equal(
    conversationBreakdown({ usage: undefined, context: undefined }),
    undefined,
  );
});

test("long commands get bounded names that completion accepts", () => {
  const command = `cd /repo && ${"npm test -- --grep 'a very long pattern' ".repeat(12)}`;
  const claude = claudeConversation(
    log(
      {
        type: "assistant",
        message: {
          id: "m",
          usage: { output_tokens: 10 },
          content: [
            { type: "tool_use", id: "t", name: "Bash", input: { command } },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t",
              content: "x".repeat(4000),
            },
          ],
        },
      },
    ),
    0,
  );
  const codex = codexConversation(
    log(
      {
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "c",
          name: `mcp_${"tool".repeat(100)}`,
          arguments: JSON.stringify({ command }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "c",
          output: "y".repeat(4000),
        },
      },
    ),
    0,
  );
  for (const conversation of [claude, codex]) {
    assert.equal(conversation.largest.length, 1);
    for (const { name } of [...conversation.parts, ...conversation.largest])
      assert.ok(name.length <= 200, name);
    const context = executionContextSchema.parse({
      bytes: 1,
      promptBytes: 1,
      resumed: false,
      messages: 1,
      artifacts: 0,
      conversation,
    });
    assert.deepEqual(context.conversation, conversation);
  }
  assert.match(claude.largest[0].name, /^Bash · cd \/repo && npm test.*…$/);
});

test("progressFromEvent, reviewVerdict, and entries narrow catch blocks to JSON parsing only", () => {
  assert.deepEqual(lineProgress("claude", "not-json"), {});
  assert.deepEqual(lineProgress("claude", "null"), {});
  assert.deepEqual(lineProgress("claude", "[]"), {});
  assert.deepEqual(
    lineProgress(
      "claude",
      JSON.stringify({
        session_id: "s-1",
        type: "stream_event",
        event: { delta: { type: "text_delta", text: "hi" } },
      }),
    ),
    { nativeId: "s-1", reply: "hi" },
  );

  assert.equal(reviewVerdict("not-json"), undefined);
  assert.equal(reviewVerdict("null"), undefined);
  assert.equal(reviewVerdict("[1, 2]"), undefined);

  const line1 = JSON.stringify({ type: "one" });
  const raw = `${line1}\nnot-json\nnull\n${JSON.stringify({ type: "two" })}`;
  const seen: { type: unknown; when: string }[] = [];
  for (const { e, when } of entries(raw, Buffer.byteLength(line1) + 1)) {
    seen.push({ type: e.type, when });
  }
  assert.deepEqual(seen, [
    { type: "one", when: "earlier" },
    { type: "two", when: "current" },
  ]);

  assert.throws(() => {
    for (const _ of entries(line1, 0)) throw new Error("consumer failure");
  }, /consumer failure/);
});

test("TailBuffer preserves exact trailing bytes and tracks truncation", () => {
  const buf = new TailBuffer(10);
  buf.append("abc");
  buf.append("defgh");
  assert.equal(buf.truncated, false);
  assert.equal(buf.toString(), "abcdefgh");
  buf.append("ij");
  assert.equal(buf.truncated, false);
  assert.equal(buf.toString(), "abcdefghij");
  buf.append("k");
  assert.equal(buf.truncated, true);
  assert.equal(buf.toString(), "bcdefghijk");
  buf.append("0123456789XYZ");
  assert.equal(buf.truncated, true);
  assert.equal(buf.toString(), "3456789XYZ");
});

test("ProviderStream matches parseProvider incrementally and suppresses auth-failure detection once truncated", () => {
  const lines = [
    JSON.stringify({ type: "system", session_id: "s-inc", model: "opus" }),
    JSON.stringify({
      type: "stream_event",
      event: {
        type: "message_start",
        message: {
          id: "m1",
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Hello world" }] },
    }),
    "null",
    "non-json notice",
    JSON.stringify({
      type: "result",
      is_error: false,
      result: "Done.",
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  ];
  const stream = new ProviderStream("claude", 200);
  for (const line of lines) {
    stream.appendRaw(line + "\n");
    stream.line(line);
  }
  assert.deepEqual(
    stream.finish(""),
    parseProvider("claude", lines.join("\n")),
  );

  const authLog = JSON.stringify({
    type: "result",
    is_error: true,
    duration_api_ms: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
    result:
      "Failed to authenticate: OAuth session expired and could not be refreshed",
  });
  const small = new ProviderStream("claude", 10_000);
  small.appendRaw(authLog);
  small.line(authLog);
  assert.equal(small.isPreInferenceAuthFailure(""), true);
  const truncated = new ProviderStream("claude", 20);
  truncated.appendRaw(authLog);
  truncated.line(authLog);
  assert.equal(truncated.isPreInferenceAuthFailure(""), false);
});

test("streamConversationLog and harnessLogSize match batch parsers across multi-byte UTF-8 lines", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-log-stream-"));
  try {
    const codexDir = resolve(root, ".codex", "sessions", "2026", "12", "25");
    const claudeDir = resolve(root, ".claude", "projects", "p");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const codexId = "11111111-1111-1111-1111-111111111111";
    const earlierCodex = log(
      {
        type: "session_meta",
        payload: { base_instructions: { text: "sys" } },
      },
      ...codexTurn("Earlier 🚀 " + "é".repeat(40), "ls", "out"),
      tokenCount(1000, 1000),
    );
    const currentCodex = log(
      ...codexTurn("Current 🎉 " + "日本語".repeat(20), "pwd", "ok"),
      tokenCount(3000, 2000),
    );
    const codexFull = `${earlierCodex}\n${currentCodex}\n`;
    const codexPath = resolve(codexDir, `rollout-2026-${codexId}.jsonl`);
    writeFileSync(codexPath, codexFull);
    const startBytes = Buffer.byteLength(earlierCodex) + 1;

    assert.equal(
      harnessLogSize(root, "codex", codexId),
      Buffer.byteLength(codexFull),
    );
    const usageReader = codexRolloutUsageReader();
    const convReader = codexConversationReader();
    await streamConversationLog(codexPath, startBytes, (e, when) => {
      usageReader.entry(e, when);
      convReader.entry(e, when);
    });
    assert.deepEqual(
      usageReader.finish(),
      codexRolloutUsage(earlierCodex, currentCodex),
    );
    assert.deepEqual(
      convReader.finish(),
      codexConversation(codexFull, startBytes),
    );

    const claudePath = resolve(claudeDir, "claude-conv.jsonl");
    const earlierClaude = log({
      type: "user",
      message: { role: "user", content: "earlier € " + "x".repeat(65_500) },
    });
    const currentClaude = log({
      type: "assistant",
      message: {
        id: "m1",
        usage: { output_tokens: 50 },
        content: [{ type: "text", text: "done ✅" }],
      },
    });
    const claudeFull = `${earlierClaude}\n${currentClaude}`;
    writeFileSync(claudePath, claudeFull);
    const claudeStart = Buffer.byteLength(earlierClaude) + 1;
    const claudeReader = claudeConversationReader();
    await streamConversationLog(claudePath, claudeStart, (e, when) =>
      claudeReader.entry(e, when),
    );
    assert.deepEqual(
      claudeReader.finish(),
      claudeConversation(claudeFull, claudeStart),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("streamConversationLog streams multi-MiB lines without Buffer.concat and preserves split UTF-8", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-log-large-"));
  try {
    const path = resolve(root, "large.jsonl");
    const chunkSize = 64 * 1024;
    const prefix = '{"type":"large","text":"';
    // Place a 4-byte emoji so it straddles the first 64 KiB chunk boundary.
    const padBeforeEmoji = chunkSize - Buffer.byteLength(prefix) - 2;
    const largeText =
      "a".repeat(padBeforeEmoji) + "🚀" + "x".repeat(2 * 1024 * 1024);
    const firstLine = JSON.stringify({ type: "large", text: largeText });
    const secondLine = JSON.stringify({ type: "after", text: "ok ✅" });
    const payload = `${firstLine}\n${secondLine}\n`;
    writeFileSync(path, payload);
    const start = Buffer.byteLength(firstLine) + 1;

    const seen: { type: unknown; when: string; text: string }[] = [];
    const originalConcat = Buffer.concat;
    let concatCalls = 0;
    Buffer.concat = ((...args: Parameters<typeof Buffer.concat>) => {
      concatCalls++;
      return originalConcat(...args);
    }) as typeof Buffer.concat;
    try {
      await streamConversationLog(path, start, (e, when) => {
        seen.push({ type: e.type, when, text: String(e.text) });
      });
    } finally {
      Buffer.concat = originalConcat;
    }

    assert.equal(concatCalls, 0);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].type, "large");
    assert.equal(seen[0].when, "earlier");
    assert.equal(seen[0].text, largeText);
    assert.deepEqual(seen[1], {
      type: "after",
      when: "current",
      text: "ok ✅",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reviews are held to the verdict's schema by the harnesses that can", () => {
  const outputSchema = {
    json: JSON.stringify(reviewOutputSchema),
    file: "/context/review-schema.json",
  };
  const args = (harness: "claude" | "codex" | "antigravity", schema = true) =>
    harnessArgs(
      {
        harness,
        model: "m",
        sessionId: "native",
        ...(schema && { outputSchema }),
      },
      "Review",
    );
  const claude = args("claude");
  assert.equal(claude[claude.indexOf("--json-schema") + 1], outputSchema.json);
  const codex = args("codex");
  assert.equal(codex[codex.indexOf("--output-schema") + 1], outputSchema.file);
  assert.deepEqual(args("antigravity"), args("antigravity", false));
  for (const harness of ["claude", "codex"] as const)
    assert.ok(!args(harness, false).some((a) => a.endsWith("-schema")));
  assert.deepEqual(
    Object.values(harnesses).map((h) => [h.id, h.outputSchema]),
    [
      ["codex", true],
      ["claude", true],
      ["antigravity", false],
    ],
  );
});

test("the verdict schema is strict, and what it allows parses", () => {
  // Codex's strict mode needs every object closed with every key required.
  const strict = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const o = node as Record<string, unknown>;
    if (o.type === "object") {
      assert.equal(o.additionalProperties, false);
      assert.deepEqual(o.required, Object.keys(o.properties as object));
    }
    Object.values(o).forEach(strict);
  };
  strict(reviewOutputSchema);
  const verdict = {
    items: [
      {
        id: "F1",
        severity: "P1",
        introduced: true,
        text: "x.ts:1 bug",
        evidence: null,
      },
    ],
    prior: null,
    notes: [],
    summary: "",
    validation: [],
  };
  assert.deepEqual(
    Object.keys(verdict),
    Object.keys(reviewOutputSchema.properties),
  );
  assert.deepEqual(reviewVerdict(JSON.stringify(verdict)), {
    passed: false,
    findings: ["F1 (P1): x.ts:1 bug"],
    items: [{ id: "F1", severity: "P1", introduced: true, text: "x.ts:1 bug" }],
    notes: [],
    validation: [],
  });
  assert.deepEqual(
    reviewVerdict(
      JSON.stringify({
        ...verdict,
        prior: [{ id: "F1", status: "fixed", why: null }],
        notes: null,
        summary: null,
        validation: null,
      }),
    )?.prior,
    [{ id: "F1", status: "fixed" }],
  );
});

test("Claude's validated output is the review's reply, and prose still falls back to text", () => {
  const verdict = '{"items":[],"notes":[]}';
  const run = (result: string) =>
    parseProvider(
      "claude",
      log(text("Checking."), { type: "result", subtype: "success", result }),
    ).output;
  assert.equal(reviewVerdict(run(verdict))?.passed, true);
  assert.equal(reviewVerdict(run(`Done.\n${verdict}`))?.passed, true);
  assert.equal(reviewVerdict(run("Looks fine")), undefined);
});

test("only a rated review recorded as passing, and passing still, is reused", () => {
  const p1 = { id: "F1", severity: "P1", introduced: true, text: "x.ts:1" };
  const stored = (v: object) => storedReview(JSON.stringify(v));
  const passing = { passed: true, findings: [] };
  assert.equal(stored({ ...passing, items: [] })?.passed, true);
  for (const v of [
    // Saved before ratings, or before today's ids.
    passing,
    { ...passing, items: [{ ...p1, id: "1", severity: "P3" }] },
    // A late P1 without a reproduction passed under the earlier protocol.
    { ...passing, items: [{ ...p1, late: true }] },
    // Recorded as failing, though today's bar would pass its items.
    { passed: false, findings: ["F1 (P0): x"], items: [] },
    { passed: true, items: [] },
    [],
  ])
    assert.equal(stored(v), undefined, JSON.stringify(v));
  for (const content of ["", "not json", "null"])
    assert.equal(storedReview(content), undefined);
});
