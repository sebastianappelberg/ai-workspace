// A project's sources, as the worker reaches them. Everything that moves code
// between a session and where its project's code lives (cloning, following
// main, merging to main, pushing a draft PR's branch and repository reads)
// goes through a SourceTransport bound to one source. The Git transport
// clones and pushes the remote directly; a file source's bridge is the other
// implementation, and nothing above the transport knows which it has.
//
// The worker never holds one credential for every source: a transport asks
// the application for access to its own source, for reading or writing.
import { ensure } from "../contract/errors.ts";
import { remoteGit, remoteGitError } from "./git-credentials.ts";
import type { command } from "./execution.ts";
import type { Project } from "../shared/types.ts";

/** The narrow runtime surface a Git source transport needs. */
export interface SourceRuntime {
  run: typeof command;
  withMirror<T>(
    remote: string,
    token: string | undefined,
    fn: (mirror: string) => Promise<T>,
    timeout?: number,
  ): Promise<T>;
}

/** The source a transport is bound to: whose it is, and where. */
export interface SourceTarget {
  projectId: string;
  sourceId: string;
  /** The Git remote sessions record as `origin`. */
  remote: string;
  /** Its default branch as last learned, until the source says otherwise. */
  defaultBranch?: string;
}
export type SourceAccess = "read" | "write";
/** Access to one source, as the application answers it. */
export interface SourceGrant {
  token?: string;
  /** When the token stops working; absent for one that doesn't expire. */
  expiresAt?: string;
}
export type AccessProvider = (
  target: SourceTarget,
  access: SourceAccess,
) => Promise<SourceGrant>;
/** A fixed answer for every source: no token, or one given to the worker. */
export const fixedAccess =
  (token?: string): AccessProvider =>
  async () =>
    token === undefined ? {} : { token };

export interface SourceTransport {
  readonly target: SourceTarget;
  /**
   * A token for the source's own service, for what isn't transport (a PR,
   * CI reads) until those become its integration's operations.
   */
  access(access: SourceAccess): Promise<string | undefined>;
  /**
   * The default branch and its commit, in one round trip. `cached` reuses a
   * recent answer, including a recent failure, so sessions waking together
   * after one push, or while the source is unreachable, pay once.
   */
  head(
    home: string,
    options?: { known?: string; cached?: boolean; timeout?: number },
  ): Promise<{ branch: string; revision?: string; cached?: boolean }>;
  /** The trusted bare copy, brought up to date; never mounted into a container. */
  mirror<T>(fn: (dir: string) => Promise<T>, timeout?: number): Promise<T>;
  /** Fetches the default branch into a trusted Git directory as `ref`. */
  fetch(
    home: string,
    gitDir: string,
    branch: string,
    ref: string,
  ): Promise<void>;
  /** Pushes `revision` to `branch`; a refused push is reported, not thrown. */
  push(
    home: string,
    gitDir: string,
    revision: string,
    branch: string,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Records a commit actually fetched for `branch`, so a cached head never reports an older one. */
  observe(branch: string, revision: string): void;
  /** Forgets the cached head (after a push moved main). */
  forget(): void;
}

/** The project's source a session works on, if it still has it. */
export function projectSource(
  project: Pick<Project, "id" | "sources">,
  sourceId: string | undefined,
): SourceTarget | undefined {
  const r = sourceId
    ? project.sources?.find((x) => x.id === sourceId)
    : undefined;
  return (
    r && {
      projectId: project.id,
      sourceId: r.id,
      remote: r.remote,
      ...(r.defaultBranch && { defaultBranch: r.defaultBranch }),
    }
  );
}

/** Used when the remote does not advertise its default branch. */
const fallbackBranch = "main";
/** The branch `git ls-remote --symref <remote> HEAD` reports as the default. */
export function symrefBranch(output: string) {
  return /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(output)?.[1];
}
/** The commit `git ls-remote --symref <remote> HEAD` reports for HEAD. */
export function symrefRevision(output: string) {
  return /^([0-9a-f]{40,64})\tHEAD$/m.exec(output)?.[1];
}
/** Recent answers per remote, so a burst of safe points asks the remote once. */
const remoteHeads = new Map<
  string,
  { at: number; branch: string; revision?: string; error?: string }
>();
export const remoteHeadCache = { okMs: 30_000, failedMs: 5 * 60_000 };
/** Forgets cached remote answers (tests, and after a push moved main). */
export const forgetRemoteHeads = (remote?: string) =>
  remote ? remoteHeads.delete(remote) : remoteHeads.clear();
/** Tokens are asked again this long before they expire. */
const accessMarginMs = 60_000;

/** A Git remote, cloned and pushed directly with the source's own token. */
export function gitTransport(
  runtime: SourceRuntime,
  target: SourceTarget,
  provider: AccessProvider,
): SourceTransport {
  const { remote } = target;
  const granted = new Map<SourceAccess, SourceGrant>();
  const access = async (kind: SourceAccess) => {
    const hit = granted.get(kind);
    if (
      hit &&
      (!hit.expiresAt ||
        Date.parse(hit.expiresAt) - accessMarginMs > Date.now())
    )
      return hit.token;
    const grant = await provider(target, kind);
    granted.set(kind, grant);
    return grant.token;
  };
  // Remote Git sees an empty token when there is none, as public reads do.
  const token = async (kind: SourceAccess) => (await access(kind)) ?? "";
  return {
    target,
    access,
    async head(
      home,
      { known = target.defaultBranch, cached = false, timeout } = {},
    ) {
      const hit = remoteHeads.get(remote);
      if (
        cached &&
        hit &&
        Date.now() - hit.at <
          (hit.error ? remoteHeadCache.failedMs : remoteHeadCache.okMs)
      ) {
        ensure(!hit.error, hit.error!);
        return { branch: hit.branch, revision: hit.revision, cached: true };
      }
      const secret = await token("read");
      const run: typeof runtime.run = (exe, args, options) =>
        runtime.run(exe, args, { ...options, ...(timeout && { timeout }) });
      const result = await remoteGit(run, home, secret, [
        "ls-remote",
        "--symref",
        remote,
        "HEAD",
      ]);
      if (result.code !== 0) {
        const error = remoteGitError(result, secret);
        remoteHeads.set(remote, { at: Date.now(), branch: "", error });
        throw new Error(error);
      }
      const branch = symrefBranch(result.stdout) ?? known ?? fallbackBranch;
      // The name becomes part of a refspec; refuse anything Git would not accept.
      const valid =
        !branch.startsWith("-") &&
        (await runtime.run("git", ["check-ref-format", `refs/heads/${branch}`]))
          .code === 0;
      ensure(valid, `GitHub reported an invalid default branch name`);
      const revision = symrefRevision(result.stdout);
      remoteHeads.set(remote, { at: Date.now(), branch, revision });
      return { branch, revision };
    },
    async mirror(fn, timeout) {
      return runtime.withMirror(remote, await token("read"), fn, timeout);
    },
    async fetch(home, gitDir, branch, ref) {
      const secret = await token("read");
      const result = await remoteGit(runtime.run, home, secret, [
        "--git-dir",
        gitDir,
        "fetch",
        "--no-tags",
        remote,
        `+refs/heads/${branch}:${ref}`,
      ]);
      ensure(result.code === 0, remoteGitError(result, secret));
    },
    async push(home, gitDir, revision, branch) {
      const secret = await token("write");
      const result = await remoteGit(runtime.run, home, secret, [
        "--git-dir",
        gitDir,
        "push",
        remote,
        `${revision}:refs/heads/${branch}`,
      ]);
      return result.code === 0
        ? { ok: true }
        : { ok: false, error: remoteGitError(result, secret) };
    },
    observe(branch, revision) {
      const hit = remoteHeads.get(remote);
      if (
        hit &&
        !hit.error &&
        hit.branch === branch &&
        hit.revision !== revision
      )
        remoteHeads.set(remote, { at: Date.now(), branch, revision });
    },
    forget() {
      forgetRemoteHeads(remote);
    },
  };
}

/** The transport for a session's source, or none for a session without one. */
export function sessionSource(
  runtime: SourceRuntime,
  project: Pick<Project, "id" | "sources">,
  sourceId: string | undefined,
  provider: AccessProvider,
): SourceTransport | undefined {
  const target = projectSource(project, sourceId);
  return target && gitTransport(runtime, target, provider);
}
