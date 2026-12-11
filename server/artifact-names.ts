// Bounded artifact titles and stream keys built from text a user or agent
// controls, such as a project's test command: the artifact schema
// (shared/artifacts.ts) refuses longer ones, and a refused evidence write
// fails the turn that produced it.
import { createHash } from "node:crypto";
import { DomainError } from "../contract/errors.ts";

export const artifactNameMax = 200;
export const artifactStreamMax = 1000;

/**
 * Shell lines that only prepare the real command, skipped when titling a long
 * script: `set`, `shopt`, `cd`, `export`, `source` and `.` lines, and lines
 * that only assign variables (`VAR=value`, whose value may join quoted and
 * unquoted parts such as `PATH="/opt/bin":$PATH`; `VAR=value cmd` is a
 * command). Each repetition matches one quoted part or one unquoted
 * character, so a long value cannot make the match backtrack exponentially.
 */
const setupLine =
  /^(?:(?:set|shopt|cd|export|source|\.)(?:\s|$)|(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"';&|])*(?:\s+|$))+$)/;

/**
 * A line's commands joined by `;` or `&&` outside quotes, trimmed, without a
 * trailing shell comment (a `#` outside quotes that starts a word).
 */
function segments(line: string): string[] {
  const parts: string[] = [];
  let quote = "",
    current = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "#" && (!current || /\s/.test(current.at(-1)!))) break;
    else if (c === ";" || (c === "&" && line[i + 1] === "&")) {
      parts.push(current);
      current = "";
      if (c === "&") i++;
      continue;
    }
    current += c;
  }
  parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * A readable title `prefix + text`, at most `max` characters: unchanged when
 * its trimmed form already fits, so existing artifacts keep their names;
 * otherwise `prefix` and the first command of `text` that is not shell setup
 * (`setupLine`), from lines that are not blank or `#` comments, split at `;`
 * and `&&`, with whitespace collapsed. When everything is setup, the first
 * non-comment line. It ends in an ellipsis when anything was left out.
 */
export function artifactName(
  text: string,
  {
    max = artifactNameMax,
    fallback = "Untitled",
    prefix = "",
  }: { max?: number; fallback?: string; prefix?: string } = {},
): string {
  const whole = prefix + text;
  if (text.trim() && whole.trim().length <= max) return whole;
  const budget = max - prefix.length;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const meaningful = lines.filter((l) => !l.startsWith("#"));
  const commands = meaningful.flatMap(segments);
  const first =
    commands.find((c) => !setupLine.test(c)) ??
    meaningful[0] ??
    lines[0] ??
    fallback;
  const omitted =
    commands.length > 1 || (meaningful.length || lines.length) > 1;
  if (first.length > budget)
    return `${prefix}${first.slice(0, budget - 1).trimEnd()}…`;
  if (!omitted) return prefix + first;
  return first.length + 2 <= budget
    ? `${prefix}${first} …`
    : `${prefix}${first.slice(0, budget - 1).trimEnd()}…`;
}

/**
 * A stream key `prefix + text` while it fits, so existing evidence keeps its
 * history; otherwise `prefix` with a stable hash of the whole text, so each
 * distinct long text still has its own stream.
 */
export function artifactStream(
  prefix: string,
  text: string,
  max = artifactStreamMax,
): string {
  const key = prefix + text;
  if (key.length <= max) return key;
  return `${prefix}sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/**
 * An evidence write's failure, naming the system artifact it carried so a
 * refused artifact is identifiable; the status, and so how callers treat it,
 * is unchanged.
 */
export function rejectedEvidence(
  error: unknown,
  artifact?: { kind: string; name: string },
): unknown {
  if (!artifact || !(error instanceof Error)) return error;
  const name = artifact.name.replace(/\s+/g, " ").trim().slice(0, 80);
  const message = `Recording the ${artifact.kind} artifact "${name}" failed: ${error.message}`;
  return error instanceof DomainError
    ? new DomainError(message, error.status, error.fields)
    : new Error(message, { cause: error });
}
