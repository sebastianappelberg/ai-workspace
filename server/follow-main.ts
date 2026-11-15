// The worker's side of following the default branch at a safe point (the
// start of a turn or a wake). The application decided whether and how
// (job.follow, server/follow-machine.ts); this reads the remote through the
// trusted mirror, moves the code with Runtime.follow, adopts the project's
// definition for an untuned session, and describes what changed for the
// agent's context. It never pushes or delivers, and a failure never fails
// the turn or wake: the session continues on its current code and says so.
import { redact } from "../contract/redact.ts";
import { remoteHead, syncMain } from "./main-delivery.ts";
import { changedFields, retryable } from "./follow-machine.ts";
import { dataVolumes } from "./validation.ts";
import { safeDiff, type FollowUpdate, type Runtime } from "./runtime.ts";
import type { FollowReport } from "./protocol.ts";
import type {
  Environment,
  FollowJob,
  MainContext,
  Project,
  Session,
} from "../shared/types.ts";

export interface FollowTarget {
  session: Session;
  project: Project;
  environment: Environment;
  follow?: FollowJob;
}
export interface Followed {
  /** For the application (evidence / operationComplete). */
  report?: FollowReport;
  checkpoints: NonNullable<FollowReport["checkpoints"]>;
  /** For the agent (`context.main`). */
  main?: MainContext;
  /** The update left conflicted, for the turn to own (TurnState.update). */
  update?: FollowUpdate;
  /** The turn's saved update was settled locally (landed or rolled back). */
  recovered?: boolean;
}

const maxSubjects = 20;

/** Adopts the project's definition in a session without its own tuning. */
async function adopt(runtime: Runtime, target: FollowTarget) {
  const adopt = target.follow?.adopt;
  if (!adopt) return;
  const id = target.session.id;
  const state = runtime.state(id);
  const next = adopt.definition;
  // Before the first preparation there is nothing to reconfigure: the
  // preparation itself starts from the project's definition.
  if (!state) {
    const changed = changedFields(target.environment.definition, next);
    target.environment = { ...target.environment, definition: next };
    return { basis: adopt.basis, changed, removedVolumes: [] };
  }
  const definition = runtime.infer(id, next);
  const changed = changedFields(state.definition, definition);
  const declared = dataVolumes(definition);
  const removedVolumes = dataVolumes(state.definition).filter(
    (v) => !declared.includes(v),
  );
  if (changed.length) await runtime.configure(id, definition);
  target.environment = { ...target.environment, definition };
  return { basis: adopt.basis, changed, removedVolumes };
}

/** How main moved between `since` and `to`, for the agent to reread. */
async function movement(
  runtime: Runtime,
  id: string,
  since: string | undefined,
  to: string,
) {
  if (!since || since === to) return { commits: 0 };
  const ancestor =
    (await runtime.gitResult(id, ["merge-base", "--is-ancestor", since, to]))
      .code === 0;
  if (!ancestor) return { commits: 0 };
  const range = `${since}..${to}`;
  const commits = Number(await runtime.git(id, ["rev-list", "--count", range]));
  const subjects = (
    await runtime.git(id, [
      "log",
      "--no-merges",
      `--max-count=${maxSubjects}`,
      "--format=%s",
      range,
    ])
  )
    .split("\n")
    .filter(Boolean)
    .map((s) => s.slice(0, 200));
  if (commits > subjects.length)
    subjects.push(`and ${commits - subjects.length} more`);
  const areas = (
    await runtime.git(id, ["diff", ...safeDiff, "--dirstat=files,3", since, to])
  )
    .split("\n")
    .map((line) => /^\s*([\d.]+)%\s+(.+)$/.exec(line))
    .filter((m): m is RegExpExecArray => !!m)
    .slice(0, 10)
    .map((m) => ({ path: m[2], percent: Number(m[1]) }));
  const files = (
    await runtime.git(id, ["diff", ...safeDiff, "--name-only", since, to])
  )
    .split("\n")
    .filter(Boolean);
  return {
    commits,
    untrustedCommitSubjects: subjects,
    areas: areas.map((a) => ({
      path: a.path,
      files: files.filter((f) => f.startsWith(a.path)).length,
    })),
  };
}

/**
 * How many of the `commits` main moved since the agent's baseline the
 * session's code already holds, for example because a wake adopted them.
 */
async function adoptedCommits(
  runtime: Runtime,
  id: string,
  since: string | undefined,
  base: string | undefined,
  to: string,
  commits: number,
) {
  if (!commits || !since || !base || base === since) return 0;
  if (base === to) return commits;
  const ancestor = async (a: string, b: string) =>
    (await runtime.gitResult(id, ["merge-base", "--is-ancestor", a, b]))
      .code === 0;
  if (!(await ancestor(since, base)) || !(await ancestor(base, to))) return 0;
  return Number(
    await runtime.git(id, ["rev-list", "--count", `${since}..${base}`]),
  );
}

/**
 * Follows the default branch at a safe point. `point` turn reports what the
 * agent is told (reportedRevision); `intent` saves a turn's update before the
 * checkout changes, so a resumed attempt recognizes its own pending merge.
 */
export async function followMain(
  runtime: Runtime,
  target: FollowTarget,
  token: string | undefined,
  options: {
    point: "turn" | "wake";
    intent?: (update: {
      kind: "merge" | "rebase";
      mainRevision: string;
      branch: string;
      before: string;
      oldBase: string;
    }) => Promise<unknown>;
    /** The update this turn saved before it was interrupted, to resume. */
    resume?: FollowUpdate;
  },
): Promise<Followed> {
  const follow = target.follow;
  const none: Followed = { checkpoints: [] };
  if (!follow || follow.code === "skip") return none;
  const { session, project } = target;
  const id = session.id;
  const repo = project.repositories.find((r) => r.id === session.repositoryId);
  if (!repo) return none;
  const previous =
    target.environment.upstream?.repositoryId === repo.id
      ? target.environment.upstream
      : undefined;
  const at = () => new Date().toISOString();
  const definition = await adopt(runtime, target).catch((error) => {
    console.error(`Adopting the project definition: ${redact(String(error))}`);
    return undefined;
  });
  const definitionContext = (definition || follow.projectChanged) && {
    ...(definition?.changed.length && {
      adopted: true,
      changed: definition.changed,
    }),
    ...(definition?.removedVolumes.length && {
      removedVolumes: definition.removedVolumes,
    }),
    ...(follow.projectChanged && { projectChanged: follow.projectChanged }),
  };
  // The agent's baseline, set below once the checkout exists.
  let baseline: string | undefined;
  // Set once this turn's context described how main moved up to its commit.
  let conveyed = false;
  // Checkpoints a local recovery recorded before the remote was read.
  let carried: Followed["checkpoints"] = [];
  const base = (
    report: Omit<FollowReport, "repositoryId" | "at" | "reported">,
    main: Partial<MainContext> = {},
    own: Followed["checkpoints"] = [],
  ): Followed => {
    const checkpoints = [...carried, ...own];
    return {
      report: {
        repositoryId: repo.id,
        at: at(),
        // Only a turn whose context described main up to seenRevision moves
        // the agent's baseline; an outage or a local recovery keeps it.
        reported: options.point === "turn" && conveyed,
        ...(!previous?.reportedRevision && baseline && { baseline }),
        // The base the agent's code had when it was told: a held turn is told
        // of a main the session hasn't taken, which a later turn adopts.
        ...(options.point === "turn" &&
          conveyed && { knownBase: runtime.state(id)?.baseRevision }),
        ...report,
        ...(checkpoints.length && { checkpoints }),
        ...(definition && { definition }),
      },
      checkpoints,
      main: {
        branch: report.branch,
        revision: report.seenRevision,
        commits: 0,
        status: report.status,
        ...(report.conflictPaths?.length && {
          conflictPaths: report.conflictPaths,
        }),
        ...(report.heldBy && { heldBy: report.heldBy }),
        ...(report.error && { error: report.error }),
        ...main,
        ...(definitionContext &&
          Object.keys(definitionContext).length && {
            definition: definitionContext,
          }),
      },
    };
  };
  // The first preparation clones the current main itself.
  const state = runtime.state(id);
  const branch = previous?.branch ?? repo.defaultBranch ?? "main";
  if (!state?.baseRevision)
    return definition
      ? { ...base({ branch, status: "current" }), main: undefined }
      : none;
  // The agent's baseline. Until the application records one, it is kept
  // with the runtime before anything moves the checkout: an update cut short
  // before its report arrived would otherwise be measured from the base it
  // had already advanced, and the agent would never hear of it.
  baseline = previous?.reportedRevision;
  if (baseline) runtime.forgetFollowBaseline(id);
  else {
    baseline = runtime.followBaseline(id, repo.id);
    if (!baseline) {
      baseline = state.baseRevision;
      runtime.keepFollowBaseline(id, repo.id, baseline);
    }
  }
  /**
   * Finishes or settles a pending update without the remote: a draft PR's
   * resolving step, and a turn resuming its saved update, which recovers
   * locally first so an unreachable GitHub or a hold can't skip recovery.
   */
  const local = async (resume?: FollowUpdate) => {
    const result = await runtime.follow(id, {
      main: resume?.mainRevision ?? state.baseRevision!,
      branch,
      conflicts: "resolve",
      only: "continue",
      resume,
    });
    const seen = previous?.seenRevision ?? result.to;
    return {
      result,
      followed: {
        ...base(
          {
            branch,
            status: result.status,
            seenRevision: seen,
            ...(runtime.state(id)?.baseRevision === seen && { revision: seen }),
            ...(result.moved && {
              moved: {
                from: result.from,
                to: result.to,
                commits: result.commits,
              },
            }),
            ...(result.conflicts.length && { conflictPaths: result.conflicts }),
          },
          { status: result.moved ? "updated" : result.status },
          result.checkpoints,
        ),
        ...(result.pending && { update: result.pending }),
      } as Followed,
    };
  };
  const failure = (error: unknown) =>
    base({
      branch,
      status: "failed",
      error: redact(String(error).replace(/^Error: /, "")).slice(0, 2000),
    });
  if (follow.code === "resolve") {
    try {
      return (await local(options.resume)).followed;
    } catch (error) {
      return failure(error);
    }
  }
  let recovered = false;
  // A pending update in the checkout, also one an earlier turn left, is
  // claimed before the remote is read: an outage keeps its conflicts and
  // their ownership instead of reporting only "unreachable". Under a hold a
  // delivery may own that merge, so only the turn's own saved one resumes.
  // The runtime's record of an unfinished update (any execution's, cut
  // short by an interruption) is recovered first too; under a hold only a
  // rebase, whose interruption can leave the session's own work out of the
  // checkout with nothing pending to show it.
  const unfinished = runtime.savedUpdate(id);
  if (
    options.resume ||
    (follow.code === "follow" &&
      (!!unfinished || (await runtime.merging(id)))) ||
    unfinished?.kind === "rebase"
  ) {
    try {
      const { result, followed } = await local(unfinished ?? options.resume);
      // Conflicts still pending come first; a newer main waits for them.
      if (result.status === "conflicted") return followed;
      carried = result.checkpoints;
      recovered = true;
    } catch (error) {
      return failure(error);
    }
  }
  const settled = (f: Followed): Followed =>
    recovered ? { ...f, recovered } : f;
  let head: { branch: string; revision?: string; cached?: boolean };
  try {
    head = await remoteHead(
      runtime,
      id,
      repo.remote,
      token ?? "",
      repo.defaultBranch,
      true,
    );
  } catch (error) {
    return settled(
      base(
        {
          branch,
          status: "unreachable",
          error: redact(String(error).replace(/^Error: /, "")).slice(0, 2000),
        },
        { checkedAt: previous?.checkedAt },
      ),
    );
  }
  let M: string;
  try {
    M = await syncMain(
      runtime,
      id,
      repo.remote,
      token ?? "",
      head.branch,
      head.revision,
    );
  } catch (error) {
    return settled(
      base({
        branch: head.branch,
        status: "unreachable",
        error: redact(String(error).replace(/^Error: /, "")).slice(0, 2000),
      }),
    );
  }
  // A cached answer that would rewrite the session's base (for example an
  // older main than one already followed) is confirmed with GitHub before
  // anything is reset or rebased.
  const current = runtime.state(id)?.baseRevision;
  if (
    head.cached &&
    current &&
    current !== M &&
    (await runtime.gitResult(id, ["merge-base", "--is-ancestor", current, M]))
      .code !== 0
  ) {
    try {
      head = await remoteHead(
        runtime,
        id,
        repo.remote,
        token ?? "",
        repo.defaultBranch,
      );
      M = await syncMain(
        runtime,
        id,
        repo.remote,
        token ?? "",
        head.branch,
        head.revision,
      );
    } catch (error) {
      return settled(
        base({
          branch: head.branch,
          status: "unreachable",
          error: redact(String(error).replace(/^Error: /, "")).slice(0, 2000),
        }),
      );
    }
  }
  // Measured from the base the agent's code last had, so commits a held
  // turn only mentioned are still described once the session takes them.
  const knownBase = previous?.reportedBase;
  const ancestor = async (a: string, b: string) =>
    (await runtime.gitResult(id, ["merge-base", "--is-ancestor", a, b]))
      .code === 0;
  const since =
    knownBase &&
    baseline &&
    knownBase !== baseline &&
    (await ancestor(knownBase, baseline)) &&
    (await ancestor(baseline, M))
      ? knownBase
      : baseline;
  const described =
    since && baseline && since !== baseline
      ? Number(
          await runtime.git(id, [
            "rev-list",
            "--count",
            `${since}..${baseline}`,
          ]),
        )
      : 0;
  const told = async () => {
    const moved = {
      ...(await movement(runtime, id, since, M)),
      ...(described && { described }),
    };
    const adopted = await adoptedCommits(
      runtime,
      id,
      since,
      runtime.state(id)?.baseRevision,
      M,
      moved.commits,
    );
    conveyed = true;
    return adopted ? { ...moved, adopted } : moved;
  };
  if (follow.code === "hold")
    return settled(
      base(
        {
          branch: head.branch,
          status: "held",
          seenRevision: M,
          heldBy: follow.heldBy,
        },
        { ...(await told()), since },
      ),
    );
  if (!retryable(previous, M))
    return settled(
      base(
        {
          branch: head.branch,
          status: "failed",
          seenRevision: M,
          error: previous?.error,
        },
        { ...(await told()), since },
      ),
    );
  try {
    const result = await runtime.follow(id, {
      main: M,
      branch: head.branch,
      conflicts: follow.conflicts,
      intent: (plan, before, oldBase) =>
        plan === "merge" || plan === "rebase"
          ? (options.intent?.({
              kind: plan,
              mainRevision: M,
              branch: head.branch,
              before,
              oldBase,
            }) ?? Promise.resolve())
          : Promise.resolve(),
    });
    const based = runtime.state(id)?.baseRevision;
    const followed = base(
      {
        branch: head.branch,
        status: result.status,
        seenRevision: M,
        ...(based === M && { revision: M }),
        ...(result.moved && {
          moved: { from: result.from, to: result.to, commits: result.commits },
        }),
        ...(result.conflicts.length && { conflictPaths: result.conflicts }),
      },
      {
        ...(await told()),
        since,
        status:
          result.moved && result.status === "current"
            ? "updated"
            : result.status,
      },
      result.checkpoints,
    );
    return settled(
      result.pending ? { ...followed, update: result.pending } : followed,
    );
  } catch (error) {
    return settled(
      base(
        {
          branch: head.branch,
          status: "failed",
          seenRevision: M,
          error: redact(String(error).replace(/^Error: /, "")).slice(0, 2000),
        },
        { ...(await told().catch(() => ({ commits: 0 }))), since },
      ),
    );
  }
}

/**
 * A safe point that would not follow (a delivery step, a recovered turn)
 * still finishes, locally, an update the runtime left unfinished: a replay
 * interrupted between its reset and its replay leaves the session's own work
 * out of the checkout, and every checkpoint, review snapshot or preview
 * taken from it would miss that work.
 *
 * Never under manual control: finishing can reset the checkout, which would
 * discard the owner's edits. Taking control recovers first (the worker's
 * prepareManual), so nothing is left unfinished while the owner edits.
 */
export function recoveryFollow(
  runtime: Runtime,
  session: { id: string; writer?: Session["writer"] },
  follow: FollowJob | undefined,
): FollowJob | undefined {
  if (session.writer === "owner" || session.writer === "handoff") return;
  if (!runtime.savedUpdate(session.id)) return;
  return { code: "resolve", conflicts: follow?.conflicts ?? "resolve" };
}

/**
 * The follow report for a pending update that landed once its conflicts were
 * resolved (resolve_conflicts, or a main integration finishing it first): it
 * records the update's checkpoint and moves the base, as a safe point would.
 */
export function landedReport(
  repositoryId: string,
  landed: NonNullable<Awaited<ReturnType<Runtime["finishUpdate"]>>>,
): FollowReport {
  return {
    repositoryId,
    branch: landed.update.branch,
    status: "current",
    seenRevision: landed.baseRevision,
    revision: landed.baseRevision,
    moved: {
      from: landed.update.from,
      to: landed.baseRevision,
      commits: landed.update.commits,
    },
    reported: true,
    at: new Date().toISOString(),
    checkpoints: [landed],
  };
}

/** One quiet activity line for what a safe point did, if anything worth saying. */
export function followLine(r: FollowReport) {
  const sha = r.seenRevision?.slice(0, 7) ?? "";
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  const lines: string[] = [];
  if (r.moved)
    lines.push(
      `Updated to ${r.branch} ${r.moved.to.slice(0, 7)} (+${r.moved.commits} commit${r.moved.commits === 1 ? "" : "s"})`,
    );
  else if (r.status === "conflicted")
    lines.push(
      `${r.branch} ${sha} conflicts in ${files(r.conflictPaths?.length ?? 0)}; resolving them comes first`,
    );
  else if (r.status === "deferred")
    lines.push(
      `${r.branch} ${sha} would conflict in ${files(r.conflictPaths?.length ?? 0)}; the next Build turn merges it`,
    );
  else if (r.status === "held")
    lines.push(
      r.heldBy === "draft_pr"
        ? `Not following ${r.branch} while the draft PR is open`
        : `Not following ${r.branch} while a delivery is in progress`,
    );
  else if (r.status === "unreachable")
    lines.push(`Couldn't check ${r.branch}: ${r.error ?? "unreachable"}`);
  else if (r.status === "failed")
    lines.push(`Updating to ${r.branch} failed: ${r.error ?? "unknown error"}`);
  else if (r.status === "rewritten")
    lines.push(
      `${r.branch} was rewritten; the next Build turn moves this session's changes onto it`,
    );
  if (r.definition?.changed.length)
    lines.push(
      `Environment now uses the project's definition (${r.definition.changed.join(", ")})${r.definition.removedVolumes.length ? `; removed data volumes: ${r.definition.removedVolumes.join(", ")}` : ""}`,
    );
  return lines.join(". ").slice(0, 500) || undefined;
}
