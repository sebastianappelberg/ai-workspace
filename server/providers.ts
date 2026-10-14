import type { ActivityKind, Provider } from "../shared/types.ts";
export interface ProviderResult {
  output: string;
  nativeId?: string;
  failed: boolean;
  limited: boolean;
  actualModel?: string;
  error?: string;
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
  const message = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "message" in value)
      return message(value.message);
    return "";
  };
  for (const line of log.split("\n"))
    try {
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
  };
}
/** A retry must not replay inference or a tool. Require explicit zero API time
 * and usage, rather than interpreting missing metrics as zero. */
export function preInferenceAuthFailure(harness: string, log: string): boolean {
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
