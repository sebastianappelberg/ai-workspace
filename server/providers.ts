import type {
  ActivityKind,
  ConversationLog,
  ConversationPart,
  Provider,
  PriorFinding,
  ReviewFinding,
  ReviewVerdict,
  TokenUsage,
} from "../shared/types.ts";
import {
  blocks,
  findingLine,
  priorStatuses,
  reproductions,
  reviewId,
  reviewLimits,
  severities,
} from "../shared/review.ts";
import { addUsage, estimateTokens, promptTokens } from "../shared/usage.ts";
export interface ProviderResult {
  output: string;
  nativeId?: string;
  failed: boolean;
  limited: boolean;
  /** When a limited run's exhausted window resets, as the provider reported it (ISO). */
  resetAt?: string;
  actualModel?: string;
  error?: string;
  usage?: TokenUsage;
}
type Tokens = Omit<TokenUsage, "calls" | "peakContext" | "closing" | "opening">;
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const claudeTokens = (u: any, into?: Tokens): Tokens => ({
  input:
    u?.input_tokens === undefined ? (into?.input ?? 0) : count(u.input_tokens),
  cacheRead:
    u?.cache_read_input_tokens === undefined
      ? (into?.cacheRead ?? 0)
      : count(u.cache_read_input_tokens),
  cacheWrite:
    u?.cache_creation_input_tokens === undefined
      ? (into?.cacheWrite ?? 0)
      : count(u.cache_creation_input_tokens),
  output:
    u?.output_tokens === undefined
      ? (into?.output ?? 0)
      : count(u.output_tokens),
  reasoning:
    u?.output_tokens_details?.thinking_tokens === undefined
      ? (into?.reasoning ?? 0)
      : count(u.output_tokens_details.thinking_tokens),
});
// Codex counts cached and cache-written tokens as part of input_tokens.
function codexTokens(u: any): Tokens {
  const cacheRead = count(u?.cached_input_tokens),
    cacheWrite = count(u?.cache_write_input_tokens);
  return {
    input: Math.max(0, count(u?.input_tokens) - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    output: count(u?.output_tokens),
    reasoning: count(u?.reasoning_output_tokens),
  };
}
const withRequests = (total: Tokens, requests: Tokens[], calls?: number) => ({
  ...total,
  ...(requests.length || calls ? { calls: requests.length || calls } : {}),
  ...(requests.length
    ? {
        peakContext: Math.max(...requests.map(promptTokens)),
        closing: promptTokens(requests.at(-1)!),
        opening: {
          prompt: promptTokens(requests[0]),
          cacheRead: requests[0].cacheRead,
        },
      }
    : {}),
});
/**
 * Counts tokens from harness output one line at a time, so long runs keep
 * every request. Claude reports each request in its message_start and
 * message_delta stream events; its assistant events repeat a request's usage
 * per content block, before the final output count, so they are ignored.
 * Claude's result usage covers this run only, while its cost and modelUsage
 * accumulate over a resumed conversation. Codex's turn.completed usage is the
 * thread's running total, so it is this run's usage only for a new thread;
 * codexRolloutUsage measures resumed threads.
 */
export class UsageMeter {
  private requests = new Map<string, Tokens>();
  private current?: Tokens;
  private total?: Tokens;
  private turns?: number;
  constructor(private harness: Provider) {}
  line(line: string) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (!e || typeof e !== "object") return;
    if (this.harness === "codex") {
      if (e.type === "turn.completed" && e.usage)
        this.total = codexTokens(e.usage);
      return;
    }
    const event = e.type === "stream_event" ? e.event : undefined;
    if (event?.type === "message_start" && event.message?.usage) {
      this.current = claudeTokens(event.message.usage);
      this.requests.set(
        String(event.message.id ?? this.requests.size),
        this.current,
      );
    } else if (event?.type === "message_delta" && event.usage && this.current)
      // Delta usage is cumulative for the message, so it replaces earlier counts.
      Object.assign(this.current, claudeTokens(event.usage, this.current));
    else if (e.type === "result" && e.usage) {
      this.total = claudeTokens(e.usage);
      if (typeof e.num_turns === "number") this.turns = e.num_turns;
    }
  }
  usage(): TokenUsage | undefined {
    const requests = [...this.requests.values()];
    const total =
      this.total ??
      requests.reduce<Tokens | undefined>(
        (sum, r) => addUsage(sum, r) as Tokens,
        undefined,
      );
    return total && withRequests(total, requests, this.turns);
  }
}
/**
 * One run's usage from a Codex rollout file, given its content before the run
 * ("" for a new thread) and what the run appended. Its token_count events carry
 * the thread's running total and the latest request's usage; the run's share is
 * its last total minus the last total before it.
 */
export function codexRolloutUsage(
  before: string,
  appended: string,
): TokenUsage | undefined {
  const counts = (text: string) =>
    text.split("\n").flatMap((line) => {
      try {
        const e = JSON.parse(line);
        const info =
          e?.type === "event_msg" &&
          e.payload?.type === "token_count" &&
          e.payload.info;
        return info?.total_token_usage ? [info] : [];
      } catch {
        return [];
      }
    });
  const previous = counts(before).at(-1)?.total_token_usage;
  let first: any, last: any;
  const requests: Tokens[] = [];
  for (const info of counts(appended)) {
    // Rate-limit updates repeat the latest count without a new request.
    if (last && JSON.stringify(last) === JSON.stringify(info.total_token_usage))
      continue;
    first ??= info.total_token_usage;
    last = info.total_token_usage;
    if (info.last_token_usage)
      requests.push(codexTokens(info.last_token_usage));
  }
  if (!last) return;
  const end = codexTokens(last);
  // A thread whose total restarted on resume has nothing to subtract.
  if (!previous || count(first.input_tokens) < count(previous.input_tokens))
    return withRequests(end, requests);
  const base = codexTokens(previous);
  return withRequests(
    Object.fromEntries(
      Object.entries(end).map(([k, v]) => [
        k,
        Math.max(0, v - base[k as keyof Tokens]),
      ]),
    ) as Tokens,
    requests,
  );
}
/** Requests count an image at roughly this many tokens. */
const imageTokens = 1600;
const contextRead = (input: unknown) =>
  /\/context\//.test(
    typeof input === "string" ? input : JSON.stringify(input ?? ""),
  );
const snippet = (text: string) =>
  text.replace(/\s+/g, " ").trim().slice(0, 100);
const textTokens = (text: unknown) =>
  estimateTokens(
    Buffer.byteLength(
      typeof text === "string" ? text : JSON.stringify(text ?? ""),
    ),
  );
/** Names stay well inside the 300 characters completion accepts. */
const label = (text: string) =>
  text.length > 200 ? `${text.slice(0, 199)}…` : text;
/** Tallies a conversation log by source, split where this run began. */
class Tally {
  private parts = new Map<string, ConversationPart>();
  private items: ConversationLog["largest"] = [];
  private compacted = false;
  private compaction?: NonNullable<ConversationLog["compaction"]>;
  system?: number;
  add(name: string, when: Turn, tokens: number, item?: string) {
    name = label(name);
    const key = `${when}:${name}`;
    const part = this.parts.get(key) ?? { name, when, tokens: 0, items: 0 };
    part.tokens += tokens;
    part.items += 1;
    this.parts.set(key, part);
    if (item && tokens) this.items.push({ name: label(item), when, tokens });
  }
  /** After compaction, only what follows is in the conversation. */
  compact(when: Turn, preTokens?: number) {
    this.parts.clear();
    this.items = [];
    this.compacted = true;
    if (when === "current")
      this.compaction = {
        count: (this.compaction?.count ?? 0) + 1,
        ...(preTokens ? { preTokens } : {}),
      };
  }
  log(): ConversationLog {
    const bySize = (a: { tokens: number }, b: { tokens: number }) =>
      b.tokens - a.tokens;
    return {
      ...(this.system ? { system: this.system } : {}),
      parts: [...this.parts.values()]
        .filter((p) => p.tokens)
        .sort(bySize)
        .slice(0, 100),
      largest: this.items.sort(bySize).slice(0, 8),
      ...(this.compacted ? { compacted: true } : {}),
      ...(this.compaction ? { compaction: this.compaction } : {}),
    };
  }
}
type Turn = ConversationPart["when"];
/** Log entries with whether they precede this run, which began at byte `start`. */
function* entries(log: string, start: number) {
  let position = 0;
  for (const line of log.split("\n")) {
    const when: Turn = position < start ? "earlier" : "current";
    position += Buffer.byteLength(line) + 1;
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object") yield { e, when };
    } catch {}
  }
}
/**
 * What a Codex thread holds, from its rollout: the system prompt, the
 * harness's own instructions, the workbench prompt, AGENTS.md, what each tool
 * returned, the agent's tool calls, messages and carried reasoning. Tool
 * definitions are not recorded. Sizes are estimates.
 */
export function codexConversation(
  rollout: string,
  start: number,
): ConversationLog {
  const tally = new Tally();
  const calls = new Map<string, { name: string; label: string }>();
  const item = (p: any, when: Turn) => {
    const type = String(p?.type ?? "");
    if (type === "message") {
      const text = (Array.isArray(p.content) ? p.content : [])
        .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
        .join("");
      const name =
        p.role === "assistant"
          ? "Agent messages"
          : p.role === "developer" || /^\s*<environment_context>/.test(text)
            ? "Harness instructions"
            : /^\s*(# AGENTS\.md|<user_instructions>)/.test(text)
              ? "AGENTS.md"
              : "Workbench instructions";
      tally.add(name, when, textTokens(text));
    } else if (/(^|_)call$/.test(type) && type !== "web_search_call") {
      const input = String(
        p.input ?? p.arguments ?? JSON.stringify(p.action ?? ""),
      );
      const command =
        /"?cmd"?\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1] ??
        /"?command"?\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(input)?.[1] ??
        input;
      const name = contextRead(input)
        ? "Context files"
        : p.name === "apply_patch"
          ? "File edits"
          : /^(exec|shell|exec_command|local_shell|container\.exec)$/.test(
                String(p.name ?? "local_shell"),
              )
            ? "Shell"
            : String(p.name);
      calls.set(String(p.call_id), {
        name,
        label: `${name}: ${snippet(command.replace(/\\n/g, " "))}`,
      });
      tally.add("Agent tool calls", when, textTokens(input));
    } else if (type.endsWith("_call_output")) {
      const call = calls.get(String(p.call_id));
      const output = Array.isArray(p.output) ? p.output : [p.output];
      const tokens = output.reduce(
        (sum: number, o: any) =>
          sum +
          (o?.type === "input_image"
            ? imageTokens
            : textTokens(typeof o === "string" ? o : (o?.text ?? o))),
        0,
      );
      tally.add(`${call?.name ?? "Tool"} results`, when, tokens, call?.label);
    } else if (type === "reasoning")
      tally.add(
        "Reasoning",
        when,
        textTokens(p.encrypted_content ?? p.summary ?? ""),
      );
    else tally.add("Other", when, textTokens(p));
  };
  let lastPrompt: number | undefined;
  for (const { e, when } of entries(rollout, start)) {
    const p = e.payload;
    if (e.type === "event_msg" && p?.type === "token_count")
      lastPrompt = count(p.info?.last_token_usage?.input_tokens) || lastPrompt;
    else if (e.type === "session_meta") {
      const base = p?.base_instructions;
      if (base) tally.system = textTokens(base.text ?? base);
    } else if (e.type === "compacted") {
      tally.compact(when, lastPrompt);
      if (Array.isArray(p?.replacement_history))
        for (const x of p.replacement_history) item(x, when);
      else if (p?.message)
        tally.add("Compaction summary", when, textTokens(p.message));
    } else if (e.type === "response_item") item(p, when);
  }
  return tally.log();
}
/**
 * What a Claude conversation holds, from its session transcript: the system
 * prompt snapshot, the workbench prompt, harness reminders and context, what
 * each tool returned, and the agent's tool calls and messages. A message's
 * reasoning is its measured output less its text and tool calls, since
 * thinking is stored without its text. Tool definitions are not recorded.
 */
export function claudeConversation(
  transcript: string,
  start: number,
): ConversationLog {
  const tally = new Tally();
  const tools = new Map<string, { name: string; label: string }>();
  const messages = new Map<
    string,
    { when: Turn; output: number; written: number }
  >();
  const userText = (e: any, text: string, when: Turn) =>
    tally.add(
      e.isCompactSummary
        ? "Compaction summary"
        : /^\s*<system-reminder>/.test(text)
          ? "Harness reminders"
          : "Workbench instructions",
      when,
      textTokens(text),
    );
  for (const { e, when } of entries(transcript, start)) {
    const m = e.message;
    if (e.type === "system" && e.subtype === "compact_boundary") {
      tally.compact(when, count(e.compactMetadata?.preTokens));
      messages.clear();
    } else if (e.type === "attachment") {
      const a = e.attachment ?? {};
      if (a.type === "prompt_snapshot")
        tally.system = textTokens(a.systemPrompt ?? "");
      else {
        const { type: _, ...rest } = a;
        tally.add("Harness reminders", when, textTokens(a.text ?? rest));
      }
    } else if (e.type === "assistant" && m) {
      const id = String(m.id ?? messages.size);
      const message = messages.get(id) ?? { when, output: 0, written: 0 };
      message.output = count(m.usage?.output_tokens) || message.output;
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "text") {
          const tokens = textTokens(b.text);
          message.written += tokens;
          tally.add("Agent messages", when, tokens);
        } else if (b?.type === "tool_use") {
          const tokens = textTokens(b.input ?? {});
          message.written += tokens;
          tally.add("Agent tool calls", when, tokens);
          tools.set(String(b.id), {
            name: contextRead(b.input) ? "Context files" : String(b.name),
            label: toolSummary(String(b.name), b.input),
          });
        }
      }
      messages.set(id, message);
    } else if (e.type === "user" && m) {
      if (typeof m.content === "string") userText(e, m.content, when);
      else
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (b?.type === "tool_result") {
            const tool = tools.get(String(b.tool_use_id));
            const content = Array.isArray(b.content) ? b.content : [b.content];
            const tokens = content.reduce(
              (sum: number, c: any) =>
                sum +
                (c?.type === "image"
                  ? imageTokens
                  : textTokens(typeof c === "string" ? c : (c?.text ?? ""))),
              0,
            );
            tally.add(
              `${tool?.name ?? "Tool"} results`,
              when,
              tokens,
              tool?.label,
            );
          } else if (b?.type === "text") userText(e, String(b.text), when);
          else if (b?.type === "image") tally.add("Images", when, imageTokens);
        }
    }
  }
  for (const message of messages.values())
    tally.add(
      "Reasoning",
      message.when,
      Math.max(0, message.output - message.written),
    );
  return tally.log();
}
/** `stderr` identifies a Codex sign-in that could not be refreshed. */
export function parseProvider(
  harness: Provider,
  log: string,
  stderr = "",
): ProviderResult {
  let output = "",
    nativeId: string | undefined,
    failed = false,
    actualModel: string | undefined,
    error = "",
    partial = "",
    messages: string[] = [],
    completed = false,
    turnFailure = "",
    notice = "",
    // Claude's structured limit signals: the latest rate_limit_event's
    // rejection (with its reset) and a result that failed on a usage limit.
    rejected: { resetAt?: number } | undefined,
    limitError = false;
  const stray: string[] = [];
  const meter = new UsageMeter(harness);
  const message = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "message" in value)
      return message(value.message);
    return "";
  };
  for (const line of log.split("\n"))
    try {
      meter.line(line);
      const e = JSON.parse(line);
      if (harness === "codex") {
        nativeId = e.thread_id || nativeId;
        actualModel = e.model || actualModel;
        if (e.type === "item.completed" && e.item?.type === "agent_message")
          output = e.item.text;
        if (e.type === "turn.failed" || e.type === "error") {
          const text =
            message(e.error) ||
            message(e.message) ||
            "Provider execution failed";
          if (e.type === "error") notice = text;
          else turnFailure = text;
        }
        // Codex also reports `error` for what it recovers from, such as
        // "Reconnecting... 2/5", so only a run that never completes after one
        // fails on it. A failed turn stays failed.
        if (e.type === "turn.completed") notice = "";
      } else {
        nativeId = e.session_id || nativeId;
        actualModel =
          e.model || Object.keys(e.modelUsage || {})[0] || actualModel;
        if (e.type === "stream_event" && e.event?.delta?.type === "text_delta")
          partial += e.event.delta.text;
        if (e.type === "assistant") {
          const text = (e.message?.content || [])
            .filter((b: any) => b.type === "text")
            .map((b: any) => b.text)
            .join("\n\n");
          if (text) messages.push(text);
          partial = "";
        }
        if (e.type === "rate_limit_event" && e.rate_limit_info) {
          const info = e.rate_limit_info;
          // Only a rejection stops the run; allowed and allowed_warning
          // events are informational, and a later allowed event lifts it.
          rejected =
            info.status === "rejected"
              ? { resetAt: rejectedReset(info) }
              : undefined;
        }
        if (e.type === "result") {
          completed = true;
          limitError =
            !!e.is_error &&
            (e.api_error_status === 429 ||
              /usage_limit|rate_limit|quota/i.test(String(e.api_error ?? "")));
          if (e.is_error) {
            failed = true;
            error =
              (Array.isArray(e.errors)
                ? e.errors.map(message).filter(Boolean).join("\n")
                : "") ||
              message(e.error) ||
              message(e.result) ||
              "Provider execution failed";
          } else output = e.result || output;
        }
      }
    } catch {
      // Non-JSON output, such as a CLI usage-limit notice, is failure evidence.
      if (line.trim()) stray.push(line);
    }
  if (turnFailure || notice) {
    failed = true;
    error = turnFailure || notice;
  }
  if (harness === "claude") {
    output ||= [...messages, partial].filter(Boolean).join("\n\n");
    if (!completed) {
      failed = true;
      error ||= "Provider stopped before completing its response";
    }
  }
  if (!output) {
    failed = true;
    error ||= "Provider returned no response";
  }
  // The worker already waited for any concurrent refresh before returning this.
  if (failed && preInferenceAuthFailure(harness, log, stderr))
    error = `${authRenewal(harness)}\n${error}`;
  const usage = meter.usage();
  // Placeholder errors carry no provider text, so limits are also read from raw output.
  const evidence = failed
    ? [error, ...(output ? stray : [log])].join("\n")
    : "";
  // A rejected rate_limit_event counts only when the run then fails: Claude
  // may continue on overage or a later window and still succeed.
  const limited =
    failed && (!!rejected || limitError || limitNotice.test(evidence));
  const resetAt =
    limited && rejected?.resetAt
      ? new Date(rejected.resetAt).toISOString()
      : undefined;
  return {
    output,
    nativeId,
    failed,
    ...(error ? { error } : {}),
    limited,
    ...(resetAt ? { resetAt } : {}),
    actualModel,
    ...(usage ? { usage } : {}),
  };
}
/** Provider limit wording, such as "You've hit your 5-hour limit · resets
 * 11pm (UTC)" or "Usage limit reached; resets at 3pm". Read only from failure
 * evidence, never from a successful reply. */
const limitNotice =
  /usage limit|quota exceeded|rate[-_ ]limit|hit your (\S+ )?limit|out of.*credits|resets? (at|in|\d{1,2}(:\d{2})? ?(am|pm)\b)/i;

/** Epoch milliseconds from a Claude reset time: unix seconds, milliseconds or ISO. */
function epochMs(value: unknown): number | undefined {
  const ms =
    typeof value === "number"
      ? value < 1e12
        ? value * 1000
        : value
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** The latest reset among a rejected rate_limit_event's exhausted windows:
 * its own `resetsAt`, the window named by `rateLimitType`, and any
 * `unifiedWindows` entry that is itself rejected. Windows still allowed are
 * ignored, so a weekly window at 40% never delays a five-hour retry. */
function rejectedReset(info: any): number | undefined {
  const windows =
    info.unifiedWindows && typeof info.unifiedWindows === "object"
      ? info.unifiedWindows
      : {};
  const resets = [
    epochMs(info.resetsAt),
    ...Object.entries(windows).map(([name, w]: [string, any]) =>
      name === info.rateLimitType || w?.status === "rejected"
        ? epochMs(w?.resetsAt)
        : undefined,
    ),
  ].filter((t): t is number => t !== undefined);
  return resets.length ? Math.max(...resets) : undefined;
}

/** A retry must not replay inference or a tool. Claude must report explicit
 * zero API time and usage, rather than missing metrics. Codex reports a spent
 * refresh token only on stderr; its JSON may then show only errors. */
export function preInferenceAuthFailure(
  harness: string,
  log: string,
  stderr = "",
): boolean {
  if (harness === "codex") return codexRefreshFailure(log, stderr);
  if (harness !== "claude") return false;
  let failed = false;
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return false;
    }
    if (!event || typeof event !== "object" || Array.isArray(event))
      return false;
    if (event.message?.content && !Array.isArray(event.message.content))
      return false;
    if (
      event.type === "user" ||
      event.type === "tool" ||
      event.message?.content?.some?.((c: any) => c?.type !== "text") ||
      (event.event?.content_block && event.event.content_block.type !== "text")
    )
      return false;
    if (event.type === "result") {
      const usage = event.usage;
      if (
        !event.is_error ||
        event.duration_api_ms !== 0 ||
        !usage ||
        [
          "input_tokens",
          "output_tokens",
          "cache_read_input_tokens",
          "cache_creation_input_tokens",
        ].some((k) => usage[k] !== 0) ||
        Object.keys(event.modelUsage || {}).length ||
        !/Failed to authenticate: OAuth session expired and could not be refreshed/i.test(
          event.result || "",
        )
      )
        return false;
      failed = true;
    }
  }
  return failed;
}

function codexRefreshFailure(log: string, stderr: string): boolean {
  if (
    !/Failed to refresh token: Your access token could not be refreshed/i.test(
      stderr,
    )
  )
    return false;
  let failed = false;
  for (const line of log.split("\n")) {
    if (!line.trim()) continue;
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return false;
    }
    if (!event || typeof event !== "object" || Array.isArray(event))
      return false;
    if (event.type === "turn.failed") failed = true;
    else if (event.type?.startsWith?.("item.")) {
      if (event.item?.type !== "error") return false;
    } else if (
      !["thread.started", "turn.started", "error"].includes(event.type)
    )
      return false;
  }
  return failed;
}
const authRenewal = (harness: Provider) =>
  `The ${harness === "codex" ? "Codex" : "Claude"} sign-in could not be refreshed. Sign in again in Settings → Subscriptions.`;

export function progressEvent(
  harness: Provider,
  line: string,
): { reply?: string; progress?: string; nativeId?: string } {
  try {
    const e = JSON.parse(line);
    const nativeId = harness === "codex" ? e.thread_id : e.session_id;
    const native = typeof nativeId === "string" && nativeId ? { nativeId } : {};
    if (harness === "codex") {
      if (e.item?.type === "agent_message")
        return { ...native, reply: e.item.text };
      if (e.item?.type === "command_execution")
        return {
          ...native,
          progress: `Running ${String(e.item.command).slice(0, 180)}`,
        };
      if (e.item?.type === "file_change")
        return { ...native, progress: "Updating session files" };
    } else {
      if (e.type === "stream_event" && e.event?.delta?.type === "text_delta")
        return { ...native, reply: e.event.delta.text };
      // Separate text blocks, such as updates before and after a tool call, become paragraphs.
      if (
        e.type === "stream_event" &&
        e.event?.type === "content_block_start" &&
        e.event.content_block?.type === "text"
      )
        return { ...native, reply: "\n\n" };
      if (e.type === "assistant") {
        const tool = e.message?.content?.find(
          (b: any) => b.type === "tool_use",
        );
        if (tool) return { ...native, progress: `Using ${tool.name}` };
      }
    }
    return native;
  } catch {}
  return {};
}
export interface ActivityEntry {
  kind: ActivityKind;
  title: string;
  detail?: string;
}
const firstLine = (text: string) =>
  text.trim().split("\n", 1)[0].slice(0, 300) || "(empty)";
const pretty = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);
function toolSummary(name: string, input: any): string {
  const value =
    input?.command ??
    input?.file_path ??
    input?.path ??
    input?.pattern ??
    input?.url ??
    input?.query ??
    input?.description ??
    Object.values(input ?? {}).find((v) => typeof v === "string");
  return value === undefined ? name : `${name} · ${firstLine(String(value))}`;
}
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((b: any) => (b?.type === "text" ? b.text : `[${b?.type}]`))
      .join("\n");
  return pretty(content);
}
/**
 * Everything the harness reports while working, one entry per stream event.
 * Only per-token deltas are left out; the assembled message follows them.
 */
export function activityEvents(
  harness: Provider,
  line: string,
): ActivityEntry[] {
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return line.trim()
      ? [{ kind: "event", title: firstLine(line), detail: line }]
      : [];
  }
  if (!e || typeof e !== "object") return [];
  if (harness === "codex") {
    const item = e.item;
    if (e.type === "turn.failed" || e.type === "error")
      return [
        {
          kind: "error",
          title: firstLine(e.error?.message ?? e.message ?? e.type),
          detail: pretty(e),
        },
      ];
    if (!item || !String(e.type).startsWith("item.")) {
      // Thread and turn lifecycle, including token usage.
      return [{ kind: "event", title: String(e.type), detail: pretty(e) }];
    }
    if (e.type === "item.updated") return [];
    if (item.type === "command_execution")
      return e.type === "item.started"
        ? [
            {
              kind: "tool",
              title: `Shell · ${firstLine(String(item.command))}`,
              detail: String(item.command),
            },
          ]
        : [
            {
              kind: item.exit_code ? "error" : "output",
              title: `Exit code ${item.exit_code ?? "unknown"}`,
              detail: item.aggregated_output || undefined,
            },
          ];
    if (e.type !== "item.completed") return [];
    if (item.type === "agent_message")
      return [
        { kind: "message", title: firstLine(item.text), detail: item.text },
      ];
    if (item.type === "reasoning")
      return [
        { kind: "thinking", title: firstLine(item.text), detail: item.text },
      ];
    if (item.type === "file_change")
      return [
        {
          kind: "tool",
          title:
            `Changed ${(item.changes ?? []).map((c: any) => c.path).join(", ") || "files"}`.slice(
              0,
              300,
            ),
          detail: pretty(item.changes),
        },
      ];
    if (item.type === "error")
      return [
        { kind: "error", title: firstLine(item.message), detail: pretty(item) },
      ];
    return [
      {
        kind: "tool",
        title: toolSummary(String(item.type), item),
        detail: pretty(item),
      },
    ];
  }
  if (e.type === "stream_event") return [];
  if (e.type === "assistant" || e.type === "user") {
    const content = e.message?.content;
    if (!Array.isArray(content))
      return typeof content === "string"
        ? [{ kind: "message", title: firstLine(content), detail: content }]
        : [];
    return content.flatMap((b: any): ActivityEntry[] => {
      if (b?.type === "text")
        return [{ kind: "message", title: firstLine(b.text), detail: b.text }];
      if (b?.type === "thinking")
        return b.thinking
          ? [
              {
                kind: "thinking",
                title: firstLine(b.thinking),
                detail: b.thinking,
              },
            ]
          : [];
      if (b?.type === "tool_use")
        return [
          {
            kind: "tool",
            title: toolSummary(String(b.name), b.input),
            detail: pretty(b.input),
          },
        ];
      if (b?.type === "tool_result") {
        const text = resultText(b.content);
        return [
          {
            kind: b.is_error ? "error" : "output",
            title: firstLine(text),
            detail: text,
          },
        ];
      }
      return [];
    });
  }
  if (e.type === "result")
    return [
      {
        kind: e.is_error ? "error" : "event",
        title: `Finished: ${e.is_error ? "failed" : (e.subtype ?? "result")}${e.num_turns ? ` after ${e.num_turns} turns` : ""}`,
        detail: pretty(e),
      },
    ];
  return [
    {
      kind: "event",
      title: [e.type, e.subtype].filter(Boolean).join(" · ") || "event",
      detail: pretty(e),
    },
  ];
}
// Long texts are cut to fit the protocol rather than losing the verdict.
const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
const strings = (v: unknown) =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const nonEmpty = (v: unknown) => typeof v === "string" && !!v.trim();
// Ids are stored and published, so they are identifiers, never free text.
const isId = (v: unknown) => typeof v === "string" && reviewId.test(v.trim());
const isFinding = (f: any): f is ReviewFinding =>
  !!f &&
  isId(f.id) &&
  (severities as readonly unknown[]).includes(f.severity) &&
  typeof f.introduced === "boolean" &&
  nonEmpty(f.text) &&
  (f.late == null || typeof f.late === "boolean") &&
  (f.reproduction == null ||
    (reproductions as readonly unknown[]).includes(f.reproduction)) &&
  (f.evidence == null || typeof f.evidence === "string");
const isPrior = (p: any): p is PriorFinding =>
  !!p &&
  isId(p.id) &&
  (priorStatuses as readonly unknown[]).includes(p.status) &&
  (p.why == null || typeof p.why === "string");
/** Whether a stored review recorded a pass when saved, not re-derived today. */
export function storedPass(content: string) {
  try {
    const v = JSON.parse(content);
    return (
      v?.passed === true && Array.isArray(v.findings) && !v.findings.length
    );
  } catch {
    return false;
  }
}
/**
 * A stored passing review as reuse reads it: the verdict as stored, or, for
 * one saved before today's rules (an older id, say), its pass and metadata
 * only. A review stored as failing is never reused.
 */
export function storedReview(content: string): ReviewVerdict | undefined {
  if (!storedPass(content)) return;
  const verdict = reviewVerdict(content);
  if (verdict) return verdict;
  const { notes, summary, validation } = JSON.parse(content);
  return reviewVerdict(
    JSON.stringify({
      passed: true,
      findings: [],
      ...(strings(notes) && { notes }),
      ...(nonEmpty(summary) && { summary }),
      ...(strings(validation) && { validation }),
    }),
  );
}
/**
 * A reviewer's JSON verdict, or undefined when it is missing or malformed.
 * With rated `items`, `passed` and `findings` are derived from the review bar,
 * so the verdict can't contradict itself; parsing a derived verdict again
 * gives the same verdict. Without items, the legacy shape must agree with
 * itself: passed exactly when there are no findings.
 */
export function reviewVerdict(output: string): ReviewVerdict | undefined {
  try {
    const text = output.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    const v = JSON.parse(text);
    if (
      !v ||
      (v.notes !== undefined && !strings(v.notes)) ||
      (v.summary !== undefined && !nonEmpty(v.summary)) ||
      (v.validation !== undefined && !strings(v.validation))
    )
      return;
    const rest = {
      ...(v.notes === undefined ? {} : { notes: v.notes }),
      ...(v.summary === undefined ? {} : { summary: v.summary }),
      ...(v.validation === undefined ? {} : { validation: v.validation }),
    };
    if (
      v.prior != null &&
      (!Array.isArray(v.prior) ||
        v.prior.length > reviewLimits.items ||
        !v.prior.every(isPrior))
    )
      return;
    // A re-review's account of the round before; blocking is judged against
    // it when the review is recorded (`settleVerdict`).
    const prior: PriorFinding[] | undefined = v.prior?.map(
      (p: PriorFinding) => ({
        id: p.id.trim(),
        status: p.status,
        ...(p.why?.trim() && {
          why: clip(p.why.trim(), reviewLimits.evidence),
        }),
      }),
    );
    if (prior) Object.assign(rest, { prior });
    if (v.items !== undefined) {
      if (
        !Array.isArray(v.items) ||
        v.items.length > reviewLimits.items ||
        !v.items.every(isFinding)
      )
        return;
      const items: ReviewFinding[] = v.items.map((f: ReviewFinding) => ({
        id: f.id.trim(),
        severity: f.severity,
        introduced: f.introduced,
        text: clip(f.text.trim(), reviewLimits.text),
        ...(f.late && { late: true }),
        ...(f.reproduction && { reproduction: f.reproduction }),
        ...(f.evidence?.trim() && {
          evidence: clip(f.evidence.trim(), reviewLimits.evidence),
        }),
      }));
      const findings = items.filter(blocks).map(findingLine);
      return { passed: !findings.length, findings, items, ...rest };
    }
    if (
      typeof v.passed === "boolean" &&
      Array.isArray(v.findings) &&
      v.findings.every(nonEmpty) &&
      v.passed === (v.findings.length === 0)
    )
      return { passed: v.passed, findings: v.findings, ...rest };
  } catch {}
  return;
}
