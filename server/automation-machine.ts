// What automations do with a signal, and what follows a run's turn: pure
// decisions, in the style of delivery-machine.ts. server/automations.ts
// carries them out inside the transaction that raised the signal.
import type { Signal } from "../shared/signals.ts";
import type {
  Automation,
  AutomationRun,
  Grant,
  Model,
  Provider,
} from "../shared/types.ts";
import { automationModel } from "../shared/models.ts";

/** Runs that still hold one of an automation's concurrent places. */
export const runActive = (r: Pick<AutomationRun, "status">) =>
  r.status === "pending" || r.status === "started";
export const runFinished = (r: Pick<AutomationRun, "status">) =>
  r.status === "succeeded" || r.status === "failed" || r.status === "skipped";

export interface MatchContext {
  /** The owner paused every automation in Settings. */
  paused?: boolean;
  /** Percent of the provider's quota left, when known. */
  quotaLeft?: (provider: Provider) => number | undefined;
  defaultModel: Model;
  now: number;
}
export interface Matched {
  start: { automation: Automation; depth: number }[];
  skip: { automation: Automation; reason: string }[];
}

const startOfDay = (at: number) => {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

/** Whether an automation listens for this signal at all. */
export function listens(a: Automation, signal: Signal) {
  if (!a.enabled || a.ownerId !== signal.ownerId) return false;
  // Run now and a schedule name the automation they are for.
  if (signal.kind === "manual.run") return signal.facts.automationId === a.id;
  if (signal.kind === "schedule.fired")
    return (
      signal.facts.automationId === a.id && a.trigger.kind === "schedule.fired"
    );
  if (a.trigger.kind !== signal.kind) return false;
  // A failed update of the installation names no project: the automation
  // finds the one whose repository it is.
  if (signal.projectId && signal.projectId !== a.projectId) return false;
  if (!signal.projectId && signal.kind !== "host.update_failed") return false;
  const facts = signal.facts as Record<string, unknown>;
  return Object.entries(a.trigger.filter ?? {}).every(
    ([key, value]) => String(facts[key] ?? "") === value,
  );
}

/**
 * The automations a signal starts runs of, and those it matched but that
 * may not run now, with the reason: paused, the chain limit, the
 * concurrency or daily limit, or the quota floor.
 */
export function match(
  signal: Signal,
  automations: Automation[],
  runs: AutomationRun[],
  ctx: MatchContext,
): Matched {
  const result: Matched = { start: [], skip: [] };
  const depth = (signal.cause?.depth ?? 0) + 1;
  for (const a of automations) {
    if (!listens(a, signal)) continue;
    const own = runs.filter((r) => r.automationId === a.id);
    const provider = automationModel(a.action, ctx.defaultModel).harness;
    const left = ctx.quotaLeft?.(provider);
    // Run now is the owner's own request: only the pause and the chain hold
    // it. One an automation's run asked for is that chain's, under all limits.
    const manual = signal.kind === "manual.run" && !signal.cause;
    const reason = ctx.paused
      ? "paused"
      : depth > a.limits.maxDepth
        ? "chain"
        : own.filter(runActive).length >= a.limits.concurrent
          ? "busy"
          : !manual &&
              own.filter(
                (r) =>
                  r.status !== "skipped" &&
                  Date.parse(r.createdAt) >= startOfDay(ctx.now),
              ).length >= a.limits.perDay
            ? "daily limit"
            : !manual &&
                a.limits.quotaFloor !== undefined &&
                left !== undefined &&
                left < a.limits.quotaFloor
              ? "quota"
              : undefined;
    if (reason) result.skip.push({ automation: a, reason });
    else result.start.push({ automation: a, depth });
  }
  return result;
}

/** What a run asks for once its turn succeeds, by the grant it holds. */
export function deliveryFor(
  grant: Grant,
): "review_fix" | "draft_pr" | "merge_main" | undefined {
  return grant === "review_fix" ||
    grant === "draft_pr" ||
    grant === "merge_main"
    ? grant
    : undefined;
}
export type Next =
  | { kind: "deliver"; mode: "review_fix" | "draft_pr" | "merge_main" }
  | { kind: "finish"; status: AutomationRun["status"]; reason?: string }
  | { kind: "wait" };

/**
 * What follows when a run's session stopped. Before any delivery, a
 * succeeded turn without a question asks for the delivery its grant allows
 * (or finishes the run); a question or a failure needs the owner. Once a
 * delivery was asked for, the delivery's own signals end the run; a review
 * and fix ends when its last step does, by that step's verdict. A turn paused
 * by a provider limit waits while it resumes by itself; any other pause needs
 * the owner, so it never holds the automation's place.
 */
export function afterTurn(
  run: Pick<AutomationRun, "status" | "deliveryId"> & {
    requested?: AutomationRun["requested"];
  },
  turn: {
    outcome?: "succeeded" | "failed" | "paused";
    question?: boolean;
    status: string;
    /** The verdict, when the step that ended was a review. */
    review?: { passed: boolean; findings: number };
  },
  grant: Grant,
  how: {
    /** The automation was lowered or turned off since the run started. */
    lowered?: boolean;
    /**
     * The run goes on by itself: its paused turn resumes once its provider's
     * limit resets, or its reviewed delivery is about to be published.
     */
    resumes?: boolean;
    /**
     * The run works in a Workspace or orchestration session, which has no code
     * of its own: it delivers other sessions' work through its tools, each
     * delivery held to the run's grant, so its own turn ends the run.
     */
    coordinates?: boolean;
    /**
     * The run's session is awaiting sub-sessions or already has a queued turn
     * ready to start; wait until they stop.
     */
    awaiting?: boolean;
  } = {},
): Next {
  if (runFinished(run)) return { kind: "wait" };
  // Only a provider limit's pause ends by itself. An interrupted turn waits
  // for the owner's Resume, which continues the run from "needs you".
  if (turn.outcome === "paused" || turn.status === "paused") {
    if (how.lowered)
      return {
        kind: "finish",
        status: "needs_owner",
        reason: "automation changed",
      };
    return how.resumes || turn.status === "queued" || turn.status === "working"
      ? { kind: "wait" }
      : { kind: "finish", status: "needs_owner", reason: "turn paused" };
  }
  const asks = turn.question || turn.status === "question";
  if (run.requested && run.requested !== "review_fix") {
    // The delivery machine runs its steps; only a question needs the owner.
    return asks
      ? { kind: "finish", status: "needs_owner", reason: "question" }
      : { kind: "wait" };
  }
  if (turn.status === "queued" || turn.status === "working")
    return { kind: "wait" };
  if (asks)
    return { kind: "finish", status: "needs_owner", reason: "question" };
  if (turn.outcome === "failed" || turn.status === "blocked")
    return { kind: "finish", status: "needs_owner", reason: "turn failed" };
  if (how.awaiting) return { kind: "wait" };
  // A review and fix ends with its last review: findings it still reports
  // are the owner's to decide.
  if (run.requested === "review_fix")
    return turn.review && !turn.review.passed
      ? {
          kind: "finish",
          status: "needs_owner",
          reason: "review findings remain",
        }
      : { kind: "finish", status: "succeeded" };
  const mode = how.coordinates ? undefined : deliveryFor(grant);
  return mode
    ? { kind: "deliver", mode }
    : { kind: "finish", status: "succeeded" };
}

/** How a run's delivery ending ends the run. */
export function afterDelivery(
  kind: "delivery.merged" | "delivery.draft_ready" | "delivery.blocked",
): Next {
  return kind === "delivery.blocked"
    ? { kind: "finish", status: "needs_owner", reason: "delivery stopped" }
    : { kind: "finish", status: "succeeded" };
}
