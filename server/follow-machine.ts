// How a session follows its repository's default branch at safe points: the
// start of a turn and a wake. Pure functions, in the style of
// server/delivery-machine.ts. The application calls `followPolicy` in the
// transaction that claims a turn or an environment operation, and
// `afterFollow` in the one that records what the worker reported; the worker
// calls `gitPlan` with the Git facts it read. None of them touch Git or the store.
import { createHash } from "node:crypto";
import { canonicalJson } from "../contract/approvals.ts";
import type {
  Delivery,
  Environment,
  EnvironmentDefinition,
  Execution,
  FollowJob,
  Project,
  Session,
  Upstream,
  UpstreamStatus,
} from "../shared/types.ts";

/** Stable identity of a definition, regardless of key order. */
export const definitionHash = (d: EnvironmentDefinition) =>
  createHash("sha256").update(canonicalJson(d)).digest("hex");

/** The session still has the project's definition, saved flagged as failing. */
export function flaggedDefinition(
  tuned: Project["tuned"],
  definition: EnvironmentDefinition,
  projectDefinition: EnvironmentDefinition,
) {
  return (
    tuned?.validation?.status === "flagged" &&
    canonicalJson(definition) === canonicalJson(projectDefinition)
  );
}

/**
 * The project's flagged definition is still the session's: its failing test
 * is the known failure the flag records, not one this turn introduced. A flag
 * for failing pre-merge tests says the test command passed.
 */
export const knownFailure: typeof flaggedDefinition = (tuned, ...definitions) =>
  tuned?.validation?.step !== "testBeforeMerge" &&
  flaggedDefinition(tuned, ...definitions);

/** After this many failed updates to one main commit, wait for main to move. */
export const maxFollowFailures = 3;

/** The definition fields that differ, for timeline lines and context. */
export function changedFields(
  from: EnvironmentDefinition,
  to: EnvironmentDefinition,
) {
  const fromRec = from as unknown as Record<string, unknown>;
  const toRec = to as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(fromRec), ...Object.keys(toRec)]);
  return [...keys]
    .filter(
      (k) =>
        canonicalJson(fromRec[k] ?? null) !== canonicalJson(toRec[k] ?? null),
    )
    .sort();
}

export interface PolicyInput {
  /** turn: the start of a claimed turn; wake: a prepare or reset-data operation. */
  point: "turn" | "wake";
  execution?: Pick<
    Execution,
    "kind" | "editable" | "deliveryId" | "reviewAndFix"
  >;
  session: Pick<Session, "readOnly" | "sourceId"> &
    Partial<Pick<Session, "writer">>;
  project: Pick<Project, "scope" | "sources" | "definition">;
  /** The session's latest delivery that is neither merged nor closed. */
  delivery?: Pick<Delivery, "mode" | "status">;
  environment: Pick<
    Environment,
    "definition" | "definitionBasis" | "localDefinition" | "status" | "upstream"
  >;
}

/** Published draft PRs: moving the code would block their follow-up. */
const publishedDraft: Delivery["status"][] = [
  "draft",
  "checks",
  "owner_review",
];
/** A delivery owns the code while one of these runs. */
const deliveryOwns: Delivery["status"][] = [
  "integrating",
  "awaiting_input",
  "reviewing",
  "repairing",
  "testing",
  "ready",
];

/**
 * Whether this safe point follows the default branch, and whether it adopts
 * the project's environment definition.
 */
export function followPolicy(input: PolicyInput): FollowJob {
  const { point, execution: e, session: s, project: p, delivery: d } = input;
  const skip = (reason: string): FollowJob => ({
    code: "skip",
    conflicts: "defer",
    reason,
  });
  if (p.scope === "workspace")
    return skip("Workspace sessions have no repository");
  if (!s.sourceId || !p.sources.some((r) => r.id === s.sourceId))
    return skip("The session has no repository");
  // Under manual control (or while handing it back) the owner is editing,
  // and a publication writes exact code: neither the code nor the
  // definition moves under them.
  if (s.writer === "owner" || s.writer === "handoff")
    return skip("The owner has manual control");
  if (s.writer === "delivery") return skip("A publication is writing");
  // A draft PR's resolving step only finishes the update to main a Build
  // turn left conflicted, before its review; it never fetches a newer main.
  if (
    point === "turn" &&
    e?.kind === "repair" &&
    e.deliveryId &&
    e.editable &&
    !s.readOnly &&
    (d?.mode ?? "draft_pr") === "draft_pr" &&
    input.environment.upstream?.status === "conflicted"
  )
    return {
      code: "resolve",
      conflicts: "resolve",
      reason: "The draft PR's review waits for the update's conflicts",
    };
  // Delivery steps judge or produce an exact revision; integration merges main itself.
  if (e && (e.kind !== "turn" || e.deliveryId || e.reviewAndFix))
    return skip("Delivery steps never follow main");
  const build = point === "turn" && !!e?.editable && !s.readOnly;
  const conflicts = build ? "resolve" : "defer";
  let code: FollowJob["code"] = "follow";
  let heldBy: FollowJob["heldBy"];
  if (d && deliveryOwns.includes(d.status)) {
    code = "hold";
    heldBy = "delivery";
  } else if (
    d &&
    (d.mode ?? "draft_pr") === "draft_pr" &&
    publishedDraft.includes(d.status) &&
    !build
  ) {
    // A Build turn already invalidates the PR's review when it is claimed.
    code = "hold";
    heldBy = "draft_pr";
  }
  const result: FollowJob = {
    code,
    conflicts,
    ...(heldBy && { heldBy }),
    ...(heldBy && {
      reason:
        heldBy === "delivery"
          ? "A delivery is in progress"
          : "The draft pull request is open",
    }),
  };
  // The environment follows the project unless the session tuned its own.
  const env = input.environment;
  const basis = definitionHash(p.definition);
  if (env.definitionBasis !== basis) {
    if (env.localDefinition) {
      const changed = changedFields(env.definition, p.definition);
      if (changed.length) result.projectChanged = changed;
    } else if (
      code !== "hold" &&
      // A question doesn't restart a running application; the next wake or Build turn adopts.
      (point === "wake" || build || env.status !== "ready")
    )
      result.adopt = { definition: p.definition, basis };
  }
  return result;
}

/** Git facts the worker reads before moving the code to main commit M. */
export interface GitFacts {
  /** M is already part of HEAD (nothing new upstream). */
  mainContained: boolean;
  /** HEAD is an ancestor of M (a fast-forward is possible). */
  headIsAncestor: boolean;
  /** The session's base is an ancestor of M (false: main was rewritten). */
  baseIsAncestor: boolean;
  /** HEAD's tree differs from the base's: the session has its own changes. */
  ownChanges: boolean;
  /** A merge is already pending in the checkout. */
  pendingMerge: boolean;
  /** Conflicts: resolve leaves them for this turn; defer only probes. */
  conflicts: "resolve" | "defer";
  /** Probed with merge-tree, for deferred conflicts. */
  mergeClean?: boolean;
}
export type GitPlan =
  | "none"
  | "fast-forward"
  | "reset"
  | "merge"
  | "probe"
  | "continue"
  | "rebase"
  | "rewritten"
  | "deferred";

/** How the worker moves the code, from the facts it read. */
export function gitPlan(f: GitFacts): GitPlan {
  if (f.pendingMerge) return "continue";
  // Main was rewritten, also backward to an ancestor of the base (which
  // HEAD then still contains): merging would keep or bring back the
  // rewritten-away commits, so this comes before the "already contained"
  // shortcut.
  if (!f.baseIsAncestor) {
    if (!f.ownChanges) return "reset";
    return f.conflicts === "resolve" ? "rebase" : "rewritten";
  }
  if (f.mainContained) return "none";
  if (!f.ownChanges) return f.headIsAncestor ? "fast-forward" : "reset";
  if (f.conflicts === "resolve") return "merge";
  if (f.mergeClean === undefined) return "probe";
  return f.mergeClean ? "merge" : "deferred";
}

/** What the worker reports after a safe point. */
export interface FollowOutcome {
  sourceId: string;
  branch: string;
  status: UpstreamStatus;
  /** The default-branch commit observed upstream. */
  seenRevision?: string;
  /** The default-branch commit the session is now based on. */
  revision?: string;
  /** The code moved to a new main. */
  moved?: { from: string; to: string; commits: number };
  /** The agent was told about `seenRevision` in this turn's context. */
  reported?: boolean;
  /** The base the agent last knew, kept by the runtime until one is recorded. */
  baseline?: string;
  /** The session's base when this turn's agent was told about `seenRevision`. */
  knownBase?: string;
  conflictPaths?: string[];
  heldBy?: Upstream["heldBy"];
  error?: string;
  at: string;
}

/**
 * The upstream record after a safe point, and whether moving the code must
 * invalidate a reviewed delivery.
 */
export function afterFollow(
  previous: Upstream | undefined,
  o: FollowOutcome,
): { upstream: Upstream; invalidate: boolean } {
  const same = previous?.sourceId === o.sourceId ? previous : undefined;
  const failed = o.status === "failed";
  const failures = failed
    ? (same?.failedRevision === o.seenRevision ? (same?.failures ?? 0) : 0) + 1
    : undefined;
  const upstream: Upstream = {
    sourceId: o.sourceId,
    branch: o.branch,
    status: o.status,
    checkedAt: o.at,
    ...((o.revision ?? same?.revision) && {
      revision: o.revision ?? same?.revision,
    }),
    ...((o.seenRevision ?? same?.seenRevision) && {
      seenRevision: o.seenRevision ?? same?.seenRevision,
    }),
    // Until a turn is told, keep the agent's baseline: the base it last knew,
    // which a wake moving the code without telling anyone would lose.
    ...(o.reported && o.seenRevision
      ? {
          reportedRevision: o.seenRevision,
          ...(o.knownBase && { reportedBase: o.knownBase }),
        }
      : (same?.reportedRevision ?? o.baseline ?? o.moved?.from) && {
          reportedRevision:
            same?.reportedRevision ?? o.baseline ?? o.moved?.from,
        }),
    // Kept until a turn is told again, like the baseline above.
    ...(!(o.reported && o.seenRevision) &&
      same?.reportedBase && { reportedBase: same.reportedBase }),
    ...(o.heldBy && { heldBy: o.heldBy }),
    ...(o.conflictPaths?.length && { conflictPaths: o.conflictPaths }),
    ...(o.error && { error: o.error.slice(0, 2000) }),
    ...(failed && { failures, failedRevision: o.seenRevision }),
    ...(o.moved
      ? { lastUpdate: { ...o.moved, at: o.at } }
      : same?.lastUpdate && { lastUpdate: same.lastUpdate }),
  };
  return { upstream, invalidate: !!o.moved };
}

/** Whether to try again a main commit that already failed to merge. */
export function retryable(upstream: Upstream | undefined, seen: string) {
  return !(
    upstream?.status === "failed" &&
    upstream.failedRevision === seen &&
    (upstream.failures ?? 0) >= maxFollowFailures
  );
}
