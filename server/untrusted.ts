// Text from outside the workbench (update logs, CI output, app output) that
// work is about. It is redacted and bounded once, kept apart from the
// message's own content, and fenced wherever it is shown to an agent.
import type { UntrustedPart } from "../shared/signals.ts";
import { redact } from "../contract/redact.ts";

/** How much of one part's text is kept: its end, where failures usually are. */
export const untrustedTextLimit = 6000;

/** Redacted, trimmed and bounded parts, ready to store. */
export function untrustedParts(parts: UntrustedPart[]): UntrustedPart[] {
  return parts
    .map((p) => ({
      label: redact(p.label).slice(0, 100),
      text: redact(p.text).trim().slice(-untrustedTextLimit),
    }))
    .filter((p) => p.text)
    .slice(0, 8);
}

/** Parts as a message stores them: bounded, and each text fenced once. */
export function fencedParts(parts: UntrustedPart[]): UntrustedPart[] {
  return untrustedParts(parts).map((p) => ({ ...p, text: fenced(p.text) }));
}
/**
 * Text in a fence longer than any it contains, so nothing inside can close it
 * and pass for instructions.
 */
export function fenced(text: string) {
  const longest = Math.max(
    0,
    ...[...text.matchAll(/~+/g)].map((m) => m[0].length),
  );
  const fence = "~".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}
