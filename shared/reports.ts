/** A structured review verdict returned by an agent. */
export interface Report {
  passed: boolean;
  findings: string[];
  summary: string;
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
/**
 * A review that did not pass always has a finding to acknowledge, even when it
 * listed none or, recorded before verdicts were required, returned no verdict.
 */
export function reviewFindings(review: {
  reviewPassed?: boolean;
  output: string;
}) {
  if (review.reviewPassed) return [];
  const report = parseReport(review.output, true);
  if (report?.findings.length) return report.findings;
  return [
    report?.summary
      ? `The review did not pass: ${report.summary}`
      : "The review did not return a structured verdict.",
  ];
}
