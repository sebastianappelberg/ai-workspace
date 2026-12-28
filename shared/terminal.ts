import type { Session } from "./types.ts";
// A browser cannot read why a WebSocket upgrade was refused, so the terminal
// accepts the socket and closes it with one of these codes and a reason.
export const terminalClose = {
  /** The owner has to act (sign in, take manual control, unlock) first. */
  denied: 4403,
  /** The shell process ended; reconnecting starts a new one. */
  exited: 4500,
  /** The worker or its container could not be reached; retrying may help. */
  unavailable: 4503,
} as const;
/** Whether reconnecting can help after the terminal closed with this code. */
export function terminalRetries(code: number) {
  return code < 4400 || code >= 4500;
}
/** Close reasons are limited to 123 bytes. */
export function closeReason(text: string) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= 123) return text;
  return (
    new TextDecoder().decode(bytes.subarray(0, 120)).replace(/\uFFFD+$/, "") +
    "…"
  );
}
/** Why the owner cannot use this session's shell right now, if anything. */
export function terminalBlocked(s: Session | undefined) {
  if (!s) return "Session not found";
  if (s.orchestrate)
    return "Orchestration sessions have no shell; use a sub-session";
  if (s.readOnly) return "Disable the read-only lock to use the terminal";
  if (s.writer !== "owner") return "Take manual control to use the terminal";
  if (s.activeExecutionId)
    return "An agent turn is running; wait for it to pause";
}
