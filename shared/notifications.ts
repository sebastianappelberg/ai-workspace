import { harnessInfo } from "./harnesses.ts";
import type {
  Delivery,
  DeliverySignal,
  LimitNotice,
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
 * unless its delivery's own notification, the reported sessions' own
 * notifications or a coming continuation cover this turn, work the owner
 * didn't type simply finished, or the pause was asked for or ends by itself.
 */
export function turnNotification(
  was: SessionStatus | undefined,
  s: Pick<
    Session,
    | "status"
    | "archivedAt"
    | "reportTurn"
    | "toParent"
    | "awaiting"
    | "typedTurn"
    | "stopped"
    | "limited"
  > & {
    delivery?: Pick<DeliverySignal, "status" | "ownsLastTurn"> &
      Partial<Pick<DeliverySignal, "toParent">>;
  },
): string | undefined {
  if (!busy.has(was) || s.archivedAt) return;
  // A report-back turn retells outcomes that alerted the owner as they
  // happened, whether it summarizes them, asks about them or fails.
  if (s.reportTurn) return;
  // An awaited sub-session's turn is told by its parent's continuation, but a
  // question or a pause waits on the owner, so it alerts them itself.
  if (s.toParent && !waitsOnOwner.has(s.status)) return;
  // Finishing is news only when it completes a job the owner typed: not what
  // an agent or an automation started, and not a turn that awaits, whose
  // continuation completes it. A question, a review, a failure or a pause
  // still alerts.
  if (
    s.status === "idle" &&
    (!s.typedTurn || s.typedTurn === s.awaiting?.executionId)
  )
    return;
  if (s.status === "paused" && (s.stopped || s.limited === "resumes")) return;
  // The parent's continuation tells an awaited delivery's outcome, whatever
  // its status is by the time a tab looks.
  if (
    s.delivery?.ownsLastTurn &&
    (s.delivery.toParent || speaksForTurn.has(s.delivery.status)) &&
    !waitsOnOwner.has(s.status)
  )
    return;
  return turnEnded[s.status];
}
/**
 * What to tell the owner when a session whose pause was left to its provider's
 * limit notice stops resuming by itself, such as under a read-only lock.
 */
export const heldNotification = (
  was: Pick<Session, "limited"> | undefined,
  s: Pick<Session, "limited">,
): string | undefined =>
  was?.limited === "resumes" && s.limited === "held"
    ? turnEnded.paused
    : undefined;
/**
 * What to tell the owner when a delivery moved from `was` to its current
 * status, or nothing. An automatic retry never reaches `blocked` first, so it
 * stays silent until its outcome. The outcome of an awaited sub-session's
 * delivery is told by its parent's continuation.
 */
export function deliveryNotification(
  was: Delivery["status"] | undefined,
  d: Pick<DeliverySignal, "mode" | "status" | "findings"> &
    Partial<
      Pick<DeliverySignal, "changedByOwner" | "testsFailed" | "toParent">
    >,
  s: Pick<Session, "status" | "archivedAt">,
): string | undefined {
  if (s.archivedAt || d.toParent || waitsOnOwner.has(s.status)) return;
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
/**
 * What to tell the owner when a session's delivery merged, whether or not that
 * archived the session. A sub-session's merge is a step of its parent's work.
 */
export const mergeNotification = (
  s: Pick<Session, "parentId">,
): string | undefined => (s.parentId ? undefined : "Merged");
/**
 * What to tell the owner about a provider's limit. `when` is its reset as the
 * reader's device writes it (`resetMoment`): the server doesn't know their
 * time zone, so a push carries a gap the service worker fills in.
 */
export function limitNotification(
  n: Pick<
    LimitNotice,
    "provider" | "sessions" | "resetAt" | "unknown" | "staggered"
  >,
  when = "when it resets",
) {
  const one = n.sessions === 1;
  return {
    title: `${harnessInfo[n.provider].name} limit reached`,
    body: `${n.sessions} ${one ? "session" : "sessions"} paused. ${one ? "It resumes by itself" : "They resume by themselves"}${
      !n.resetAt
        ? ": the reset time is unknown, so the workbench retries every hour."
        : n.unknown
          ? `, some ${when}. The other resets are unknown, so the workbench retries every hour.`
          : n.staggered
            ? `, the last ${when}.`
            : ` ${when}.`
    }`,
  };
}
/** A time on this device, with its day unless that is today (as in public/sw.js). */
export function resetMoment(at: string, now = new Date()) {
  const date = new Date(at),
    time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return `at ${time}`;
  const day = date.toLocaleDateString([], {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
  return `on ${day} at ${time}`;
}
/** One notification per provider: a later one replaces it. */
export const limitTag = (provider: LimitNotice["provider"]) =>
  `limit:${provider}`;
/** One notification per session: later turns replace it. */
export const turnTag = (sessionId: string) => `turn:${sessionId}`;
/** Opens the session in the workspace (web/notifications.ts reads it). */
export const sessionLink = (sessionId: string) =>
  `/?session=${encodeURIComponent(sessionId)}`;
