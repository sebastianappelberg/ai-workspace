// Default-branch following, main integration merges, crash-recoverable update
// records, and setup invalidation on manifest changes.
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { gitPlan, type GitFacts } from "../follow-machine.ts";
import {
  dependencyChange,
  followLabel,
  rebaseLabel,
  safeDiff,
  type FollowInput,
  type FollowResult,
  type FollowUpdate,
  type RuntimeHost,
} from "./types.ts";

/**
 * A main integration's merge of `revision`. An update to main that
 * following started and hasn't landed (its runtime record matches the
 * checkout) comes first: while its conflicts remain they are returned, and
 * `revision` waits; once they are resolved it lands as its own checkpoint
 * (`landed`) and `revision` is merged after it. A merge the integration
 * itself started continues.
 */
export async function mergeMain(
  host: RuntimeHost,
  id: string,
  revision: string,
  branch = "main",
) {
  ensure(/^[a-f0-9]{40,64}$/.test(revision), "Invalid main revision");
  return host.lock(id, async () => {
    const update = await pendingFollowLocked(host, id);
    if (!update) return mergeLocked(host, id, revision);
    const conflicts = await host.mergeConflicts(id);
    if (conflicts.length) return { mainRevision: revision, conflicts, update };
    // A replay cut short before it applied the session's changes is
    // recovered by the next safe point (recoveryFollow), never landed.
    ensure(
      update.kind === "merge" ||
        host.state(id)?.baseRevision === update.mainRevision,
      "An interrupted update to main must be recovered before integrating",
      409,
    );
    const landed = await landUpdate(host, id, branch, update, []);
    return { ...(await mergeLocked(host, id, revision)), landed };
  });
}

/**
 * The update to main pending in the checkout that following started (its
 * runtime record, follow.update.json), not a main integration's own merge:
 * a merge whose MERGE_HEAD is the update's main, or a replay on the
 * rewritten main it reset to.
 */
export async function pendingFollow(host: RuntimeHost, id: string) {
  return host.lock(id, () => pendingFollowLocked(host, id));
}

export async function pendingFollowLocked(host: RuntimeHost, id: string) {
  const u = savedUpdate(host, id);
  if (!u) return;
  const pending = await host.mergeHead(id);
  if (u.kind === "merge") return pending === u.mainRevision ? u : undefined;
  if (pending) return;
  const head = await host.git(id, ["rev-parse", "HEAD"]);
  return head === u.mainRevision ? u : undefined;
}

export async function mergeLocked(
  host: RuntimeHost,
  id: string,
  revision: string,
) {
  const pending = await host.mergeHead(id);
  if (pending)
    return {
      mainRevision: pending,
      conflicts: await host.mergeConflicts(id),
    };
  // A rewritten-main replay awaiting resolution (no MERGE_HEAD): its
  // conflicts are resolved first, on the main it reset to (HEAD); the
  // merge of `revision` follows once they are.
  const replay = await host.mergeConflicts(id);
  if (replay.length) {
    const head = await host.git(id, ["rev-parse", "HEAD"]);
    const state = host.state(id)!;
    if (state.baseRevision !== head)
      host.save(id, { ...state, baseRevision: head });
    return { mainRevision: head, conflicts: replay };
  }
  ensure(
    await host.revision(id),
    "Checkpoint changes before integrating main",
    409,
  );
  const result = await host.gitResult(id, [
    "-c",
    "commit.gpgSign=false",
    "merge",
    "--no-ff",
    "--no-commit",
    revision,
  ]);
  const conflicts = await host.mergeConflicts(id);
  if (result.code !== 0 && !conflicts.length) {
    // A failure without conflicts leaves nothing half-merged behind.
    if (await host.mergeHead(id))
      await host.gitResult(id, ["merge", "--abort"]);
    throw new Error(redact(result.stderr || result.stdout));
  }
  return { mainRevision: revision, conflicts };
}

/**
 * Moves the session onto the default branch's commit `main`, under the
 * session lock held once (it is not reentrant). The pure gitPlan decides
 * how from the facts read here. Nothing is pushed or delivered. Each move
 * is checkpointed so it can be undone; earlier history stays reachable
 * under refs/workbench/followed/*.
 */
export async function follow(
  host: RuntimeHost,
  id: string,
  input: FollowInput,
): Promise<FollowResult> {
  ensure(/^[a-f0-9]{40,64}$/.test(input.main), "Invalid main revision");
  return host.lock(id, async () => {
    // An update an interruption cut short still invalidates setup.
    await host.settleUpdate(id);
    try {
      const result = await followLocked(host, id, {
        ...input,
        // The runtime's own record of an update an interruption cut
        // short, whichever execution started it.
        resume: savedUpdate(host, id) ?? input.resume,
      });
      if (!result.pending) forgetUpdate(host, id);
      return result;
    } finally {
      await host.settleUpdate(id);
    }
  });
}

export async function followLocked(
  host: RuntimeHost,
  id: string,
  input: FollowInput,
): Promise<FollowResult> {
  ensure(host.state(id)?.baseRevision, "The session has no checkout yet");
  const checkpoints: FollowResult["checkpoints"] = [];
  let pendingHead = await host.mergeHead(id);
  let pendingConflicts = await host.mergeConflicts(id);
  const resumed = input.resume
    ? await resumeUpdate(
        host,
        id,
        input.resume,
        !!pendingHead || pendingConflicts.length > 0,
      )
    : undefined;
  if (resumed?.landed) {
    const u = input.resume!;
    const commits =
      u.kind === "merge" ? await host.count(id, u.oldBase, u.mainRevision) : 0;
    checkpoints.push({
      revision: resumed.landed,
      label:
        u.kind === "merge"
          ? followLabel(input.branch, u.mainRevision, commits)
          : rebaseLabel(input.branch, u.mainRevision),
      baseRevision: u.mainRevision,
      update: {
        branch: input.branch,
        from: u.oldBase,
        to: u.mainRevision,
        commits,
        kind: "after",
      },
    });
  }
  if (resumed?.rolledBack) {
    pendingHead = await host.mergeHead(id);
    pendingConflicts = await host.mergeConflicts(id);
  }
  const state = host.state(id)!;
  const M = input.main;
  const base = state.baseRevision!;
  // A rebase whose replay finished before the interruption lands now.
  const pending =
    !!pendingHead || pendingConflicts.length > 0 || !!resumed?.replayed;
  if (!pending && !(await host.revision(id)))
    checkpoints.push(
      await host.checkpointLocked(id, "Before updating to main"),
    );
  const head = await host.git(id, ["rev-parse", "HEAD"]);
  const [headTree, baseTree] = (
    await host.git(id, ["rev-parse", `${head}^{tree}`, `${base}^{tree}`])
  ).split("\n");
  const facts: GitFacts = {
    pendingMerge: pending,
    mainContained: await host.ancestor(id, M, head),
    headIsAncestor: await host.ancestor(id, head, M),
    baseIsAncestor: await host.ancestor(id, base, M),
    ownChanges: headTree !== baseTree,
    conflicts: input.conflicts,
  };
  let plan = gitPlan(facts);
  let probed: string[] = [];
  if (plan === "probe") {
    const probe = await host.probeMerge(id, M);
    probed = probe.conflicts;
    plan = gitPlan({ ...facts, mergeClean: probe.clean });
  }
  const commits = facts.baseIsAncestor
    ? Number(await host.git(id, ["rev-list", "--count", `${base}..${M}`]))
    : 0;
  const label = followLabel(input.branch, M, commits);
  const update = (kind: "before" | "after") => ({
    branch: input.branch,
    from: base,
    to: M,
    commits,
    kind,
  });
  const result = (
    status: FollowResult["status"],
    extra: Partial<FollowResult> = {},
  ): FollowResult => ({
    plan,
    status,
    from: base,
    to: M,
    commits,
    checkpoints,
    conflicts: [],
    ...extra,
  });
  /** The code now holds M: the base follows, and changed dependencies rerun setup. */
  const landed = async (moved: boolean) => {
    const revision = await host.git(id, ["rev-parse", "HEAD"]);
    host.save(id, { ...host.state(id)!, revision, baseRevision: M });
    if (moved) {
      await host.invalidateSetup(id, head);
      checkpoints.push({
        revision,
        label,
        baseRevision: M,
        update: update("after"),
      });
    }
    return revision;
  };
  const keep = () =>
    host.git(id, [
      "update-ref",
      `refs/workbench/followed/${head.slice(0, 12)}`,
      head,
    ]);
  if (input.only === "continue" && plan !== "continue")
    return result("current");
  switch (plan) {
    case "continue": {
      // The update pending in the checkout, also one an earlier turn
      // started. A rebase leaves conflicts without MERGE_HEAD on the
      // rewritten main it reset to, which is HEAD; an interruption may
      // have come before it saved that main as the base.
      const target = pendingHead ?? head;
      const own =
        input.resume && input.resume.mainRevision === target && input.resume;
      const pendingUpdate: FollowUpdate = {
        kind: pendingHead ? "merge" : "rebase",
        mainRevision: target,
        before: own ? own.before : head,
        oldBase: own ? own.oldBase : base,
      };
      if (!pendingHead && base !== target) {
        host.save(id, { ...host.state(id)!, baseRevision: target });
      }
      if (pendingConflicts.length)
        return result("conflicted", {
          to: pendingUpdate.mainRevision,
          conflicts: pendingConflicts,
          pending: pendingUpdate,
          ...(!pendingHead && { rebasing: true }),
        });
      // Every conflict was resolved: the pending update lands now.
      const landedCheckpoint = await landUpdate(
        host,
        id,
        input.branch,
        pendingUpdate,
        [],
      );
      checkpoints.push(landedCheckpoint);
      return result("current", {
        from: pendingUpdate.oldBase,
        to: pendingUpdate.mainRevision,
        commits: landedCheckpoint.update.commits,
        moved: true,
      });
    }
    case "none":
      // Main is already part of the session (an earlier merge or
      // publication); the base only ever moves forward along main. A
      // checkout exactly at M is based on M whatever came before.
      if (base !== M && (facts.baseIsAncestor || head === M))
        await landed(false);
      return result("current");
    case "rewritten":
      return result("rewritten");
    case "deferred":
      return result("deferred", { conflicts: probed });
  }
  await input.intent?.(plan, head, base);
  markUpdate(host, id, head);
  if (plan === "merge" || plan === "rebase")
    saveUpdate(host, id, {
      kind: plan,
      mainRevision: M,
      before: head,
      oldBase: base,
    });
  if (plan === "fast-forward") {
    await host.git(id, ["merge", "--ff-only", M]);
    await landed(true);
    return result("current", { moved: true });
  }
  if (plan === "reset") {
    await keep();
    await host.git(id, ["reset", "--keep", M]);
    await landed(true);
    return result("current", { moved: true });
  }
  checkpoints.push({
    revision: head,
    label: "Before updating to main",
    baseRevision: base,
    update: update("before"),
  });
  const pendingUpdate = (kind: FollowUpdate["kind"]): FollowUpdate => ({
    kind,
    mainRevision: M,
    before: head,
    oldBase: base,
  });
  if (plan === "merge") {
    const { conflicts } = await mergeLocked(host, id, M);
    if (conflicts.length) {
      // The files on disk moved even though the merge waits.
      await host.invalidateSetup(id, head);
      return result("conflicted", {
        conflicts,
        pending: pendingUpdate("merge"),
      });
    }
    await host.git(id, ["-c", "commit.gpgSign=false", "commit", "-m", label]);
    await landed(true);
    return result("current", { moved: true });
  }
  // rebase: main was rewritten under the session's own changes, which
  // are reapplied on top of the new main.
  // The session's net change as one commit on its old base, replayed on
  // the new main with Git's three-way merge (old base as merge base).
  const squash = await host.git(id, [
    "-c",
    "commit.gpgSign=false",
    "commit-tree",
    `${head}^{tree}`,
    "-p",
    base,
    "-m",
    "Session changes",
  ]);
  await keep();
  await host.git(id, ["reset", "--hard", M]);
  const applied = await host.gitResult(id, [
    "cherry-pick",
    "--no-commit",
    squash,
  ]);
  const conflicts = await host.mergeConflicts(id);
  if (applied.code !== 0 && !conflicts.length) {
    await host.gitResult(id, ["cherry-pick", "--abort"]);
    await host.git(id, ["reset", "--hard", head]);
    throw new Error(
      redact(applied.stderr || "The session's changes could not be reapplied"),
    );
  }
  const rebased = rebaseLabel(input.branch, M);
  host.save(id, { ...host.state(id)!, baseRevision: M });
  await host.invalidateSetup(id, head);
  if (conflicts.length)
    return result("conflicted", {
      conflicts,
      rebasing: true,
      pending: pendingUpdate("rebase"),
    });
  await commitUpdate(host, id, rebased);
  const revision = await host.git(id, ["rev-parse", "HEAD"]);
  host.save(id, { ...host.state(id)!, revision, baseRevision: M });
  checkpoints.push({
    revision,
    label: rebased,
    baseRevision: M,
    update: update("after"),
  });
  return result("current", { moved: true });
}

/**
 * The base the agent last knew, for a repository whose application record
 * has no baseline yet (upstream.reportedRevision). Following main records it
 * before anything moves the checkout, so an update interrupted before its
 * report reached the application is still described from there.
 */
export function followBaseline(
  host: RuntimeHost,
  id: string,
  sourceId: string,
): string | undefined {
  const file = resolve(host.directory(id), "follow.baseline.json");
  if (!existsSync(file)) return;
  try {
    const b = JSON.parse(readFileSync(file, "utf8")) as {
      sourceId?: string;
      /** Written before sources were named so (data version 18). */
      repositoryId?: string;
      revision?: string;
    };
    if (
      (b.sourceId ?? b.repositoryId) === sourceId &&
      typeof b.revision === "string" &&
      /^[a-f0-9]{40,64}$/.test(b.revision)
    )
      return b.revision;
  } catch {
    /* An unreadable record is treated as absent. */
  }
}

export function keepFollowBaseline(
  host: RuntimeHost,
  id: string,
  sourceId: string,
  revision: string,
) {
  const file = resolve(host.directory(id), "follow.baseline.json");
  writeFileSync(`${file}.tmp`, JSON.stringify({ sourceId, revision }));
  renameSync(`${file}.tmp`, file);
}

export function forgetFollowBaseline(host: RuntimeHost, id: string) {
  rmSync(resolve(host.directory(id), "follow.baseline.json"), {
    force: true,
  });
}

/**
 * The merge or rebase this session's runtime started and has not finished,
 * saved before the checkout changed, so any later execution (a new turn or
 * a wake, not only the one that started it) resumes it before a new plan.
 */
export function savedUpdate(
  host: RuntimeHost,
  id: string,
): FollowUpdate | undefined {
  const file = resolve(host.directory(id), "follow.update.json");
  if (!existsSync(file)) return;
  try {
    const u = JSON.parse(readFileSync(file, "utf8")) as FollowUpdate;
    const sha = /^[a-f0-9]{40,64}$/;
    if (
      (u.kind === "merge" || u.kind === "rebase") &&
      [u.mainRevision, u.before, u.oldBase].every((r) => sha.test(r))
    )
      return {
        kind: u.kind,
        mainRevision: u.mainRevision,
        before: u.before,
        oldBase: u.oldBase,
      };
  } catch {
    /* An unreadable record is treated as absent. */
  }
}

export function saveUpdate(host: RuntimeHost, id: string, u: FollowUpdate) {
  const file = resolve(host.directory(id), "follow.update.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(u));
  renameSync(`${file}.tmp`, file);
}

export function forgetUpdate(host: RuntimeHost, id: string) {
  rmSync(resolve(host.directory(id), "follow.update.json"), { force: true });
}

/**
 * Records, before an update moves files, the checkout setup last saw
 * (`from`), so its invalidation survives an interruption. An earlier
 * unsettled record is kept: no setup ran since, so it is still what setup saw.
 */
export function markUpdate(host: RuntimeHost, id: string, from: string) {
  const marker = resolve(host.directory(id), "setup.update");
  if (!existsSync(marker)) writeFileSync(marker, from);
}

/** Applies a recorded update's setup invalidation, then forgets the record. */
export async function settleUpdate(host: RuntimeHost, id: string) {
  const marker = resolve(host.directory(id), "setup.update");
  if (!existsSync(marker)) return;
  const from = readFileSync(marker, "utf8").trim();
  try {
    await host.invalidateSetup(id, from);
  } catch {
    // The recorded commit is unreadable: rerunning setup is the safe side.
    if (host.state(id)?.definition?.setup)
      writeFileSync(resolve(host.directory(id), "setup.stale"), "");
  }
  rmSync(marker, { force: true });
}

/**
 * Commits a landing update. A merge always commits (it records main as a
 * parent); a replay whose changes main already holds, or whose conflicts
 * were all resolved to main's side, changes nothing: it lands on main
 * itself, with no commit.
 */
export async function commitUpdate(
  host: RuntimeHost,
  id: string,
  label: string,
) {
  if (!(await host.mergeHead(id))) {
    await host.stageAll(id);
    if ((await host.gitResult(id, ["diff", "--cached", "--quiet"])).code === 0)
      return;
  }
  await host.git(id, ["-c", "commit.gpgSign=false", "commit", "-m", label]);
}

/**
 * Marks setup stale when dependency manifests on disk differ from `from`
 * (the checkout setup last saw before an update), so preparation reruns
 * it. Extra paths count as changed too: conflicted files setup may have
 * read with markers in them.
 */
export async function invalidateSetup(
  host: RuntimeHost,
  id: string,
  from: string,
  extra: string[] = [],
) {
  const definition = host.state(id)?.definition;
  if (!definition) return;
  const changed = (
    await host.git(id, ["diff", ...safeDiff, "--name-only", "-z", from, "--"])
  )
    .split("\0")
    .filter(Boolean);
  if (dependencyChange(definition, [...changed, ...extra]))
    writeFileSync(resolve(host.directory(id), "setup.stale"), "");
}

/**
 * Resumes an update this turn saved before an interruption, when nothing
 * is pending in the checkout to continue:
 * - a merge or rebase that already committed has landed (its base is
 *   saved if it wasn't yet);
 * - a rebase stopped after resetting to the new main: if its replay
 *   finished (the new base is saved), it lands; otherwise the checkout
 *   goes back to the session's own head, kept under
 *   refs/workbench/followed/*, and its old base, for a fresh plan.
 * Any other HEAD is left alone: work after the update is never undone.
 */
export async function resumeUpdate(
  host: RuntimeHost,
  id: string,
  u: FollowUpdate,
  pending: boolean,
) {
  if (pending) return;
  const head = await host.git(id, ["rev-parse", "HEAD"]);
  if (head === u.before) return;
  const state = host.state(id)!;
  const parents = (
    await host.git(id, ["rev-list", "--parents", "-n", "1", head])
  ).split(" ");
  const committed =
    u.kind === "merge"
      ? parents[1] === u.before && parents[2] === u.mainRevision
      : parents.length === 2 &&
        parents[1] === u.mainRevision &&
        state.baseRevision === u.mainRevision;
  if (committed) {
    if (state.baseRevision !== u.mainRevision) {
      host.save(id, {
        ...state,
        revision: head,
        baseRevision: u.mainRevision,
      });
      await host.invalidateSetup(id, u.before);
    }
    return { landed: head };
  }
  if (u.kind !== "rebase" || head !== u.mainRevision) return;
  if (state.baseRevision === u.mainRevision) return { replayed: true };
  const kept = await host.gitResult(id, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/workbench/followed/${u.before.slice(0, 12)}^{commit}`,
  ]);
  const target = kept.code === 0 ? kept.stdout.trim() : u.before;
  markUpdate(host, id, head);
  await host.gitResult(id, ["cherry-pick", "--quit"]);
  await host.git(id, ["reset", "--hard", target]);
  host.save(id, { ...state, revision: target, baseRevision: u.oldBase });
  // Setup may have rerun on the half-applied tree.
  await host.invalidateSetup(id, u.mainRevision);
  return { rolledBack: true };
}

/** Commits a pending update whose conflicts are resolved, as its own checkpoint. */
export async function landUpdate(
  host: RuntimeHost,
  id: string,
  branch: string,
  u: FollowUpdate,
  resolved: string[],
) {
  const merged = (await host.mergeHead(id)) ?? u.mainRevision;
  const commits =
    u.kind === "merge" ? await host.count(id, u.oldBase, merged) : 0;
  const label =
    u.kind === "merge"
      ? followLabel(branch, merged, commits)
      : rebaseLabel(branch, merged);
  await host.stageAll(id);
  // Setup may have run on the conflicted tree: everything the update
  // changes, and every resolved file, counts.
  const head = await host.git(id, ["rev-parse", "HEAD"]);
  await host.invalidateSetup(id, head, resolved);
  if (u.before !== head) await host.invalidateSetup(id, u.before);
  await commitUpdate(host, id, label);
  const revision = await host.git(id, ["rev-parse", "HEAD"]);
  host.save(id, { ...host.state(id)!, revision, baseRevision: merged });
  forgetUpdate(host, id);
  return {
    revision,
    label,
    baseRevision: merged,
    update: {
      branch,
      from: u.oldBase,
      to: merged,
      commits,
      kind: "after" as const,
    },
  };
}

/**
 * Lands an update whose conflicts the agent resolved (resolve_conflicts):
 * the merge, or a rebase's reapplied changes, commit as their own
 * checkpoint, and changed dependencies rerun setup.
 */
export async function finishUpdate(
  host: RuntimeHost,
  id: string,
  branch: string,
  update: FollowUpdate,
  resolved: string[],
) {
  return host.lock(id, async () => {
    if ((await host.mergeConflicts(id)).length) return undefined;
    return landUpdate(host, id, branch, update, resolved);
  });
}
