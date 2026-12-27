import type {
  Delivery,
  DeliverySignal,
  Session,
  SessionStatus,
} from "./types.ts";

// Statuses a turn ends in where the owner is needed to move the work forward.
// Browser tabs and push notifications both follow this table and the functions
// below, so they cannot disagree.
const turnEnded: Partial<Record<SessionStatus, string>> = {
  idle: "Turn finished",
  question: "Agent has a question",
  review: "Review ready",
  blocked: "Turn failed",
  paused: "Paused: resume when ready",
};
const busy = new Set<SessionStatus | undefined>(["queued", "working"]);
/** Sent when a session's delivery merges, whether or not it was archived. */
export const mergedNotice = "Merged";

// While a delivery runs or has just stopped, its outcome is the news, not the
// turn: a review that passed on the way to a merge is not worth an alert.
const speaksForTurn = new Set<Delivery["status"]>([
  "integrating",
  "reviewing",
  "repairing",
  "testing",
  "ready",
  "blocked",
]);
// A question or a pause tells the owner what to do; nothing repeats it.
const waitsOnOwner = new Set<SessionStatus>(["question", "paused"]);
const published = new Set<Delivery["status"]>([
  "draft",
  "checks",
  "owner_review",
]);

/**
 * What to tell the owner when a session moved from `was` to its current
 * status, or nothing: only a busy session that stopped where it needs them,
 * unless its delivery's own notification or the reported sessions' own
 * notifications cover this turn.
 */
export function turnNotification(
  was: SessionStatus | undefined,
  s: Pick<Session, "status" | "archivedAt" | "reportTurn" | "toParent"> & {
    delivery?: Pick<DeliverySignal, "status" | "ownsLastTurn">;
  },
): string | undefined {
  if (!busy.has(was) || s.archivedAt) return;
  // A report-back turn retells outcomes that alerted the owner as they
  // happened, whether it summarizes them, asks about them or fails.
  if (s.reportTurn) return;
  // An awaited sub-session's turn is told by its parent's continuation, but a
  // question or a pause waits on the owner, so it alerts them itself.
  if (s.toParent && !waitsOnOwner.has(s.status)) return;
  if (
    s.delivery?.ownsLastTurn &&
    speaksForTurn.has(s.delivery.status) &&
    !waitsOnOwner.has(s.status)
  )
    return;
  return turnEnded[s.status];
}
/**
 * What to tell the owner when a delivery moved from `was` to its current
 * status, or nothing. An automatic retry never reaches `blocked` first, so it
 * stays silent until its outcome.
 */
export function deliveryNotification(
  was: Delivery["status"] | undefined,
  d: Pick<DeliverySignal, "mode" | "status" | "findings"> &
    Partial<Pick<DeliverySignal, "changedByOwner" | "testsFailed">>,
  s: Pick<Session, "status" | "archivedAt">,
): string | undefined {
  if (s.archivedAt || waitsOnOwner.has(s.status)) return;
  if (d.status === "blocked" && was !== "blocked") {
    // The owner's own change stopped it: the session shows that, but it is no
    // failure, and it happens as their next turn starts.
    if (d.changedByOwner) return;
    if (d.testsFailed) return "Pre-merge checks failed";
    if (d.findings)
      return `Review failed: ${d.findings} ${d.findings === 1 ? "issue remains" : "issues remain"}`;
    return d.mode === "merge_main" ? "Merge failed" : "Draft PR failed";
  }
  if (d.status === "draft" && !(was && published.has(was)))
    return "Draft PR ready";
}
/** One notification per session: later turns replace it. */
export const turnTag = (sessionId: string) => `turn:${sessionId}`;
/** Opens the session in the workspace (web/notifications.ts reads it). */
export const sessionLink = (sessionId: string) =>
  `/?session=${encodeURIComponent(sessionId)}`;
