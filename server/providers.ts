import type { Provider } from "../shared/types.ts";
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
