// Host-side session Git operations, hardened mirror cloning, staging without
// descending into nested repositories, checkpoints, diffs, and conflict handling.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import {
  localGitEnvironment,
  remoteGit,
  remoteGitError,
} from "../git-credentials.ts";
import { savedUpdate } from "./follow.ts";
import { reviewDependencies } from "./review-dependencies.ts";
import {
  dependencyDirectories,
  hash,
  mainRef,
  safeDiff,
  type CloneSource,
  type RuntimeHost,
} from "./types.ts";

/**
 * The commit a nested repository's HEAD names, read from its files alone:
 * a `.git` file's gitdir, a worktree's commondir, loose and packed refs.
 * No Git command runs, so none of that repository's config does either.
 * Unreadable or unusual layouts (such as reftable) give undefined.
 */
export function nestedHead(dotGit: string): string | undefined {
  const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
  const text = (path: string) => {
    try {
      const stat = statSync(path);
      return stat.isFile() && stat.size < 1 << 16
        ? readFileSync(path, "utf8")
        : undefined;
    } catch {
      return undefined;
    }
  };
  let gitDir = dotGit;
  try {
    if (statSync(dotGit).isFile()) {
      const link = /^gitdir: *(.+?)\r?$/m.exec(text(dotGit) ?? "")?.[1];
      if (!link) return undefined;
      gitDir = resolve(dirname(dotGit), link);
    }
  } catch {
    return undefined;
  }
  const common = text(resolve(gitDir, "commondir"))?.trim();
  const commonDir = common ? resolve(gitDir, common) : gitDir;
  const packed = () => {
    const refs = new Map<string, string>();
    for (const line of (text(resolve(commonDir, "packed-refs")) ?? "").split(
      "\n",
    )) {
      const [value, name] = line.trim().split(" ");
      if (name && oid.test(value)) refs.set(name, value);
    }
    return refs;
  };
  let value = text(resolve(gitDir, "HEAD"))?.trim();
  for (let depth = 0; value && depth < 5; depth++) {
    if (oid.test(value)) return value;
    const ref = /^ref: *(refs\/\S+)$/.exec(value)?.[1];
    if (!ref || ref.split("/").some((part) => part === ".." || part === "."))
      return undefined;
    value = (
      text(resolve(gitDir, ref)) ??
      text(resolve(commonDir, ref)) ??
      packed().get(ref)
    )?.trim();
  }
  return undefined;
}

/** The Git subcommand in `args`, past global options such as `-c name=value`. */
export function gitSubcommand(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-c" || a === "-C" || a === "--git-dir" || a === "--work-tree") {
      i++;
      continue;
    }
    if (!a.startsWith("-")) return a;
  }
  return undefined;
}

export async function git(
  host: RuntimeHost,
  id: string,
  args: string[],
  input?: string,
) {
  const r = await host.gitResult(id, args, input);
  if (r.code) throw new Error(redact((r.stderr || r.stdout).slice(-5000)));
  return r.stdout.trim();
}

// Session Git for callers that expect some non-zero exits.
export function gitResult(
  host: RuntimeHost,
  id: string,
  args: string[],
  input?: string,
) {
  return host.run(
    "git",
    [
      "--git-dir",
      resolve(host.directory(id), "git"),
      "--work-tree",
      host.repo(id),
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      // Never descend into nested repositories (fetches, checkouts, resets).
      "-c",
      "submodule.recurse=false",
      "-c",
      "fetch.recurseSubmodules=false",
      // Windows files carry no executable bit; as Git's own Windows default,
      // keep recorded modes instead of committing every script as 100644.
      ...(process.platform === "win32" ? ["-c", "core.filemode=false"] : []),
      "-c",
      "user.name=Workspace",
      "-c",
      "user.email=workspace@localhost",
      ...args,
    ],
    {
      input,
      env: localGitEnvironment(
        host.directory(id),
        gitSubcommand(args) === "fetch",
      ),
    },
  );
}

export function mirrorPath(host: RuntimeHost, remote: string) {
  return resolve(
    host.config.root,
    "mirrors",
    `${hash(remote).slice(0, 32)}.git`,
  );
}

// One trusted bare copy per remote, never mounted into a container. Each new
// session fetches only what changed upstream instead of cloning the remote.
export async function withMirror<T>(
  host: RuntimeHost,
  remote: string,
  token: string | undefined,
  fn: (mirror: string) => Promise<T>,
  timeout?: number,
) {
  const mirror = mirrorPath(host, remote);
  return host.lock(`mirror:${mirror}`, async () => {
    const mirrorGit = async (args: string[]) => {
      const runner: typeof host.run = (exe, argv, options) =>
        host.run(exe, argv, { ...options, ...(timeout && { timeout }) });
      const r = await remoteGit(runner, dirname(mirror), token || "", args);
      if (r.code) throw new Error(remoteGitError(r, token));
      return r.stdout;
    };
    mkdirSync(dirname(mirror), { recursive: true, mode: 0o700 });
    // Windows refuses to rename a directory while a scanner or indexer
    // holds its new files, so a marker written after a successful clone,
    // not a rename, distinguishes a complete mirror from an interrupted one.
    const complete = resolve(mirror, "workbench-complete");
    // Removal retries the same transient Windows locks.
    const remove = () =>
      rm(mirror, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    if (!existsSync(complete)) await remove();
    else {
      await mirrorGit([
        "--git-dir",
        mirror,
        "fetch",
        "--prune",
        remote,
        "+refs/heads/*:refs/heads/*",
        "+refs/tags/*:refs/tags/*",
      ]);
      // Repair a renamed default without discarding objects pinned by reads.
      const head = await host.run("git", [
        "--git-dir",
        mirror,
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD",
      ]);
      if (head.code) {
        const remoteHead = await mirrorGit([
          "ls-remote",
          "--symref",
          remote,
          "HEAD",
        ]);
        const branch = /^ref: (refs\/heads\/[^\r\n]+)\s+HEAD$/m.exec(
          remoteHead,
        )?.[1];
        if (branch)
          await mirrorGit([
            "--git-dir",
            mirror,
            "symbolic-ref",
            "HEAD",
            branch,
          ]);
      }
    }
    if (!existsSync(complete)) {
      await mirrorGit(["clone", "--bare", remote, mirror]);
      writeFileSync(complete, "");
    }
    return fn(mirror);
  });
}

/** The session's checkout: a clone of its source, or an empty one without. */
export async function initialize(
  host: RuntimeHost,
  clonedBranches: Map<string, string>,
  id: string,
  source?: CloneSource,
) {
  const root = host.directory(id),
    repo = host.repo(id),
    gitDir = resolve(root, "git");
  mkdirSync(repo, { recursive: true, mode: 0o755 });
  mkdirSync(resolve(repo, ".git"), { recursive: true });
  const existing = existsSync(resolve(gitDir, "HEAD"));
  if (!existing) {
    if (source) {
      await source.mirror(async (mirror) => {
        // A local clone hard-links the mirror's immutable objects.
        const clone = await host.run(
          "git",
          [
            "-c",
            "core.hooksPath=/dev/null",
            "clone",
            "--bare",
            "--local",
            mirror,
            gitDir,
          ],
          {
            env: {
              PATH: process.env.PATH,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
            },
          },
        );
        if (clone.code) throw new Error(redact(clone.stderr));
      });
    } else {
      const initialized = await host.run("git", ["init", "--bare", gitDir]);
      if (initialized.code) throw new Error(redact(initialized.stderr));
    }
  }
  // HEAD exists as soon as git init/clone starts. An interrupted checkout
  // must finish its initial commit and population before it can be reused.
  const branch = `workbench/${id}`;
  const current = existing
    ? await host.gitResult(id, ["symbolic-ref", "--quiet", "HEAD"])
    : undefined;
  if (current?.stdout.trim() !== `refs/heads/${branch}`) {
    writeFileSync(
      resolve(gitDir, "config"),
      "[core]\n repositoryformatversion = 0\n bare = false\n",
    );
    if (source) {
      // A stopped remote add may have left its lock beside the config we
      // just rebuilt. Only reclaim it when resuming an unfinished checkout.
      if (existing) await rm(resolve(gitDir, "config.lock"), { force: true });
      // Let Git quote the URL, including backslashes in Windows paths.
      await host.git(id, [
        "remote",
        "add",
        "--",
        "origin",
        source.target.remote,
      ]);
      // Until the session branch exists, HEAD is the remote's default branch.
      const cloned = await host.gitResult(id, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "HEAD",
      ]);
      if (!cloned.code && cloned.stdout.trim())
        clonedBranches.set(id, cloned.stdout.trim());
      await host.git(id, ["checkout", "-f", "HEAD", "--", "."]);
    } else if (
      !existing ||
      (await host.gitResult(id, ["rev-parse", "--verify", "HEAD"])).code
    ) {
      if (!existsSync(resolve(repo, "README.md")))
        writeFileSync(resolve(repo, "README.md"), "# Session workspace\n");
      await host.stageAll(id);
      await host.git(id, [
        "commit",
        "--allow-empty",
        "-m",
        "Initial session workspace",
      ]);
    }
    await host.git(id, ["checkout", "-b", branch]);
  }
  const exclude = resolve(gitDir, "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  writeFileSync(
    exclude,
    [...dependencyDirectories.map((d) => `${d}/`), ".workbench-*", ""].join(
      "\n",
    ),
  );
  return await host.git(id, ["rev-parse", "HEAD"]);
}

/**
 * A fresh clone of the session's Git at `rev`, with the mounts that add the
 * session's installed `node_modules` to it.
 */
export async function reviewSnapshot(
  host: RuntimeHost,
  id: string,
  directory: string,
  rev: string,
) {
  const repo = resolve(directory, "review-repo"),
    gitDir = resolve(directory, "review-git");
  // A retried review may target a newer revision, so always start from a fresh clone and an empty tree.
  await rm(repo, { recursive: true, force: true });
  await rm(gitDir, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true, mode: 0o755 });
  mkdirSync(resolve(repo, ".git"), { recursive: true });
  const r = await host.run("git", [
    "-c",
    "core.hooksPath=/dev/null",
    "clone",
    "--bare",
    "--no-local",
    resolve(host.directory(id), "git"),
    gitDir,
  ]);
  ensure(r.code === 0, redact(r.stderr));
  writeFileSync(
    resolve(gitDir, "config"),
    "[core]\n repositoryformatversion = 0\n bare = false\n",
  );
  const checkout = await host.run("git", [
    "--git-dir",
    gitDir,
    "--work-tree",
    repo,
    "-c",
    "core.hooksPath=/dev/null",
    "checkout",
    "-f",
    rev,
    "--",
    ".",
  ]);
  ensure(checkout.code === 0, redact(checkout.stderr));
  return {
    repo,
    git: gitDir,
    ...(await reviewDependencies(host, id, { repo, git: gitDir })),
  };
}

export async function checkpoint(
  host: RuntimeHost,
  id: string,
  label: string,
  message?: string,
) {
  return host.lock(id, () => host.checkpointLocked(id, label, message));
}

/** `checkpoint` for callers already holding the session lock. */
export async function checkpointLocked(
  host: RuntimeHost,
  id: string,
  label: string,
  message?: string,
) {
  const isMerging = await host.mergeHead(id);
  if ((await host.mergeConflicts(id)).length)
    return {
      revision: await host.git(id, ["rev-parse", "HEAD"]),
      label: "Merge conflicts awaiting resolution",
      baseRevision: host.state(id)?.baseRevision,
    };
  await host.stageAll(id);
  const paths = (await host.git(id, ["diff", "--cached", "--name-only", "-z"]))
    .split("\0")
    .filter(Boolean);
  // A new commit is labelled by what changed; otherwise the caller's label
  // describes the moment, such as the start of the session.
  if (paths.length || isMerging) {
    label = (
      message ||
      (paths.length === 1
        ? `Update ${paths[0]}`
        : `Update ${paths.length} files`)
    )
      .replace(/[\r\n]/g, " ")
      .slice(0, 120);
    if (isMerging) await adoptMergedMain(host, id, isMerging);
    await host.git(id, ["commit", "-m", label]);
  }
  const rev = await host.git(id, ["rev-parse", "HEAD"]);
  const state = host.state(id)!;
  host.save(id, { ...state, revision: rev });
  return { revision: rev, label, baseRevision: state.baseRevision };
}

/**
 * A merge awaiting resolution: MERGE_HEAD, or unmerged index entries
 * without it (a rewritten-main replay's conflicts). Staging everything
 * then would record conflict markers as resolved.
 */
export async function merging(host: RuntimeHost, id: string) {
  return (
    !!(await host.mergeHead(id)) || (await host.mergeConflicts(id)).length > 0
  );
}

export async function revision(host: RuntimeHost, id: string) {
  if (await host.merging(id)) return undefined;
  await host.stageAll(id);
  const tree = await host.git(id, ["write-tree"]);
  const head = await host.git(id, ["rev-parse", "HEAD^{tree}"]);
  return tree === head ? await host.git(id, ["rev-parse", "HEAD"]) : undefined;
}

/**
 * `git add --all` for host-side snapshots, without looking inside nested
 * repositories: Git checks a dirty gitlink by running status in it, which
 * would run its session-controlled config (clean filters) on the host.
 * Recorded gitlinks are left out of the add and updated to their nested
 * HEAD, read from its files without running Git in it.
 */
export async function stageAll(host: RuntimeHost, id: string) {
  const links = [
    ...new Set(
      (await host.git(id, ["ls-files", "--stage", "-z"]))
        .split("\0")
        .filter((e) => e.startsWith("160000 "))
        .map((e) => e.slice(e.indexOf("\t") + 1)),
    ),
  ];
  await host.git(id, [
    "add",
    "--all",
    "--",
    ".",
    ...links.map((p) => `:(exclude,literal)${p}`),
  ]);
  for (const path of links) {
    const where = resolve(host.repo(id), path);
    const nested = resolve(where, ".git");
    if (!existsSync(where)) {
      await host.git(id, ["update-index", "--force-remove", "--", path]);
      continue;
    }
    if (!existsSync(nested)) {
      // No longer a nested repository: its files are staged as usual.
      await host.git(id, ["--literal-pathspecs", "add", "--all", "--", path]);
      continue;
    }
    // Read from files only: any Git command in the nested repository
    // could run its session-controlled config, such as a partial clone's
    // lazy fetch through remote.origin.uploadpack.
    const rev = nestedHead(nested);
    if (rev)
      await host.git(id, [
        "update-index",
        "--cacheinfo",
        `160000,${rev},${path}`,
      ]);
  }
}

export async function mergeHead(
  host: RuntimeHost,
  id: string,
): Promise<string | undefined> {
  const path = resolve(host.directory(id), "git", "MERGE_HEAD");
  return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
}

export async function mergeConflicts(host: RuntimeHost, id: string) {
  return (
    await host.git(id, [
      "diff",
      ...safeDiff,
      "--name-only",
      "--diff-filter=U",
      "-z",
    ])
  )
    .split("\0")
    .filter(Boolean);
}

/** Whether merging `revision` into HEAD would conflict, without touching the checkout. */
export async function probeMerge(host: RuntimeHost, id: string, rev: string) {
  const r = await host.gitResult(id, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "HEAD",
    rev,
  ]);
  if (r.code > 1) throw new Error(redact(r.stderr || r.stdout));
  // Output: the tree, then one conflicted path per line until a blank line.
  const [, ...rest] = r.stdout.split("\n");
  const end = rest.indexOf("");
  const conflicts = [
    ...new Set((end < 0 ? rest : rest.slice(0, end)).filter(Boolean)),
  ];
  return { clean: r.code === 0, conflicts };
}

export async function ancestor(
  host: RuntimeHost,
  id: string,
  anc: string,
  descendant: string,
) {
  return (
    (await host.gitResult(id, ["merge-base", "--is-ancestor", anc, descendant]))
      .code === 0
  );
}

export async function count(
  host: RuntimeHost,
  id: string,
  from: string,
  to: string,
) {
  if (!(await host.ancestor(id, from, to))) return 0;
  return Number(await host.git(id, ["rev-list", "--count", `${from}..${to}`]));
}

export async function resolveMergeConflicts(
  host: RuntimeHost,
  id: string,
  paths: string[],
) {
  return host.lock(id, async () => {
    const conflicts = await host.mergeConflicts(id);
    // A rebase onto a rewritten main leaves conflicts without MERGE_HEAD.
    ensure(
      (await host.mergeHead(id)) || conflicts.length,
      "No merge is awaiting resolution",
      409,
    );
    ensure(
      paths.length && paths.every((p) => conflicts.includes(p)),
      "Select unresolved conflict paths",
      409,
    );
    for (const path of paths) {
      const target = host.safePath(id, path);
      if (existsSync(target)) {
        const info = lstatSync(target);
        ensure(
          info.isFile() && info.nlink === 1,
          "Conflict resolution must be a regular file",
        );
        ensure(
          !/^(?:<{7,}|>{7,}|\|{7,})(?:\s|$)/m.test(
            readFileSync(target, "utf8"),
          ),
          `Conflict markers remain in ${path}`,
          409,
        );
      }
    }
    await host.git(id, ["--literal-pathspecs", "add", "--all", "--", ...paths]);
    return { conflicts: await host.mergeConflicts(id) };
  });
}

/**
 * Moves the base to the main a merge about to commit brings in, so the
 * session's diff never counts main's own commits as its work. Saved before
 * the commit: an interruption between the two leaves the merge pending, and
 * the next checkpoint commits it on the same base. Left alone are a merge of
 * anything not on main, whose changes the diff must keep showing, a main
 * rewritten since the base, which following reapplies the session onto, and
 * an update following started, which lands through its own record. Each
 * check throws when Git fails, which also leaves the merge pending: once it
 * commits, nothing would tell a later checkpoint that the base should move.
 */
async function adoptMergedMain(host: RuntimeHost, id: string, merged: string) {
  if (savedUpdate(host, id)?.mainRevision === merged) return;
  const state = host.state(id)!;
  const onMain = await host.git(id, [
    "for-each-ref",
    `--contains=${merged}`,
    "--format=%(refname)",
    mainRef,
  ]);
  if (!onMain) return;
  const rewritten = await host.git(id, [
    "rev-list",
    "--max-count=1",
    state.baseRevision,
    `^${merged}`,
  ]);
  if (!rewritten) host.save(id, { ...state, baseRevision: merged });
}

/**
 * The session's own work: its files against its base. When there is none,
 * the change its latest merge to main delivered (`delivered`), which the
 * merge made part of the base, while the checkout still holds that merge:
 * restoring an earlier checkpoint leaves it behind.
 */
export async function diff(
  host: RuntimeHost,
  id: string,
  delivered?: { from: string; to: string },
): Promise<{ content: string; revision?: string; merged?: string }> {
  const s = host.state(id)!;
  const committed = await host.git(id, [
    "diff",
    // Keep nested session-controlled config out of host-side dirty checks.
    ...safeDiff,
    s.baseRevision,
    "--",
    ".",
  ]);
  const untracked = await host.git(id, [
    "ls-files",
    "--others",
    "--exclude-standard",
  ]);
  // Empty when nothing changed, so callers can say so.
  const content = [
    committed.trimEnd(),
    ...untracked
      .split("\n")
      .filter(Boolean)
      .map((p) => `New file: ${p}`),
  ]
    .filter(Boolean)
    .join("\n");
  const live = { content, revision: s.revision };
  if (content || !delivered) return live;
  const { from, to } = delivered;
  if (!(await host.ancestor(id, to, "HEAD"))) return live;
  const merged = await host.gitResult(id, [
    "diff",
    ...safeDiff,
    from,
    to,
    "--",
  ]);
  return merged.code || !merged.stdout.trim()
    ? live
    : { ...live, content: merged.stdout.trimEnd(), merged: to };
}

/**
 * What `revision` changes against `base`, byte for byte with three lines of
 * context, without where each hunk stands. Two of them are equal when the
 * same lines change in the same surroundings, whatever else the files hold.
 * Git writes it to a file, because a command's captured output is bounded and
 * decoded as text. Empty when nothing changed.
 */
export async function change(
  host: RuntimeHost,
  id: string,
  base: string,
  revision: string,
) {
  const dir = mkdtempSync(resolve(host.directory(id), "change-"));
  try {
    const file = resolve(dir, "diff");
    await host.git(id, [
      "diff-tree",
      "-r",
      "-p",
      "-U3",
      "--inter-hunk-context=0",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-color",
      ...safeDiff,
      `--output=${file}`,
      base,
      revision,
    ]);
    // Changed lines and context start with a space, + or -, so only headers
    // match. Git's lines end at \n alone; with /m, ^ would also match after a
    // carriage return inside one.
    return readFileSync(file, "latin1")
      .replace(/(^|\n)index [^\n]*/g, "$1index")
      .replace(/(^|\n)@@ [^\n]*/g, "$1@@");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Restores a checkpoint and the base it was taken on, so undoing an update
 * to main does not show main's changes reversed. An older checkpoint without
 * a recorded base keeps the current one when it is part of the restored
 * code, and otherwise takes their common ancestor.
 */
export async function restore(
  host: RuntimeHost,
  id: string,
  rev: string,
  baseRevision?: string,
) {
  ensure(/^[a-f0-9]{40,64}$/.test(rev), "Invalid checkpoint revision");
  ensure(
    !baseRevision || /^[a-f0-9]{40,64}$/.test(baseRevision),
    "Invalid base revision",
  );
  return host.lock(id, async () => {
    if (await host.mergeHead(id))
      await host.gitResult(id, ["merge", "--abort"]);
    await host.git(id, ["reset", "--hard", rev]);
    await host.git(id, ["clean", "-fd"]);
    const state = host.state(id)!;
    let base = state.baseRevision;
    if (baseRevision) base = baseRevision;
    else if (base && !(await host.ancestor(id, base, rev))) {
      const common = await host.gitResult(id, ["merge-base", rev, base]);
      if (!common.code && common.stdout.trim()) base = common.stdout.trim();
    }
    return host.save(id, { ...state, revision: rev, baseRevision: base });
  });
}

/**
 * The checkout's current content, tracked and unignored files alike, or
 * nothing during a merge.
 */
export async function workTree(host: RuntimeHost, id: string) {
  if (await host.merging(id)) return;
  await host.stageAll(id);
  return host.git(id, ["write-tree"]);
}
