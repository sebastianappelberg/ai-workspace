/** A structured review or verification verdict returned by an agent. */
export interface Report {
  passed: boolean;
  findings: string[];
  summary: string;
  commands?: { command: string; result: string }[];
}
const unfence = (text: string) =>
  text
    .trim()
    .replace(/^```(?:json)?\s*/, "")
    .replace(/\s*```$/, "");
function asReport(value: unknown): Report | undefined {
  if (!value || typeof value !== "object") return;
  const report = value as Record<string, unknown>;
  if (typeof report.passed !== "boolean" || !Array.isArray(report.findings))
    return;
  return {
    passed: report.passed,
    findings: report.findings.map(String),
    summary: typeof report.summary === "string" ? report.summary : "",
    commands: Array.isArray(report.commands)
      ? report.commands.map(
          (item: { command?: unknown; result?: unknown }) => ({
            command: String(item?.command ?? ""),
            result: String(item?.result ?? ""),
          }),
        )
      : undefined,
  };
}
/**
 * Reads a verdict from an agent's answer. Strict parsing accepts only the
 * whole answer as JSON, optionally fenced; that is what gates decisions.
 * Lenient parsing also finds a verdict embedded in prose, for display only.
 */
export function parseReport(text: string, lenient = false): Report | undefined {
  try {
    const report = asReport(JSON.parse(unfence(text)));
    if (report || !lenient) return report;
  } catch {
    if (!lenient) return;
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return;
  try {
    return asReport(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return;
  }
}
