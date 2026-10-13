import type {
  ActivityKind,
  ContextPart,
  Provider,
  TokenUsage,
} from "../shared/types.ts";
import { addUsage, promptTokens } from "../shared/usage.ts";
export interface ProviderResult {
  output: string;
  nativeId?: string;
  failed: boolean;
  limited: boolean;
  actualModel?: string;
  error?: string;
  usage?: TokenUsage;
}
type Tokens = Omit<TokenUsage, "calls" | "peakContext" | "opening">;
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
 *
 * It also sizes what each tool returned into the conversation, and what the
 * agent wrote into it: its messages and its tool calls (commands, edits and
 * other tool input). Reads of the workbench's /context files count as
 * "Context files". Images are not sized. Each Claude assistant event carries
 * one content block, so every block is counted once.
 */
export class UsageMeter {
  private requests = new Map<string, Tokens>();
  private current?: Tokens;
  private total?: Tokens;
  private turns?: number;
  private toolNames = new Map<string, string>();
  private toolResults = new Map<string, ContextPart>();
  private written = { messages: 0, toolCalls: 0 };
  constructor(private harness: Provider) {}
  private returned(name: string, text: string) {
    const part = this.toolResults.get(name) ?? { name, bytes: 0, calls: 0 };
    part.bytes += Buffer.byteLength(text);
    part.calls! += 1;
    this.toolResults.set(name, part);
  }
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
      const item = e.type === "item.completed" ? e.item : undefined;
      if (item?.type === "agent_message")
        this.written.messages += Buffer.byteLength(String(item.text ?? ""));
      if (item?.type === "command_execution") {
        this.written.toolCalls += Buffer.byteLength(String(item.command ?? ""));
        this.returned(
          contextRead(item.command) ? "Context files" : "Shell",
          String(item.aggregated_output ?? ""),
        );
      } else if (item?.type === "mcp_tool_call")
        this.returned(
          `MCP ${item.tool ?? "tool"}`,
          JSON.stringify(item.result ?? item.error ?? ""),
        );
      else if (item?.type === "web_search")
        this.returned("Web search", JSON.stringify(item));
      return;
    }
    if (e.type === "assistant" && Array.isArray(e.message?.content))
      for (const b of e.message.content) {
        if (b?.type === "text")
          this.written.messages += Buffer.byteLength(String(b.text ?? ""));
        if (b?.type === "tool_use" && b.id) {
          this.written.toolCalls += Buffer.byteLength(
            JSON.stringify(b.input ?? {}),
          );
          this.toolNames.set(
            b.id,
            contextRead(b.input) ? "Context files" : String(b.name),
          );
        }
      }
    if (e.type === "user" && Array.isArray(e.message?.content))
      for (const b of e.message.content)
        if (b?.type === "tool_result")
          this.returned(
            this.toolNames.get(b.tool_use_id) ?? "Tool",
            resultText(b.content),
          );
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
  /** Bytes of the agent's messages and tool calls. */
  output(): ContextPart[] {
    return [
      { name: "Messages", bytes: this.written.messages },
      { name: "Tool calls", bytes: this.written.toolCalls },
    ].filter((part) => part.bytes);
  }
  /** Bytes each tool returned, largest first. */
  tools(): ContextPart[] {
    return [...this.toolResults.values()].sort((a, b) => b.bytes - a.bytes);
  }
}
const contextRead = (input: unknown) =>
  /\/context\//.test(
    typeof input === "string" ? input : JSON.stringify(input ?? ""),
  );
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
export function parseProvider(harness: Provider, log: string): ProviderResult {
  let output = "",
    nativeId: string | undefined,
    failed = false,
    actualModel: string | undefined,
    error = "",
    partial = "",
    messages: string[] = [],
    completed = false;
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
          failed = true;
          error =
            message(e.error) ||
            message(e.message) ||
            "Provider execution failed";
        }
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
        if (e.type === "result") {
          completed = true;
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
  const usage = meter.usage();
  // Placeholder errors carry no provider text, so limits are also read from raw output.
  const evidence = failed
    ? [error, ...(output ? stray : [log])].join("\n")
    : "";
  return {
    output,
    nativeId,
    failed,
    ...(error ? { error } : {}),
    limited:
      /usage limit|quota exceeded|rate[-_ ]limit|hit your limit|out of.*credits|resets? (at|in)/i.test(
        evidence,
      ),
    actualModel,
    ...(usage ? { usage } : {}),
  };
}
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
        title: `Finished: ${e.subtype ?? "result"}${e.num_turns ? ` after ${e.num_turns} turns` : ""}`,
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
export function reviewVerdict(
  output: string,
): import("../shared/types.ts").ReviewVerdict | undefined {
  try {
    const text = output.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    const v = JSON.parse(text);
    if (
      typeof v.passed === "boolean" &&
      Array.isArray(v.findings) &&
      v.findings.every((x: unknown) => typeof x === "string" && x.trim()) &&
      (v.notes === undefined ||
        (Array.isArray(v.notes) &&
          v.notes.every((x: unknown) => typeof x === "string"))) &&
      v.passed === (v.findings.length === 0) &&
      (v.summary === undefined ||
        (typeof v.summary === "string" && v.summary.trim())) &&
      (v.validation === undefined ||
        (Array.isArray(v.validation) &&
          v.validation.every((x: unknown) => typeof x === "string")))
    )
      return {
        passed: v.passed,
        findings: v.findings,
        ...(v.notes === undefined ? {} : { notes: v.notes }),
        ...(v.summary === undefined ? {} : { summary: v.summary }),
        ...(v.validation === undefined ? {} : { validation: v.validation }),
      };
  } catch {}
  return;
}
