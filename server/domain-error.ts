// Errors with an HTTP status, and redaction of secrets from any text that
// leaves the process. Shared by the application and the worker.
export class DomainError extends Error {
  constructor(
    message: string,
    public status = 400,
    /** Why an input was refused, field by field, for a form to show. */
    public fields?: { field?: string; message: string }[],
  ) {
    super(message);
  }
}
export function ensure(
  value: unknown,
  message: string,
  status = 400,
): asserts value {
  if (!value) throw new DomainError(message, status);
}
// Keys whose string values are credentials whatever they look like, such as
// DB_PASSWORD in a definition's variables or a service's environment.
export const secretKey =
  /pass(?:word|wd|phrase)?$|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential|cookie/i;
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
