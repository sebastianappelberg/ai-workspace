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
// Keys whose string values are credentials whatever they look like, such as
// DB_PASSWORD in a definition's variables or a service's environment.
export const secretKey =
  /pass(?:word|wd|phrase)?$|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|cookie/i;
