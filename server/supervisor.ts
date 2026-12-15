// Child-process and self-update helpers for the local launcher. The launcher
// owns the host checkout; nothing here runs inside a container.
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, relative, resolve, sep } from "node:path";
import type { ChildProcess } from "node:child_process";
import { running } from "./child-process.ts";

// Source files reachable through relative imports from an entry point. The
// development launcher restarts a service only when one of these changes.
export function sourceGraph(entry: string, seen = new Set<string>()) {
  const file = resolve(entry);
  if (seen.has(file) || !existsSync(file)) return seen;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(
    /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+\.tsx?)["']/g,
  ))
    sourceGraph(resolve(dirname(file), match[1]), seen);
  return seen;
}
/** Repository-relative POSIX paths of an entry point's source graph. */
export const graphPaths = (root: string, entry: string) =>
  [...sourceGraph(resolve(root, entry))].map((file) =>
    relative(root, file).split(sep).join("/"),
  );

export { running, stopChild, drainChild } from "./child-process.ts";

/** Retry unexpected service exits without overlapping children or spinning on bad code. */
export function superviseService(
  spawn: () => ChildProcess,
  {
    canRestart,
    expectedExit,
    onCrash,
    delayMs = 1000,
    maxDelayMs = 30_000,
    stableMs = 60_000,
  }: {
    canRestart: () => boolean;
    expectedExit: (child: ChildProcess) => boolean;
    onCrash: (reason: string, retryMs: number) => void;
    delayMs?: number;
    maxDelayMs?: number;
    stableMs?: number;
  },
) {
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let nextDelay = delayMs;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const start = () => {
    cancel();
    if (running(child) && child.pid) return child;
    const current = (child = spawn());
    const startedAt = Date.now();
    let handled = false;
    const failed = (reason: string) => {
      if (handled) return;
      handled = true;
      if (expectedExit(current)) return;
      if (Date.now() - startedAt >= stableMs) nextDelay = delayMs;
      const retryMs = nextDelay;
      nextDelay = Math.min(maxDelayMs, nextDelay * 2);
      onCrash(reason, retryMs);
      const retry = () => {
        timer = undefined;
        if (child !== current || expectedExit(current)) return;
        if (canRestart()) start();
        else {
          // An update or application restart can temporarily hold the retry.
          // Keep it pending so a crash during that window is not forgotten.
          timer = setTimeout(retry, retryMs);
          timer.unref();
        }
      };
      timer = setTimeout(retry, retryMs);
      timer.unref();
    };
    current.once("exit", (code, signal) => failed(signal ?? String(code)));
    current.once("error", (error) => {
      // A failed spawn has no exit event. Wait for close before replacing it.
      // Errors on an already running child must never create a second writer.
      if (!current.pid) current.once("close", () => failed(error.message));
    });
    return current;
  };
  return { start, cancel };
}

/** Compares Git remotes regardless of protocol, credentials, case and `.git`. */
export function normalizeRemote(remote: string) {
  const value = remote.trim();
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(value);
  let host: string, path: string;
  if (scp) [host, path] = [scp[1], scp[2]];
  else
    try {
      const url = new URL(value);
      [host, path] = [url.hostname, url.pathname];
    } catch {
      return value.toLowerCase();
    }
  return `${host}/${path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "")}`.toLowerCase();
}

/** Runs Git in the host checkout, without throwing when it fails. */
export type Git = (
  args: string[],
) => Promise<{ code: number; stdout: string; stderr: string }>;
async function gitOutput(git: Git, args: string[]) {
  const r = await git(args);
  if (r.code)
    throw new Error((r.stderr || r.stdout).trim() || `git ${args[0]} failed`);
  return r.stdout.trim();
}

// The origin's release tags live in refs of their own, so the owner's tags in
// this checkout are never touched, and tags deleted at the origin go too.
const releaseRefs = "refs/workbench/releases";
const releaseTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** The tags that name releases, vMAJOR.MINOR.PATCH without a suffix, newest first. */
export function releaseTags(tags: string[]) {
  const parts = (tag: string) => releaseTag.exec(tag)!.slice(1).map(Number);
  return tags
    .filter((tag) => releaseTag.test(tag))
    .sort((a, b) => {
      const [x, y] = [parts(a), parts(b)];
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
}
const releaseRefNames = async (git: Git, ...filter: string[]) =>
  releaseTags(
    (
      await gitOutput(git, [
        "for-each-ref",
        "--format=%(refname:lstrip=3)",
        ...filter,
        releaseRefs,
      ])
    ).split("\n"),
  );
/** What the checkout runs: its revision, and the release that tags it. */
export async function runningCheckout(git: Git) {
  return {
    revision: await gitOutput(git, ["rev-parse", "HEAD"]),
    version: (await releaseRefNames(git, "--points-at=HEAD"))[0] as
      string | undefined,
  };
}

const remoteMain = "refs/remotes/origin/main";
/** Fetches the origin and compares the checkout with its main or newest release. */
export async function inspectCheckout(
  git: Git,
  releases: boolean,
  launcherFiles: string[],
): Promise<HostCheckout> {
  const out = (...args: string[]) => gitOutput(git, args);
  const ancestor = async (a: string, b: string) =>
    (await git(["merge-base", "--is-ancestor", a, b])).code === 0;
  await out(
    "fetch",
    "--quiet",
    "--no-tags",
    ...(releases ? ["--prune"] : []),
    "origin",
    `+refs/heads/main:${remoteMain}`,
    ...(releases ? [`+refs/tags/v*:${releaseRefs}/v*`] : []),
  );
  const head = await out("rev-parse", "HEAD");
  let remote = await out("rev-parse", remoteMain);
  let release: string | undefined;
  if (releases) {
    for (const tag of await releaseRefNames(git)) {
      const commit = await git([
        "rev-parse",
        "--quiet",
        "--verify",
        `${releaseRefs}/${tag}^{commit}`,
      ]);
      const revision = commit.stdout.trim();
      if (commit.code || !(await ancestor(revision, remoteMain))) continue;
      [release, remote] = [tag, revision];
      break;
    }
    if (!release) remote = head;
  }
  return {
    releases,
    ...(release && { release }),
    branch: await out("branch", "--show-current"),
    dirty: !!(await out("status", "--porcelain", "--untracked-files=no")),
    head,
    remote,
    behind: await ancestor(head, remote),
    ahead: await ancestor(remote, head),
    changed:
      head === remote
        ? []
        : (await out("diff", "--name-only", head, remote))
            .split("\n")
            .filter(Boolean),
    launcherFiles,
  };
}

export interface HostCheckout {
  /** It follows release tags rather than main. */
  releases: boolean;
  /** The newest release's tag, when there is one. */
  release?: string;
  branch: string;
  /** Tracked files differ from HEAD. */
  dirty: boolean;
  head: string;
  /** The commit to run: the remote main's, or the newest release's. */
  remote: string;
  /** HEAD is an ancestor of it. */
  behind: boolean;
  /** It is an ancestor of HEAD. */
  ahead: boolean;
  /** Paths changed between HEAD and it. */
  changed: string[];
  /** Paths the running launcher itself loads. */
  launcherFiles: string[];
}
export type HostUpdatePlan =
  | { action: "current" }
  /** The checkout needs attention before it can update. */
  | { action: "skip"; reason: string }
  /** Nothing it can move to exists yet. */
  | { action: "wait"; reason: string }
  | {
      action: "update";
      install: boolean;
      restart: boolean;
      relaunch: boolean;
    };
const runtimePath =
  /^(?:server|shared|web|scripts)\/|^(?:package(?:-lock)?\.json|index\.html|vite\.config\.ts|tsconfig\.json)$/;
export function hostUpdatePlan(c: HostCheckout): HostUpdatePlan {
  const running = c.head.slice(0, 7);
  if (c.releases && !c.release)
    return {
      action: "wait",
      reason: `No release to install: the repository has no vMAJOR.MINOR.PATCH tag on its main, so the workbench stays on ${running}. To follow main instead, change Follow in Settings → System. In a fork this is normal: GitHub copies and syncs branches, not tags. To copy them, in a clone of the fork that has the original repository as the remote 'upstream': git fetch upstream --tags && git push origin --tags`,
    };
  if (c.head === c.remote) return { action: "current" };
  // Data migrated by newer code refuses older code, so nothing goes back.
  if (c.ahead)
    return c.releases
      ? {
          action: "wait",
          reason: `The running revision ${running} is newer than the latest release, ${c.release}, and updates never go back. The workbench waits for a release that contains it. In a fork with its own commits, that is a release you tag there; or follow main in Settings → System.`,
        }
      : { action: "current" };
  // A checkout of a tag has no branch, and moves to the next tag as it is.
  if (c.branch !== "main" && !(c.releases && !c.branch))
    return {
      action: "skip",
      reason: c.branch
        ? `the host checkout is on ${c.branch}, not main`
        : "the host checkout is on a detached HEAD, not main; run git switch main there",
    };
  if (c.dirty)
    return { action: "skip", reason: "the host checkout has local changes" };
  if (!c.behind && c.releases)
    return {
      action: "wait",
      reason: `The latest release, ${c.release}, does not contain the running revision ${running}, and updates never go back. The workbench waits for a release that does. In a fork with its own commits, the original repository's releases never will: tag your own there, or follow main in Settings → System.`,
    };
  if (!c.behind)
    return {
      action: "skip",
      reason: "the host checkout has commits that are not on origin/main",
    };
  return {
    action: "update",
    install: c.changed.some((p) => /^package(?:-lock)?\.json$/.test(p)),
    restart: c.changed.some((p) => runtimePath.test(p)),
    relaunch: c.changed.some((p) => c.launcherFiles.includes(p)),
  };
}

export interface HostNotice {
  status:
    | "running"
    | "current"
    | "updated"
    | "skipped"
    | "failed"
    | "available"
    | "waiting";
  revision: string;
  message: string;
  at: string;
  /** The step that failed; "host" is a host tool no session can fix. */
  step?: "fetch" | "host" | "install" | "build" | "test" | "start" | "health";
  /** The installation's origin, which identifies the project that fixes it. */
  remote?: string;
  /** The tail of the failing step's output. */
  log?: string;
}
/** The last whole lines of a command's output, at most `max` characters. */
export function outputTail(kept: string, chunk: string, max = 20_000) {
  const text = kept + chunk;
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const line = tail.indexOf("\n");
  return line >= 0 ? tail.slice(line + 1) : tail;
}
/** The forward migration version of a stopped installation's data. */
export function dataVersionAt(path: string) {
  if (!existsSync(path)) return 0;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get()!.user_version);
  } finally {
    db.close();
  }
}
/**
 * Returns data migrated by code that never became ready to its pre-migration
 * copy, so the restored code can open it again.
 */
export function restoreDataBackup(path: string, version: number) {
  const backup = `${path}.pre-v${version}`;
  if (dataVersionAt(path) <= version || !existsSync(backup)) return false;
  for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true });
  copyFileSync(backup, path);
  return true;
}
