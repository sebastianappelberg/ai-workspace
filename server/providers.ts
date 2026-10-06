import type { Provider } from "../shared/types.ts";
export interface ProviderResult {
  output: string;
  nativeId?: string;
  failed: boolean;
  limited: boolean;
  actualModel?: string;
}
export function parseProvider(harness: Provider, log: string): ProviderResult {
  let output = "",
    nativeId: string | undefined,
    failed = false,
    actualModel: string | undefined,
    error = "";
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
          error += "\n" + JSON.stringify(e);
        }
      } else {
        nativeId = e.session_id || nativeId;
        actualModel =
          e.model || Object.keys(e.modelUsage || {})[0] || actualModel;
        if (e.type === "result") {
          output = e.result || output;
          if (e.is_error) {
            failed = true;
            error += "\n" + JSON.stringify(e);
          }
        }
      }
    } catch {
      /* Non-JSON stderr is preserved on failures. */
    }
  const evidence = error || (!output ? log : "");
  return {
    output: output || error || log.slice(-5000),
    nativeId,
    failed: failed || !output,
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
): { reply?: string; progress?: string } {
  try {
    const e = JSON.parse(line);
    if (harness === "codex") {
      if (e.item?.type === "agent_message") return { reply: e.item.text };
      if (e.item?.type === "command_execution")
        return { progress: `Running ${String(e.item.command).slice(0, 180)}` };
      if (e.item?.type === "file_change")
        return { progress: "Updating session files" };
    } else {
      if (e.type === "stream_event" && e.event?.delta?.type === "text_delta")
        return { reply: e.event.delta.text };
      if (e.type === "assistant") {
        const tool = e.message?.content?.find(
          (b: any) => b.type === "tool_use",
        );
        if (tool) return { progress: `Using ${tool.name}` };
      }
    }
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
