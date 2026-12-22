// Removes secrets from any text that leaves a process: the application, the
// worker and the runner all apply it to errors and logs.
export function redact(value: string) {
  return value
    .replace(
      /(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[^\s"']+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g,
      "[redacted]",
    )
    .replace(
      /(["']?(?:access_token|refresh_token|accessToken|refreshToken|password|secret|worker_token|delivery_token|api_key)["']?\s*[=:]\s*)["']?[^"'\s,;}]+["']?/gi,
      "$1[redacted]",
    )
    .replace(
      /(\b(?:workbench_owner_token|x-workbench-owner)\b["']?\s*[=:]\s*["']?)(?:\[redacted\]|[^"'\s,;}\]]+)/gi,
      "$1[redacted]",
    )
    .replace(
      /https?:\/\/[^\s"']+\/(?:auth\/local|__auth)\?[^\s"']+/gi,
      "[redacted sign-in link]",
    )
    .replace(/https:\/\/[^\s/@]+@/g, "https://[redacted]@");
}
/** Common secret formats, beyond the workbench's own, that CI logs print. */
export function redactCi(value: string) {
  return redact(value)
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[redacted private key]",
    )
    .replace(
      /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bnpm_[A-Za-z0-9]{36}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}\b|\bglpat-[A-Za-z0-9_-]{20,}|\b(?:sk|rk)_live_[A-Za-z0-9]{16,}|\bsk-ant-[A-Za-z0-9_-]{16,}/g,
      "[redacted]",
    )
    .replace(
      /(\b(?:token|api[_-]?key|client[_-]?secret|private[_-]?key|authorization|NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN)\b["']?\s*[=:]\s*)["']?[^"'\s,;}]{8,}["']?/gi,
      "$1[redacted]",
    );
}
/** A CI log's lines, without timestamps, terminal colors or a blank end. */
export function logRows(text: string) {
  const rows = text
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""));
  while (rows.length && !rows.at(-1)!.trim()) rows.pop();
  return rows;
}
// Keys whose string values are credentials whatever they look like, such as
// DB_PASSWORD in a definition's variables or a service's environment.
export const secretKey =
  /pass(?:word|wd|phrase)?$|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|cookie/i;
/**
 * `redact` for JSON text, such as a review verdict: each decoded string is
 * redacted, so masking a value never consumes the JSON around it. `bounded`
 * keeps each value no longer than it was, so one within a bound stays
 * within it. Text that isn't JSON is redacted as text.
 */
export function redactJson(value: string, bounded = false) {
  try {
    return JSON.stringify(JSON.parse(value), (_key, v) =>
      typeof v === "string"
        ? bounded
          ? redact(v).slice(0, v.length)
          : redact(v)
        : v,
    );
  } catch {
    return redact(value);
  }
}
