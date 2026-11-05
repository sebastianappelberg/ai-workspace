import type { Session, SessionStatus } from "./types.ts";

// Statuses a turn ends in where the owner is needed to move the work forward.
// Browser tabs and push notifications both follow this table.
export const turnEnded: Partial<Record<SessionStatus, string>> = {
  idle: "Turn finished",
  question: "Agent has a question",
  review: "Review ready",
  blocked: "Turn failed",
  paused: "Paused: resume when ready",
};
const busy = new Set<SessionStatus | undefined>(["queued", "working"]);
/** Sent when a session's delivery merges, whether or not it was archived. */
export const mergedNotice = "Merged";

/**
 * What to tell the owner when a session moved from `was` to its current
 * status, or nothing: only a busy session that stopped where it needs them.
 */
export function turnNotification(
  was: SessionStatus | undefined,
  s: Pick<Session, "status" | "archivedAt">,
): string | undefined {
  if (!busy.has(was) || s.archivedAt) return;
  return turnEnded[s.status];
}
/** One notification per session: later turns replace it. */
export const turnTag = (sessionId: string) => `turn:${sessionId}`;
/** Opens the session in the workspace (web/notifications.ts reads it). */
export const sessionLink = (sessionId: string) =>
  `/?session=${encodeURIComponent(sessionId)}`;
