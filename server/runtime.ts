// Trusted Docker boundary. No application, worker or GitHub credential is mounted into a development container.
import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  statfsSync,
  statSync,
  utimesSync,
  constants,
} from "node:fs";
import { cp, rm } from "node:fs/promises";
import { resolve, dirname, relative, sep, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { engineDnsLauncher, engineDnsServer } from "./engine-dns.ts";
import { sessionFile, sessionCode } from "./files.ts";
import { inferDefinition } from "./infer.ts";
import {
  hostResources,
  sessionResources,
  type ResourceReport,
} from "./resources.ts";
import {
  command,
  containerPidsArg,
  pipeCommands,
  type WorkerConfig,
} from "./execution.ts";
import type {
  Session,
  Environment,
  EnvironmentDefinition,
  Project,
  PreviewState,
  StartupTiming,
  CheckpointUpdate,
} from "../shared/types.ts";
import { DomainError, ensure, redact } from "./domain.ts";
import { gitPlan, type GitFacts, type GitPlan } from "./follow-machine.ts";
import type { SourceTransport } from "./sources.ts";
import {
  localGitEnvironment,
  remoteGit,
  remoteGitError,
} from "./git-credentials.ts";
import { previewOwnerToken } from "./auth.ts";
import { revisionLabel as agentRevisionLabel } from "./harnesses.ts";
import {
  builtinCaches,
  dataVolumes,
  definitionSchema,
  engineOf,
  toolchainBin,
} from "./validation.ts";
import { idSchema } from "../shared/types.ts";
import { canonicalJson } from "../contract/approvals.ts";
export const hash = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
export interface RuntimeState {
  definition: EnvironmentDefinition;
  baseRevision: string;
  revision: string;
  branch: string;
  services: { port: number; target: string; url?: string }[];
  previewRevision?: string;
  preview?: PreviewState;
  startup?: StartupTiming;
  previewTree?: string;
  generation: number;
  status: Environment["status"];
  /** Stable host port per preview port, kept when the container is replaced. */
  publicPorts?: Record<string, number>;
  /** Definition and HEAD whose preview last ran without opening in time. */
  previewTimeout?: string;
  /** Engine storage taken over from a ready copy; absent means the session's own name. */
  engineVolume?: string;
  /** The repository's default branch the checkout was cloned from. */
  defaultBranch?: string;
  /**
   * An archived session's containers, network, built image and data were
   * removed; preparation recreates them. (`released` marked the earlier
   * release that kept data, so those sessions are released once more.)
   */
  releasedArchive?: boolean;
}
/** One run of a definition's test command. */
export interface ValidationRun {
  /**
   * superseded: the session's definition was no longer the one the caller
   * asked to validate, so nothing ran.
   */
  status: "passed" | "failed" | "timed_out" | "skipped" | "superseded";
  code: number;
  output: string;
  durationMs: number;
  /** A passing run for the same definition, code and setup was reused. */
  cached?: boolean;
}
export const runtimeUser = `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`;
/**
 * /tmp for the containers that run project code (runtime and agent). Toolchains
 * build there and then run what they built (Go test binaries, native modules,
 * build scripts), so it is executable. Docker adds noexec to a tmpfs unless
 * exec is explicit. The same user already writes and runs programs in /repo,
 * its home and the toolchain caches, so noexec here protected nothing.
 * tmpfs pages count against the container's memory limit.
 */
export const projectTmpfs = "/tmp:rw,exec,nosuid,nodev,size=512m";
/** Default bound on one run of a definition's test command. */
const validationTimeout = 20 * 60_000;
// Compiled stacks may build for minutes on a cold cache before listening.
const previewStartTimeout = 300_000;
/** A preview that kept running without opening its port in time. */
class PreviewTimeout extends Error {}
const loopbackOnly = 3;
// Exits 1 when the start command's process group is gone, and `loopbackOnly`
// when the port listens only on loopback, which Docker cannot publish.
const previewProbe = `import os,sys
p='/session-logs/preview.pid'
if os.path.isfile(p):
 pid=open(p).read().strip()
 if pid: os.killpg(int(pid),0)
port=int(sys.argv[1]); hosts=set()
for f in ('/proc/net/tcp','/proc/net/tcp6'):
 try: rows=open(f).read().splitlines()[1:]
 except OSError: continue
 for row in rows:
  x=row.split(); a,h=x[1].rsplit(':',1)
  if x[3]=='0A' and int(h,16)==port: hosts.add(a)
loop=lambda a:(len(a)==8 and a.endswith('7F')) or a=='0'*24+'01000000' or (a.startswith('0'*16+'FFFF0000') and a.endswith('7F'))
if hosts and all(map(loop,hosts)): sys.exit(${loopbackOnly})`;
type PreparePhase = (title: string, detail?: string) => void;
export const defaultEngineImage = "docker:28.5.2-dind";
const engineImageLabel = "workbench.engine-image";
const engineHost = "tcp://127.0.0.1:2375";
/** Directories setup installs; Git ignores them in every session checkout. */
const dependencyDirectories = ["node_modules", ".venv", ".cache"];
/** A shared engine template, recorded once its engine stopped cleanly. */
export interface EngineTemplate {
  key: string;
  volume: string;
  engineImage: string;
  images: string[];
  bytes: number;
  createdAt: string;
  lastUsedAt: string;
  /** A ready copy the next new engine takes over instead of copying. */
  spare?: string;
}
// Templates no environment asked for are kept briefly for restored sessions.
const templateGrace = 24 * 60 * 60_000;
// A failed background template build is not retried on every pass.
const templateRetry = 30 * 60_000;
/** A project's saved default data, one immutable volume set per save. */
export const projectVolume = (
  projectId: string,
  snapshot: string,
  name: string,
) => `workbench-project-${idSchema.parse(projectId)}-${snapshot}-data-${name}`;
/** What following the default branch did at one safe point. */
export interface FollowResult {
  plan: GitPlan;
  status: "current" | "conflicted" | "deferred" | "rewritten";
  /** The base before, and the main commit followed. */
  from: string;
  to: string;
  /** Main commits new to the session. */
  commits: number;
  moved?: boolean;
  /** A rebase onto a rewritten main left these conflicts. */
  rebasing?: boolean;
  conflicts: string[];
  /**
   * The update left conflicted in the checkout, also one an earlier turn
   * started: the active turn saves it so resolve_conflicts can finish it.
   */
  pending?: FollowUpdate;
  checkpoints: {
    revision: string;
    label: string;
    baseRevision?: string;
    update?: CheckpointUpdate;
  }[];
}
/** An update to main that moves the checkout, as a turn saves it (TurnState.update). */
export interface FollowUpdate {
  kind: "merge" | "rebase";
  mainRevision: string;
  /** HEAD before the update; for a rebase, also kept under refs/workbench/followed/*. */
  before: string;
  /** The session's base before the update. */
  oldBase: string;
}
/** "Updated to main a1b2c3d (+7 commits)". */
export const followLabel = (branch: string, main: string, commits: number) =>
  `Updated to ${branch} ${main.slice(0, 7)} (+${commits} commit${commits === 1 ? "" : "s"})`;
/** "Rebased onto rewritten main a1b2c3d". */
export const rebaseLabel = (branch: string, main: string) =>
  `Rebased onto rewritten ${branch} ${main.slice(0, 7)}`;
/** Manifests and lockfiles whose change means installed dependencies are stale. */
const dependencyFiles =
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|mix\.lock|pom\.xml|build\.gradle(\.kts)?)$/;
/** Whether changed paths make the session's setup stale. */
export function dependencyChange(
  definition: EnvironmentDefinition,
  changed: string[],
) {
  if (!definition.setup) return false;
  const inputs = definition.setupCache?.inputs ?? [];
  return changed.some((p) => inputs.includes(p) || dependencyFiles.test(p));
}
/**
 * Flags for every host-side diff that reads the session's work tree: no
 * external diff or textconv drivers, and no look inside nested repositories,
 * whose session-controlled config (clean filters) would run on the host.
 */
export const safeDiff = [
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=dirty",
];
/** Completed setup snapshots kept per project; each is a whole dependency tree. */
export const setupCacheSnapshots = 2;
const setupCacheSnapshot = /^[a-f0-9]{64}$/;
/** A snapshot being copied: `<key>-<uuid>`. */
const setupCacheCopy = /^[a-f0-9]{64}-[0-9a-f-]{36}$/;
/**
 * Removes a project's least recently used completed snapshots beyond
 * `setupCacheSnapshots`, never `current`. Callers hold the project's lock.
 */
async function pruneSetupSnapshots(directory: string, current?: string) {
  const completed = readdirSync(directory, { withFileTypes: true })
    .filter((e) => e.isDirectory() && setupCacheSnapshot.test(e.name))
    .map((e) => resolve(directory, e.name))
    .sort((a, b) => lstatSync(b).mtimeMs - lstatSync(a).mtimeMs);
  const obsolete = completed
    .filter((path) => path !== current)
    .slice(current ? setupCacheSnapshots - 1 : setupCacheSnapshots);
  for (const path of obsolete) await rm(path, { recursive: true, force: true });
  return obsolete;
}

export class Runtime {
  private transferStop = new AbortController();
  cancelTransfers() {
    this.transferStop.abort();
  }
  private locks = new Map<string, Promise<unknown>>();
  /** The default branch a checkout was cloned from, until its state is saved. */
  private clonedBranches = new Map<string, string>();
  private previewChecks = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();
  onPreviewChanged?: (id: string, state: RuntimeState) => Promise<unknown>;
  // A preview that already timed out with the same code and definition is not
  // given minutes again before a turn's agent can start repairing it.
  previewWait = { start: previewStartTimeout, repeat: 30_000 };
  serviceWait = { timeoutMs: 300_000, pollMs: 1000 };
  constructor(
    public config: WorkerConfig,
    public run = command,
  ) {
    mkdirSync(config.root, { recursive: true, mode: 0o700 });
  }
  directory(id: string) {
    idSchema.parse(id);
    return resolve(this.config.root, "sessions", id);
  }
  repo(id: string) {
    return resolve(this.directory(id), "repo");
  }
  name(id: string, suffix = "runtime") {
    idSchema.parse(id);
    return `workbench-${id}-${suffix}`;
  }
  // Session resources carry this installation's label, so the orphan sweep
  // never removes another installation's resources on a shared Docker.
  sessionLabels(id: string) {
    return [
      `workbench.session=${idSchema.parse(id)}`,
      `workbench.installation=${this.installation()}`,
    ];
  }
  private labelArgs(id: string) {
    return this.sessionLabels(id).flatMap((label) => ["--label", label]);
  }
  state(id: string): RuntimeState | undefined {
    try {
      const state: RuntimeState = JSON.parse(
        readFileSync(resolve(this.directory(id), "runtime.json"), "utf8"),
      );
      state.preview ??= {
        status:
          state.status === "ready" && state.services.length ? "ready" : "none",
      };
      return state;
    } catch {
      return;
    }
  }
  save(id: string, s: RuntimeState) {
    writeFileSync(
      resolve(this.directory(id), "runtime.json"),
      JSON.stringify(s),
      { mode: 0o600 },
    );
    return s;
  }
  async lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const p = prev.catch(() => {}).then(fn);
    this.locks.set(id, p);
    try {
      return await p;
    } finally {
      if (this.locks.get(id) === p) this.locks.delete(id);
    }
  }
  async docker(args: string[], input?: string) {
    const r = await this.run("docker", args, { input });
    if (r.code)
      throw new Error(
        redact(
          (r.stderr || r.stdout || "Docker operation failed").slice(-5000),
        ),
      );
    return r.stdout.trim();
  }
  async git(id: string, args: string[], input?: string) {
    const r = await this.gitResult(id, args, input);
    if (r.code) throw new Error(redact((r.stderr || r.stdout).slice(-5000)));
    return r.stdout.trim();
  }
  // Session Git for callers that expect some non-zero exits.
  gitResult(id: string, args: string[], input?: string) {
    return this.run(
      "git",
      [
        "--git-dir",
        resolve(this.directory(id), "git"),
        "--work-tree",
        this.repo(id),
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
          this.directory(id),
          gitSubcommand(args) === "fetch",
        ),
      },
    );
  }
  mirror(remote: string) {
    return resolve(
      this.config.root,
      "mirrors",
      `${hash(remote).slice(0, 32)}.git`,
    );
  }
  // One trusted bare copy per remote, never mounted into a container. Each new
  // session fetches only what changed upstream instead of cloning the remote.
  async withMirror<T>(
    remote: string,
    token: string | undefined,
    fn: (mirror: string) => Promise<T>,
    timeout?: number,
  ) {
    const mirror = this.mirror(remote);
    return this.lock(`mirror:${mirror}`, async () => {
      const mirrorGit = async (args: string[]) => {
        const runner: typeof this.run = (exe, argv, options) =>
          this.run(exe, argv, { ...options, ...(timeout && { timeout }) });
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
        const head = await this.run("git", [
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
  /** Takes the default branch `initialize` cloned, for the state it saves. */
  private clonedBranch(id: string): { defaultBranch?: string } {
    const defaultBranch = this.clonedBranches.get(id);
    this.clonedBranches.delete(id);
    return defaultBranch ? { defaultBranch } : {};
  }
  /** The session's checkout: a clone of its source, or an empty one without. */
  async initialize(id: string, source?: SourceTransport) {
    const root = this.directory(id),
      repo = this.repo(id),
      git = resolve(root, "git");
    mkdirSync(repo, { recursive: true, mode: 0o755 });
    mkdirSync(resolve(repo, ".git"), { recursive: true });
    const existing = existsSync(resolve(git, "HEAD"));
    if (!existing) {
      if (source) {
        await source.mirror(async (mirror) => {
          // A local clone hard-links the mirror's immutable objects.
          const clone = await this.run(
            "git",
            [
              "-c",
              "core.hooksPath=/dev/null",
              "clone",
              "--bare",
              "--local",
              mirror,
              git,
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
        const initialized = await this.run("git", ["init", "--bare", git]);
        if (initialized.code) throw new Error(redact(initialized.stderr));
      }
    }
    // HEAD exists as soon as git init/clone starts. An interrupted checkout
    // must finish its initial commit and population before it can be reused.
    const branch = `workbench/${id}`;
    const current = existing
      ? await this.gitResult(id, ["symbolic-ref", "--quiet", "HEAD"])
      : undefined;
    if (current?.stdout.trim() !== `refs/heads/${branch}`) {
      writeFileSync(
        resolve(git, "config"),
        "[core]\n repositoryformatversion = 0\n bare = false\n" +
          (source
            ? `[remote "origin"]\n url = ${source.target.remote}\n fetch = +refs/heads/*:refs/remotes/origin/*\n`
            : ""),
      );
      if (source) {
        // Until the session branch exists, HEAD is the remote's default branch.
        const cloned = await this.gitResult(id, [
          "symbolic-ref",
          "--quiet",
          "--short",
          "HEAD",
        ]);
        if (!cloned.code && cloned.stdout.trim())
          this.clonedBranches.set(id, cloned.stdout.trim());
        await this.git(id, ["checkout", "-f", "HEAD", "--", "."]);
      } else if (
        !existing ||
        (await this.gitResult(id, ["rev-parse", "--verify", "HEAD"])).code
      ) {
        if (!existsSync(resolve(repo, "README.md")))
          writeFileSync(resolve(repo, "README.md"), "# Session workspace\n");
        await this.stageAll(id);
        await this.git(id, [
          "commit",
          "--allow-empty",
          "-m",
          "Initial session workspace",
        ]);
      }
      await this.git(id, ["checkout", "-b", branch]);
    }
    const exclude = resolve(git, "info", "exclude");
    mkdirSync(dirname(exclude), { recursive: true });
    writeFileSync(
      exclude,
      [...dependencyDirectories.map((d) => `${d}/`), ".workbench-*", ""].join(
        "\n",
      ),
    );
    return await this.git(id, ["rev-parse", "HEAD"]);
  }
  infer(id: string, definition: EnvironmentDefinition) {
    // Repository files are untrusted: read only small regular files, never
    // through a link that could point outside the checkout.
    return inferDefinition(definition, (path) => {
      const file = resolve(this.repo(id), path);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > 1_000_000) return undefined;
      return readFileSync(file, "utf8");
    });
  }
  /**
   * The session's checkout and network without starting its runtime, for turns
   * that only read code. A running environment keeps running; one that never
   * started stays stopped until a Build turn or the owner starts it.
   */
  async checkout(
    session: Session,
    environment: Environment,
    source?: SourceTransport,
    phase: PreparePhase = () => {},
  ) {
    return this.lock(session.id, async () => {
      const id = session.id;
      let state = this.state(id);
      if (!state?.baseRevision) {
        phase(source ? "Cloning the repository" : "Creating an empty checkout");
        const base = await this.initialize(id, source);
        if (process.platform === "win32")
          await this.git(id, ["config", "core.fileMode", "false"]);
        state = this.save(id, {
          definition: this.infer(id, environment.definition),
          baseRevision: base,
          revision: base,
          branch: environment.branch,
          ...this.clonedBranch(id),
          services: [],
          generation: 0,
          // Nothing runs yet; starting it later finds the checkout in place.
          status: "sleeping",
          preview: { status: "none" },
        });
      }
      // Agent containers join the session network.
      const network = this.name(id, "network");
      const found = await this.run("docker", ["network", "inspect", network]);
      if (found.code) await this.docker(["network", "create", network]);
      return state;
    });
  }
  /** `phase` hears each preparation step that actually runs, for live progress. */
  async prepare(
    session: Session,
    environment: Environment,
    project: Project,
    source?: SourceTransport,
    phase: PreparePhase = () => {},
    { fullPreviewWait = false, deferPreview = false } = {},
  ) {
    // A ready runtime whose compiled preview was built from another tree
    // (following main moved the code, for example) rebuilds it below.
    let stalePreview = false;
    const prepared = await this.lock(session.id, async () => {
      const id = session.id;
      // An update an interruption cut short makes setup stale before it runs.
      if (this.state(id)?.baseRevision)
        await this.settleUpdate(id).catch(() => {});
      let state = this.state(id);
      if (state?.status === "ready") {
        const alive = await this.run("docker", [
          "inspect",
          "--format",
          "{{.State.Running}}",
          this.name(id),
        ]);
        if (
          alive.code === 0 &&
          alive.stdout.trim() === "true" &&
          (deferPreview || state.preview?.status !== "failed")
        ) {
          const cache = await this.setupCache(id, project.id, state.definition);
          const done = resolve(this.directory(id), "setup.done");
          // Following main changed dependency files: setup runs again.
          const setupChanged =
            (!!state.definition.setup &&
              existsSync(resolve(this.directory(id), "setup.stale"))) ||
            (cache &&
              (!existsSync(done) || readFileSync(done, "utf8") !== cache));
          if (!setupChanged) {
            const d = state.definition;
            const tree =
              d.refresh && d.refreshOnPrepare !== false && state.previewTree
                ? await this.workTree(id)
                : undefined;
            if (tree && tree !== state.previewTree) {
              stalePreview = true;
              return state;
            }
            if (state.preview?.status === "starting")
              this.resumePreviewCheck(id);
            return state;
          }
        }
      }
      this.cancelPreviewCheck(id);
      const started = Date.now();
      const startup: StartupTiming = {
        startedAt: new Date(started).toISOString(),
        steps: [],
      };
      const notify = phase;
      phase = (title, detail) => {
        if (startup.steps.length < 40)
          startup.steps.push({ name: title, elapsedMs: Date.now() - started });
        notify(title, detail);
      };
      // Sessions without a repository start from an empty checkout.
      if (!state?.baseRevision)
        phase(source ? "Cloning the repository" : "Creating an empty checkout");
      const base = state?.baseRevision ?? (await this.initialize(id, source));
      // Git inside the runtime reads the session config, not the host's -c
      // flags; without this, Windows checkouts list every file as a mode change.
      if (process.platform === "win32")
        await this.git(id, ["config", "core.fileMode", "false"]);
      const definition =
        state?.definition ?? this.infer(id, environment.definition);
      state = {
        definition,
        baseRevision: base,
        revision: state?.revision ?? base,
        branch: environment.branch,
        services: [],
        generation: state?.generation ?? 0,
        status: "preparing",
        publicPorts: state?.publicPorts,
        previewTimeout: state?.previewTimeout,
        engineVolume: state?.engineVolume,
        ...(state?.defaultBranch
          ? { defaultBranch: state.defaultBranch }
          : this.clonedBranch(id)),
        preview: { status: "none" },
        startup,
      };
      this.save(id, state);
      const network = this.name(id, "network");
      const engine = engineOf(definition);
      // Provisioning runs beside the runtime start but always settles before
      // the lock is released, so it never changes state a later step owns.
      let engineData: Promise<void> | undefined;
      try {
        ensure(
          !engine || project.allowContainerEngine,
          "This environment asks for a container engine. The owner must first allow it in the project settings, because the engine is a privileged container.",
          403,
        );
        // A new engine's storage is copied while the runtime starts.
        engineData = engine
          ? this.provisionEngineData(id, definition, phase).then((adopted) =>
              this.adopt(id, state!, adopted),
            )
          : undefined;
        engineData?.catch(() => {});
        const found = await this.run("docker", ["network", "inspect", network]);
        if (found.code)
          await this.docker([
            "network",
            "create",
            ...this.labelArgs(id),
            network,
          ]);
        phase("Preparing session data and network");
        await this.prepareData(id, definition, project);
        for (const service of definition.services) {
          const name = this.name(id, service.name);
          const check = await this.run("docker", ["inspect", name]);
          phase(`Starting backing service ${service.name}`, service.image);
          if (check.code) {
            const volume = service.volume
              ? this.name(id, `data-${service.volume}`)
              : undefined;
            await this.docker([
              "run",
              "-d",
              "--name",
              name,
              ...this.labelArgs(id),
              "--network",
              network,
              "--network-alias",
              service.name,
              ...(service.user ? ["--user", service.user] : []),
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--memory=1024m",
              containerPidsArg(this.config),
              ...(volume
                ? [
                    "--mount",
                    `type=volume,src=${volume},dst=${service.mount || "/data/store"}`,
                  ]
                : []),
              ...Object.entries(service.environment).flatMap(([k, v]) => [
                "-e",
                `${k}=${v}`,
              ]),
              ...(service.health
                ? [
                    "--health-cmd",
                    service.health.join(" "),
                    "--health-interval",
                    "2s",
                    "--health-retries",
                    "30",
                    "--health-start-period",
                    `${Math.ceil(this.serviceWait.timeoutMs / 1000)}s`,
                  ]
                : []),
              service.image,
            ]);
          } else await this.docker(["start", name]);
          if (service.health) {
            const deadline = Date.now() + this.serviceWait.timeoutMs;
            for (;;) {
              const h = await this.docker([
                "inspect",
                "--format",
                "{{.State.Health.Status}}",
                name,
              ]);
              if (h === "healthy") break;
              const running = await this.run("docker", [
                "inspect",
                "--format",
                "{{.State.Running}}",
                name,
              ]);
              if (
                running.code ||
                running.stdout.trim() !== "true" ||
                Date.now() >= deadline
              ) {
                const logs = await this.run("docker", [
                  "logs",
                  "--tail",
                  "40",
                  name,
                ]);
                throw new Error(
                  `Backing service ${service.name} did not become healthy:\n${redact(logs.stdout + "\n" + logs.stderr).slice(-5000)}`,
                );
              }
              await delay(this.serviceWait.pollMs);
            }
          }
        }
        let image = definition.image;
        if (definition.build) {
          const dockerfile = this.safePath(id, definition.build.dockerfile);
          const context = this.safePath(id, definition.build.context, true);
          image = this.name(id, "image");
          phase("Building the runtime image", definition.build.dockerfile);
          await this.docker([
            "build",
            ...this.labelArgs(id),
            "-t",
            image,
            "-f",
            dockerfile,
            context,
          ]);
        }
        const name = this.name(id);
        const check = await this.run("docker", [
          "inspect",
          "--format",
          "{{.State.Running}}",
          name,
        ]);
        // Process IDs are local to a container lifetime and may be reused after
        // restarting or replacing it. Never adopt an old supervisor PID.
        if (check.code || check.stdout.trim() !== "true")
          rmSync(resolve(this.directory(id), "logs", "preview.pid"), {
            force: true,
          });
        mkdirSync(resolve(this.directory(id), "runtime-home"), {
          recursive: true,
          mode: 0o755,
        });
        mkdirSync(resolve(this.directory(id), "logs"), {
          recursive: true,
          mode: 0o755,
        });
        const restarted = check.code !== 0 || check.stdout.trim() !== "true";
        if (restarted) phase("Starting the runtime container", image);
        if (check.code) {
          const ports = await this.stablePorts(
            id,
            definition.ports,
            state.publicPorts,
          );
          state.publicPorts = ports;
          this.save(id, state);
          await this.docker([
            "run",
            "-d",
            "--init",
            "--name",
            name,
            ...this.labelArgs(id),
            "--network",
            network,
            "--network-alias",
            "app",
            ...(engine
              ? ["--sysctl", "net.ipv4.ip_unprivileged_port_start=0"]
              : []),
            "--user",
            runtimeUser,
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            containerPidsArg(this.config),
            "--memory=2048m",
            "--read-only",
            "--tmpfs",
            projectTmpfs,
            "-e",
            "HOME=/home/agent",
            "-e",
            "CHOKIDAR_USEPOLLING=true",
            "-e",
            "CHOKIDAR_INTERVAL=300",
            ...(await this.cacheArgs(project.id, definition.caches)),
            ...(engine ? await this.engineClientArgs(id) : []),
            ...(await this.pathArgs(
              image,
              engine ? ["/opt/workbench-engine/bin"] : [],
            )),
            // Trusted: the reserved WORKBENCH_ prefix cannot come from a definition.
            // The owner header the preview gateway and door send carries this
            // value, so the application can recognise the owner.
            ...(this.config.workerToken
              ? [
                  "-e",
                  `WORKBENCH_OWNER_TOKEN=${previewOwnerToken(this.config.workerToken, id)}`,
                ]
              : []),
            ...(this.config.publishHost
              ? []
              : definition.ports.flatMap((port) => [
                  "-e",
                  `WORKBENCH_PUBLIC_URL_${port}=${this.publicUrl(id, ports[port])}`,
                ])),
            ...Object.entries(definition.variables).flatMap(([k, v]) => [
              "-e",
              `${k}=${v}`,
            ]),
            // Locally the workbench's door holds the session's stable port and
            // forwards to a loopback port Docker picks.
            ...definition.ports.flatMap((port) => [
              "-p",
              this.config.publishHost
                ? `0.0.0.0:${ports[port]}:${port}`
                : `127.0.0.1::${port}`,
            ]),
            ...(definition.volumes ?? []).flatMap((volume) => [
              "--mount",
              `type=volume,src=${this.name(id, `data-${volume.name}`)},dst=${volume.mount}`,
            ]),
            "--mount",
            `type=bind,src=${this.repo(id)},dst=/repo`,
            "--mount",
            `type=bind,src=${resolve(this.directory(id), "git")},dst=/repo/.git,readonly`,
            "--mount",
            `type=bind,src=${resolve(this.directory(id), "runtime-home")},dst=/home/agent`,
            "--mount",
            `type=bind,src=${resolve(this.directory(id), "logs")},dst=/session-logs`,
            "-w",
            "/repo",
            image,
            "sh",
            "-c",
            "exec sleep infinity",
          ]);
        } else await this.docker(["start", name]);
        if (engine) {
          phase("Starting the container engine");
          await this.startEngine(id, definition, restarted, phase, engineData);
        }
        await engineData;
        const cache = await this.setupCache(id, project.id, definition);
        const done = resolve(this.directory(id), "setup.done");
        const stale = resolve(this.directory(id), "setup.stale");
        if (
          definition.setup &&
          (!existsSync(done) ||
            existsSync(stale) ||
            (cache && readFileSync(done, "utf8") !== cache))
        ) {
          phase("Running setup", definition.setup);
          // An older watching process must not race replacement dependencies.
          await this.stopPreview(id);
          const restored =
            cache && (await this.restoreSetupCache(id, cache, definition));
          const result = restored
            ? {
                code: 0,
                output:
                  "Restored installed dependencies from the project setup cache.\n",
              }
            : await this.exec(id, definition.setup);
          writeFileSync(
            resolve(this.directory(id), "logs", "setup.log"),
            result.output,
          );
          if (result.code)
            throw new Error(
              `Environment setup failed:\n${result.output.slice(-3000)}`,
            );
          if (cache && !restored) {
            try {
              await this.saveSetupCache(id, cache, definition);
            } catch {
              phase(
                "Dependency snapshot unavailable; setup completed normally",
              );
            }
          }
          if (restored) phase("Reused installed dependencies");
          writeFileSync(done, cache || "done");
          rmSync(stale, { force: true });
        }
        const seeding = resolve(this.directory(id), "seed.pending");
        if (existsSync(seeding) && definition.seed) {
          phase("Seeding development data", definition.seed);
          const result = await this.exec(id, definition.seed);
          writeFileSync(
            resolve(this.directory(id), "logs", "seed.log"),
            result.output,
          );
          if (result.code)
            throw new Error(`Data seed failed:\n${result.output.slice(-3000)}`);
        }
        rmSync(seeding, { force: true });
        if (definition.refresh && definition.refreshOnPrepare !== false) {
          phase("Rebuilding the preview", definition.refresh);
          const rebuilt = await this.exec(id, definition.refresh);
          ensure(
            rebuilt.code === 0,
            `Preview rebuild failed:\n${rebuilt.output.slice(-3000)}`,
          );
          // A preview still running from an earlier attempt serves the old build.
          await this.stopPreview(id);
        }
        if (definition.start) {
          phase("Starting the preview", definition.start);
          await this.startPreview(id, definition.start);
        }
        const bind = this.config.publishHost ? "0.0.0.0:" : "127.0.0.1:";
        for (const port of definition.start ? definition.ports : []) {
          const target = await this.docker(["port", name, String(port)]);
          const mapped = target
            .split("\n")
            .find((x) => x.startsWith(bind))
            ?.slice(bind.length);
          ensure(mapped, "Preview did not bind to loopback");
          state.services.push({
            port,
            target: `http://${this.config.publishHost || "127.0.0.1"}:${mapped}`,
            ...(this.config.publishHost
              ? {}
              : { url: this.publicUrl(id, state.publicPorts![port]) }),
          });
        }
        const attempt = hash(
          JSON.stringify(definition) +
            (await this.git(id, ["rev-parse", "HEAD"])),
        );
        const repeat =
          !fullPreviewWait &&
          state.services.length > 0 &&
          state.previewTimeout === attempt;
        if (repeat)
          phase(
            "Checking the preview briefly",
            "It did not open last time with this code and definition.",
          );
        state.preview = {
          status: state.services.length ? "starting" : "none",
          attempt: randomUUID(),
        };
        if (!(await this.merging(id))) {
          await this.stageAll(id);
          state.previewTree = await this.git(id, ["write-tree"]);
        }
        state.status = "ready";
        state.startup!.workspaceMs = Date.now() - started;
        if (!deferPreview) {
          try {
            await this.awaitPreview(
              id,
              state.services,
              repeat ? this.previewWait.repeat : this.previewWait.start,
            );
            state.preview.status = state.services.length ? "ready" : "none";
            delete state.previewTimeout;
            state.startup!.previewMs = Date.now() - started;
          } catch (error) {
            if (error instanceof PreviewTimeout) state.previewTimeout = attempt;
            state.preview = {
              ...state.preview,
              status: "failed",
              error: redact(String(error)).slice(-5000),
            };
            throw error;
          }
        }
        this.save(id, state);
        if (deferPreview && state.preview.status === "starting")
          this.beginPreviewCheck(
            id,
            state,
            repeat ? this.previewWait.repeat : this.previewWait.start,
            attempt,
          );
        return state;
      } catch (error) {
        await engineData?.catch(() => {});
        state.status = "failed";
        this.save(id, state);
        throw error;
      }
    });
    if (stalePreview) {
      phase("Rebuilding the preview", prepared.definition.refresh);
      return this.refreshPreview(session.id);
    }
    if (!deferPreview && prepared.preview?.status === "starting")
      return this.waitForPreview(session.id);
    return prepared;
  }
  private cancelPreviewCheck(id: string) {
    this.previewChecks.get(id)?.controller.abort();
    this.previewChecks.delete(id);
  }
  /** Stop polling on worker shutdown; the application's process keeps running. */
  async stopPreviewChecks() {
    const checks = [...this.previewChecks.values()];
    for (const check of checks) check.controller.abort();
    await Promise.all(checks.map((check) => check.promise));
  }
  resumePreviewCheck(id: string) {
    const state = this.state(id);
    if (
      state?.status === "ready" &&
      state.preview?.status === "starting" &&
      !this.previewChecks.has(id)
    )
      this.beginPreviewCheck(id, state, this.previewWait.start);
  }
  private beginPreviewCheck(
    id: string,
    state: RuntimeState,
    timeout: number,
    timeoutKey?: string,
  ) {
    if (this.previewChecks.has(id)) return;
    const controller = new AbortController();
    const promise = (async () => {
      let error: string | undefined;
      try {
        await this.awaitPreview(id, state.services, timeout, controller.signal);
      } catch (failure) {
        if (controller.signal.aborted) return;
        error = redact(String(failure)).slice(-5000);
      }
      if (controller.signal.aborted) return;
      const updated = await this.lock(id, async () => {
        const current = this.state(id);
        if (
          controller.signal.aborted ||
          current?.status !== "ready" ||
          current.generation !== state.generation ||
          current.preview?.attempt !== state.preview?.attempt
        )
          return;
        current.preview = {
          ...current.preview,
          status: error ? "failed" : "ready",
          error,
        };
        if (current.startup)
          current.startup.previewMs =
            Date.now() - Date.parse(current.startup.startedAt);
        if (error && timeoutKey) current.previewTimeout = timeoutKey;
        else delete current.previewTimeout;
        return this.save(id, current);
      });
      if (updated) await this.onPreviewChanged?.(id, updated);
    })()
      .catch(() => {
        // State is retained on disk; maintenance retries publishing it if the app restarts.
      })
      .finally(() => {
        if (this.previewChecks.get(id)?.controller === controller)
          this.previewChecks.delete(id);
      });
    this.previewChecks.set(id, { controller, promise });
  }
  /** Used only when a caller actually needs a ready preview. */
  async waitForPreview(id: string) {
    this.resumePreviewCheck(id);
    await this.previewChecks.get(id)?.promise;
    const state = this.state(id);
    ensure(
      state?.status === "ready",
      "Prepare the environment before using its preview",
      409,
    );
    ensure(
      state.preview?.status === "ready" ||
        (!state.preview && state.services.length),
      state.preview?.error || "No preview is ready for this session",
      409,
    );
    return state;
  }
  /** Opt-in, project-private snapshots of installed, ignored dependencies. */
  private async setupCache(
    id: string,
    projectId: string,
    definition: EnvironmentDefinition,
  ) {
    if (!definition.setupCache) return;
    idSchema.parse(projectId);
    const inputs = await Promise.all(
      definition.setupCache.inputs.map(async (path) => [
        path,
        (await this.read(id, path)).version,
      ]),
    );
    const imageId = await this.docker([
      "inspect",
      "--format",
      "{{.Image}}",
      this.name(id),
    ]);
    const key = hash(
      JSON.stringify({
        imageId,
        setup: definition.setup,
        variables: definition.variables,
        directories: definition.setupCache.directories,
        inputs,
      }),
    );
    // Tracked source and linked directories never enter the dependency cache.
    for (const directory of definition.setupCache.directories) {
      this.safePath(id, directory, true);
      const tracked = await this.git(id, ["ls-files", "--", directory]);
      const ignored = await this.gitResult(id, [
        "check-ignore",
        "-q",
        "--",
        `${directory}/`,
      ]);
      ensure(
        !tracked && ignored.code === 0,
        "Setup cache directories must be wholly ignored by Git",
      );
    }
    return resolve(this.config.root, "setup-cache", projectId, key);
  }
  private async restoreSetupCache(
    id: string,
    cache: string,
    definition: EnvironmentDefinition,
  ) {
    return this.lock(`setup-cache:${dirname(cache)}`, async () => {
      if (!existsSync(resolve(cache, "complete"))) return false;
      const directories = definition.setupCache!.directories;
      if (
        !directories.every((directory) => existsSync(resolve(cache, directory)))
      )
        return false;
      const temporary = resolve(
        this.repo(id),
        `.workbench-setup-${randomUUID()}`,
      );
      try {
        mkdirSync(temporary);
        for (const directory of directories)
          await cp(resolve(cache, directory), resolve(temporary, directory), {
            recursive: true,
            dereference: false,
            verbatimSymlinks: true,
          });
        for (const directory of directories) {
          const target = this.safePath(id, directory, true);
          await rm(target, { recursive: true, force: true });
          renameSync(resolve(temporary, directory), target);
        }
        // Pruning keeps the snapshots used most recently.
        const used = new Date();
        try {
          utimesSync(cache, used, used);
        } catch {
          /* Best-effort mtime touch for LRU pruning. */
        }
        return true;
      } catch {
        // A damaged/unavailable optimization falls back to the configured setup.
        return false;
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    });
  }
  private async saveSetupCache(
    id: string,
    cache: string,
    definition: EnvironmentDefinition,
  ) {
    return this.lock(`setup-cache:${dirname(cache)}`, async () => {
      if (existsSync(resolve(cache, "complete"))) return;
      const directories = definition.setupCache!.directories;
      if (
        !directories.every((directory) =>
          existsSync(this.safePath(id, directory, true)),
        )
      )
        return;
      const temporary = `${cache}-${randomUUID()}`;
      mkdirSync(temporary, { recursive: true });
      try {
        for (const directory of directories)
          await cp(
            this.safePath(id, directory, true),
            resolve(temporary, directory),
            { recursive: true, dereference: false, verbatimSymlinks: true },
          );
        writeFileSync(resolve(temporary, "complete"), "done");
        await rm(cache, { recursive: true, force: true });
        renameSync(temporary, cache);
        // The project lock also protects restores from pruning while a copy
        // is in progress.
        await pruneSetupSnapshots(dirname(cache), cache);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    });
  }
  /**
   * Keeps the setup cache bounded: removes archived projects' snapshots and
   * the copies an interrupted save left behind, and keeps each project's
   * most recently used snapshots. Restoring a project builds them again.
   */
  async maintainSetupCaches(archivedProjects: Iterable<string>) {
    const archived = new Set(archivedProjects);
    const root = resolve(this.config.root, "setup-cache");
    const removed: string[] = [];
    let projects: string[];
    try {
      projects = readdirSync(root);
    } catch {
      return removed;
    }
    for (const project of projects) {
      if (!idSchema.safeParse(project).success) continue;
      const directory = resolve(root, project);
      // The same lock as saving and restoring, so nothing is in progress. A
      // snapshot that can't be removed now is tried again next time.
      await this.lock(`setup-cache:${directory}`, async () => {
        if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
          return;
        if (archived.has(project)) {
          await rm(directory, { recursive: true, force: true });
          removed.push(`setup-cache/${project}`);
          return;
        }
        for (const name of readdirSync(directory)) {
          const path = resolve(directory, name);
          // Only another process could still be writing a recent copy.
          if (
            setupCacheCopy.test(name) &&
            Date.now() - lstatSync(path).mtimeMs > 60 * 60_000
          ) {
            await rm(path, { recursive: true, force: true });
            removed.push(`setup-cache/${project}/${name}`);
          }
        }
        for (const path of await pruneSetupSnapshots(directory))
          removed.push(`setup-cache/${project}/${basename(path)}`);
      }).catch((error) =>
        console.error(`Setup cache for ${project}: ${redact(String(error))}`),
      );
    }
    return removed;
  }

  /** Creates a volume if missing, owned by the runtime user unless `owned` is false. */
  async volume(name: string, owned = true, labels: string[] = []) {
    if ((await this.run("docker", ["volume", "inspect", name])).code === 0)
      return false;
    await this.docker([
      "volume",
      "create",
      ...labels.flatMap((label) => ["--label", label]),
      name,
    ]);
    if (owned)
      await this.helper(
        [`type=volume,src=${name},dst=/volume`],
        ["chown", runtimeUser, "/volume"],
      );
    return true;
  }
  // Trusted one-shot maintenance of volumes: the agent image, no network, and
  // only the file capabilities needed to keep ownership while copying.
  helper(mounts: string[], command: string[]) {
    return this.docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "0:0",
      "--cap-drop=ALL",
      ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"].flatMap((cap) => [
        "--cap-add",
        cap,
      ]),
      "--security-opt=no-new-privileges",
      ...mounts.flatMap((mount) => ["--mount", mount]),
      "--entrypoint",
      command[0],
      this.config.image,
      ...command.slice(1),
    ]);
  }
  /** Replaces a volume's contents with another's, keeping owners and modes. */
  copyVolume(from: string, to: string) {
    return this.helper(
      [
        `type=volume,src=${from},dst=/from,readonly`,
        `type=volume,src=${to},dst=/to`,
      ],
      ["sh", "-c", "find /to -mindepth 1 -delete && cp -a /from/. /to/"],
    );
  }
  // Fresh session volumes start from the project's saved data when there is
  // some; otherwise they start empty and the definition's seed runs once.
  async prepareData(
    id: string,
    definition: EnvironmentDefinition,
    project: Project,
  ) {
    const saved = project.data?.snapshot ? project.data : undefined;
    let fresh = false;
    for (const name of dataVolumes(definition)) {
      const volume = this.name(id, `data-${name}`);
      // Service images initialize their own empty volumes.
      const runtime = !!definition.volumes?.some((v) => v.name === name);
      if (!(await this.volume(volume, runtime, this.sessionLabels(id))))
        continue;
      fresh = true;
      if (saved?.volumes?.includes(name))
        await this.copyVolume(
          projectVolume(project.id, saved.snapshot!, name),
          volume,
        );
    }
    if (fresh && !saved && definition.seed)
      writeFileSync(resolve(this.directory(id), "seed.pending"), "pending");
  }
  async cacheArgs(projectId: string, declared: string[] = []) {
    const args: string[] = [];
    for (const name of declared) {
      const volume = `workbench-cache-${idSchema.parse(projectId)}-${name}`;
      await this.volume(volume, true, [`workbench.cache=${projectId}`]);
      args.push(
        "--mount",
        `type=volume,src=${volume},dst=/var/cache/workbench/${name}`,
      );
    }
    for (const cache of builtinCaches) {
      const volume = `workbench-cache-${idSchema.parse(projectId)}-${cache.name}`;
      await this.volume(volume, true, [`workbench.cache=${projectId}`]);
      args.push(
        "--mount",
        `type=volume,src=${volume},dst=${cache.path}`,
        "-e",
        `${cache.variable}=${cache.path}`,
      );
    }
    return args;
  }
  // A per-session hostname keeps each session's cookies away from the
  // workbench and from other sessions, unlike a shared 127.0.0.1.
  publicUrl(id: string, port: number) {
    return `http://s-${idSchema.parse(id).toLowerCase()}.localhost:${port}`;
  }
  private portFree(port: number) {
    if (this.config.publishHost) return Promise.resolve(true);
    return new Promise<boolean>((done) => {
      const probe = createServer();
      probe.once("error", () => done(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
    });
  }
  /** Stable host ports for a session's preview ports, unique across sessions. */
  async stablePorts(
    id: string,
    ports: number[],
    previous: Record<string, number> = {},
  ) {
    return this.lock("ports", async () => {
      const [first, last] = this.config.previewPorts ?? [41000, 41999];
      const taken = new Set<number>();
      const sessions = resolve(this.config.root, "sessions");
      for (const other of existsSync(sessions) ? readdirSync(sessions) : [])
        if (other !== id && idSchema.safeParse(other).success)
          for (const port of Object.values(
            this.state(other)?.publicPorts ?? {},
          ))
            taken.add(port);
      const result: Record<string, number> = {};
      for (const port of ports) {
        // A session keeps its address; locally the workbench's own door
        // listens there, so it is never free.
        let candidate = previous[port];
        if (!candidate || taken.has(candidate))
          for (candidate = first; candidate <= last; candidate++)
            if (!taken.has(candidate) && (await this.portFree(candidate)))
              break;
        ensure(
          candidate <= last,
          "No stable preview port is free; widen PREVIEW_PORTS",
          503,
        );
        result[port] = candidate;
        taken.add(candidate);
      }
      return result;
    });
  }
  private engineImage() {
    return this.config.engineImage || defaultEngineImage;
  }
  private engineCli() {
    return `workbench-engine-cli-${hash(this.engineImage()).slice(0, 12)}`;
  }
  /**
   * The image's PATH followed by the toolchains cache's commands, so
   * toolchains a project's setup installed there are found in runtime, agent
   * and review containers alike. They add commands the image lacks and never
   * replace the image's own, such as the harness, node, git or the shell.
   * `first` comes before both.
   */
  async pathArgs(image: string, first: string[] = []) {
    const env = await this.run("docker", [
      "image",
      "inspect",
      "--format",
      "{{range .Config.Env}}{{println .}}{{end}}",
      image,
    ]);
    // Without the image's own, the usual PATH; starting the container then
    // reports a missing image itself.
    const path =
      (env.code ? "" : env.stdout)
        .split("\n")
        .find((line) => line.startsWith("PATH="))
        ?.slice(5) ||
      "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    return ["-e", `PATH=${[...first, path, toolchainBin].join(":")}`];
  }
  // The runtime uses the engine's own CLI and plugins, copied once per engine
  // image into a read-only volume, and reaches the engine on its loopback.
  async engineClientArgs(id: string) {
    const cli = this.engineCli();
    // The label names the image, so pruneImages can remove both once a
    // different engine image replaced it.
    if (
      await this.volume(cli, false, [
        `${engineImageLabel}=${this.engineImage()}`,
      ])
    )
      try {
        await this.docker([
          "run",
          "--rm",
          "--network",
          "none",
          "--mount",
          `type=volume,src=${cli},dst=/out`,
          "--entrypoint",
          "sh",
          this.engineImage(),
          "-c",
          "mkdir -p /out/bin /out/cli-plugins && cp /usr/local/bin/docker /out/bin/ && cp -a /usr/local/libexec/docker/cli-plugins/. /out/cli-plugins/",
        ]);
      } catch (error) {
        await this.run("docker", ["volume", "rm", cli]);
        throw error;
      }
    await this.volume(
      this.name(id, "engine-shared"),
      true,
      this.sessionLabels(id),
    );
    return [
      "-e",
      `DOCKER_HOST=${engineHost}`,
      "--mount",
      `type=volume,src=${cli},dst=/opt/workbench-engine,readonly`,
      "--mount",
      `type=volume,src=${cli},dst=/usr/local/libexec/docker/cli-plugins,readonly,volume-subpath=cli-plugins`,
      "--mount",
      `type=volume,src=${this.name(id, "engine-shared")},dst=/engine`,
    ];
  }
  // The engine shares the runtime's network namespace, so ports its containers
  // publish are on the runtime's localhost, as with a local Docker. It mounts
  // the session's paths at the same places, so bind mounts the application
  // requests under /repo, /engine or a data volume resolve to the same files.
  async startEngine(
    id: string,
    definition: EnvironmentDefinition,
    restarted: boolean,
    phase: PreparePhase = () => {},
    engineData?: Promise<void>,
  ) {
    const name = this.name(id, "engine");
    const check = await this.run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      name,
    ]);
    const dnsAddress = await this.docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${this.name(id, "network")}").IPAddress}}`,
      this.name(id),
    ]);
    ensure(
      isIPv4(dnsAddress),
      "Cannot determine the session runtime's engine DNS address",
    );
    await this.docker([
      "exec",
      this.name(id),
      "python3",
      "-c",
      engineDnsLauncher,
      engineDnsServer,
      dnsAddress,
    ]);
    // A runtime that (re)started has a new network namespace to join.
    if (restarted || check.code || check.stdout.trim() !== "true") {
      await this.run("docker", ["rm", "-fv", name]);
      await (engineData ??
        this.provisionEngineData(id, definition, phase).then((adopted) =>
          this.adopt(id, this.state(id)!, adopted),
        ));
      await this.docker([
        "run",
        "-d",
        "--name",
        name,
        ...this.labelArgs(id),
        "--privileged",
        "--network",
        `container:${this.name(id)}`,
        "--pids-limit=8192",
        "-e",
        "DOCKER_TLS_CERTDIR=",
        "--mount",
        `type=volume,src=${this.engineVolume(id)},dst=/var/lib/docker`,
        "--mount",
        `type=volume,src=${this.name(id, "engine-shared")},dst=/engine`,
        "--mount",
        `type=bind,src=${this.repo(id)},dst=/repo`,
        "--mount",
        `type=bind,src=${resolve(this.directory(id), "git")},dst=/repo/.git,readonly`,
        ...(definition.volumes ?? []).flatMap((volume) => [
          "--mount",
          `type=volume,src=${this.name(id, `data-${volume.name}`)},dst=${volume.mount}`,
        ]),
        this.engineImage(),
        // Naming dockerd skips the image's default 0.0.0.0 listener; the
        // engine listens only inside the runtime's network namespace.
        "dockerd",
        `--host=${engineHost}`,
        "--host=unix:///var/run/docker.sock",
        "--tls=false",
        `--dns=${dnsAddress}`,
      ]);
    }
    await this.engineReady(name);
    await this.preload(name, engineOf(definition)?.preload ?? [], phase);
  }
  async engineReady(name: string) {
    for (let attempt = 0; ; attempt++) {
      const ready = await this.run("docker", ["exec", name, "docker", "info"]);
      if (ready.code === 0) return;
      if (attempt === 60) {
        const logs = await this.run("docker", ["logs", "--tail", "40", name]);
        throw new Error(
          `Container engine did not start:\n${redact(logs.stdout + "\n" + logs.stderr).slice(-3000)}`,
        );
      }
      await delay(1000);
    }
  }
  /** Copies the images an engine lacks from the host engine. */
  async preload(engine: string, images: string[], phase: PreparePhase) {
    const missing: string[] = [];
    for (const image of images) {
      const present = await this.run("docker", [
        "exec",
        engine,
        "docker",
        "image",
        "inspect",
        image,
      ]);
      if (present.code) missing.push(image);
    }
    if (!missing.length) return;
    const { bytes } = await this.hostImages(missing);
    await this.ensureDiskSpace(bytes);
    for (const image of missing) {
      phase("Copying a preloaded image into the engine", image);
      await this.transfer(image, engine);
    }
  }
  /** Copies an image from the host engine into a session engine. */
  async transfer(image: string, engine: string) {
    const save = spawn("docker", ["save", image], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const load = spawn("docker", ["exec", "-i", engine, "docker", "load"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    try {
      await pipeCommands(save, load, { signal: this.transferStop.signal });
    } catch (error) {
      throw new Error(`Could not preload ${image}: ${redact(String(error))}`);
    }
  }
  /** IDs and total size of host images; a missing image is a definition error. */
  async hostImages(images: string[]) {
    const r = await this.run("docker", [
      "image",
      "inspect",
      "--format",
      "{{.Id}} {{.Size}}",
      ...images,
    ]);
    ensure(
      r.code === 0,
      `A preloaded image is not on the host engine: ${redact(r.stderr || r.stdout).slice(-500)}`,
    );
    const rows = r.stdout.trim().split("\n");
    return {
      ids: rows.map((row) => row.split(" ")[0]),
      bytes: rows.reduce(
        (sum, row) => sum + (Number(row.split(" ")[1]) || 0),
        0,
      ),
    };
  }
  /** Free bytes where engine data lands; undefined when it cannot be measured. */
  async freeSpace(): Promise<Record<string, number | undefined>> {
    const host = statfsSync(this.config.root);
    // A container's root shares the filesystem that holds Docker's volumes.
    const df = await this.run("docker", [
      "run",
      "--rm",
      "--network",
      "none",
      "--entrypoint",
      "df",
      this.config.image,
      "-Pk",
      "/",
    ]);
    const kb = Number(df.stdout.trim().split("\n").at(-1)?.split(/\s+/)[3]);
    return {
      "the workbench data disk": host.bavail * host.bsize,
      "Docker's disk":
        df.code === 0 && Number.isFinite(kb) ? kb * 1024 : undefined,
    };
  }
  // Running out of space mid-copy can take the whole Docker engine down, so
  // copies of engine data need twice their size free before they start.
  async ensureDiskSpace(bytes: number) {
    if (!(bytes > 0)) return;
    const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
    for (const [where, free] of Object.entries(await this.freeSpace()))
      ensure(
        free === undefined || free >= 2 * bytes,
        `Not enough free disk space for the container engine: ${gb(2 * bytes)} needed, ${gb(free ?? 0)} free on ${where}. Free up space, then prepare the environment again.`,
        507,
      );
  }
  /** Labels this installation's templates; other installations may share Docker. */
  private installation() {
    return hash(this.config.root).slice(0, 12);
  }
  private templateFile(key: string) {
    return resolve(this.config.root, "engine-templates", `${key}.json`);
  }
  template(key: string): EngineTemplate | undefined {
    try {
      return JSON.parse(readFileSync(this.templateFile(key), "utf8"));
    } catch {
      return;
    }
  }
  templates(): EngineTemplate[] {
    const directory = resolve(this.config.root, "engine-templates");
    return (existsSync(directory) ? readdirSync(directory) : [])
      .filter((f) => /^[0-9a-f]{24}\.json$/.test(f))
      .map((f) => this.template(f.slice(0, -5)))
      .filter((t): t is EngineTemplate => !!t);
  }
  /** One template per engine image and exact preloaded image IDs, shared by every project. */
  async templateKey(images: string[]) {
    const sorted = [...new Set(images)].sort();
    const { ids, bytes } = await this.hostImages(sorted);
    const key = hash(
      JSON.stringify([this.config.root, this.engineImage(), sorted, ids]),
    ).slice(0, 24);
    return { key, images: sorted, bytes };
  }
  /** Runs `fn` with the current template for `images`, building it first if needed. */
  async withEngineTemplate<T>(
    images: string[],
    phase: PreparePhase,
    fn: (template: EngineTemplate) => Promise<T>,
  ) {
    const wanted = await this.templateKey(images);
    return this.lock(`engine-template:${wanted.key}`, async () => {
      let t = this.template(wanted.key);
      if (
        !t ||
        (await this.run("docker", ["volume", "inspect", t.volume])).code
      ) {
        phase(
          "Preparing the shared engine template",
          `${wanted.images.join(", ")} (once per image version)`,
        );
        t = await this.buildTemplate(wanted.key, wanted.images, wanted.bytes);
      }
      const result = await fn(t);
      // `fn` may have taken or added the ready copy.
      this.writeTemplate({
        ...(this.template(wanted.key) ?? t),
        lastUsedAt: new Date().toISOString(),
      });
      return result;
    });
  }
  private writeTemplate(t: EngineTemplate) {
    mkdirSync(dirname(this.templateFile(t.key)), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(this.templateFile(t.key), JSON.stringify(t), { mode: 0o600 });
  }
  // A template comes only from a fresh engine that loaded host images and
  // never ran project code, so it carries nothing from any project. It is
  // recorded only after the engine stopped cleanly.
  private async buildTemplate(key: string, images: string[], bytes: number) {
    const volume = `workbench-engine-template-${key}`,
      builder = `${volume}-builder`;
    await this.run("docker", ["rm", "-fv", builder]);
    await this.run("docker", ["volume", "rm", volume]);
    await this.ensureDiskSpace(bytes);
    try {
      await this.docker([
        "volume",
        "create",
        "--label",
        `workbench.engine-template=${this.installation()}`,
        volume,
      ]);
      await this.docker([
        "run",
        "-d",
        "--name",
        builder,
        "--label",
        `workbench.engine-template=${this.installation()}`,
        "--privileged",
        "--network",
        "none",
        "-e",
        "DOCKER_TLS_CERTDIR=",
        "--mount",
        `type=volume,src=${volume},dst=/var/lib/docker`,
        this.engineImage(),
        "dockerd",
        "--host=unix:///var/run/docker.sock",
        "--tls=false",
      ]);
      await this.engineReady(builder);
      await this.preload(builder, images, () => {});
      await this.docker(["stop", "--time", "60", builder]);
      await this.docker(["rm", builder]);
    } catch (error) {
      await this.run("docker", ["rm", "-fv", builder]);
      await this.run("docker", ["volume", "rm", volume]);
      throw error;
    }
    const now = new Date().toISOString();
    const t: EngineTemplate = {
      key,
      volume,
      engineImage: this.engineImage(),
      images,
      bytes,
      createdAt: now,
      lastUsedAt: now,
    };
    this.writeTemplate(t);
    return t;
  }
  // overlay2 layers hold whiteout devices and trusted.overlay xattrs, so the
  // copy needs MKNOD and SYS_ADMIN and must fail rather than drop an xattr.
  async cloneEngineData(from: string, to: string) {
    const name = `workbench-engine-copy-${hash(JSON.stringify([this.config.root, to])).slice(0, 24)}`;
    let complete = false;
    try {
      await this.docker([
        "run",
        "--name",
        name,
        "--label",
        `workbench.engine-copy=${this.installation()}`,
        "--label",
        `workbench.engine-copy-destination=${to}`,
        "--network",
        "none",
        "--user",
        "0:0",
        "--cap-drop=ALL",
        ...[
          "CHOWN",
          "DAC_OVERRIDE",
          "FOWNER",
          "FSETID",
          "MKNOD",
          "SETFCAP",
          "SYS_ADMIN",
        ].flatMap((cap) => ["--cap-add", cap]),
        "--security-opt=no-new-privileges",
        "--mount",
        `type=volume,src=${from},dst=/from,readonly`,
        "--mount",
        `type=volume,src=${to},dst=/to`,
        "--entrypoint",
        "sh",
        this.config.image,
        "-c",
        // Each engine gets its own identity.
        "cp -a --preserve=xattr /from/. /to/ && rm -f /to/engine-id",
      ]);
      complete = true;
    } finally {
      // A disconnected Docker client does not stop its container. Keep its
      // identity until cleanup so a replacement worker can reap it as well.
      await this.run("docker", ["rm", "-f", name], { timeout: 20_000 });
      if (!complete)
        await this.run("docker", ["volume", "rm", to], { timeout: 20_000 });
    }
  }
  async recoverEngineCopies() {
    const copies = await this.run(
      "docker",
      [
        "ps",
        "-a",
        "--filter",
        `label=workbench.engine-copy=${this.installation()}`,
        "--format",
        '{{.ID}} {{.Label "workbench.engine-copy-destination"}}',
      ],
      { timeout: 20_000 },
    );
    ensure(copies.code === 0, "Cannot inspect interrupted engine copies");
    for (const row of copies.stdout.trim().split("\n").filter(Boolean)) {
      const [id, destination] = row.trim().split(/\s+/);
      ensure(
        /^[a-f0-9]{12,64}$/.test(id) &&
          /^workbench-[a-zA-Z0-9_.-]+$/.test(destination || ""),
        "Invalid engine-copy metadata",
      );
      const removed = await this.run("docker", ["rm", "-f", id], {
        timeout: 20_000,
      });
      ensure(
        removed.code === 0 && !removed.timedOut,
        "Cannot stop an interrupted engine copy",
      );
      // Only disposable copied storage. Docker refuses removal if an engine
      // already adopted it, which preserves a successfully started session.
      await this.run("docker", ["volume", "rm", destination], {
        timeout: 20_000,
      });
    }
  }
  /** The volume holding a session engine's /var/lib/docker. */
  engineVolume(id: string) {
    return this.state(id)?.engineVolume ?? this.name(id, "engine-data");
  }
  // Ready copies taken over but not yet recorded in their session's state.
  private claimed = new Set<string>();
  // A copy taken over for state that has since been replaced, for example
  // by a configuration change, is given back instead of overwriting it.
  private async adopt(id: string, state: RuntimeState, adopted?: string) {
    if (!adopted) return;
    this.claimed.delete(adopted);
    if (this.state(id)?.generation !== state.generation) {
      await this.run("docker", ["volume", "rm", adopted]);
      return;
    }
    state.engineVolume = adopted;
    this.save(id, state);
  }
  // A new engine with preloaded images takes over the template's ready copy,
  // or copies the shared template instead of loading every image again.
  // Returns the name of a ready copy it took over.
  async provisionEngineData(
    id: string,
    definition: EnvironmentDefinition,
    phase: PreparePhase,
  ): Promise<string | undefined> {
    const images = engineOf(definition)?.preload ?? [];
    if (
      !images.length ||
      (await this.run("docker", ["volume", "inspect", this.engineVolume(id)]))
        .code === 0
    )
      return;
    const volume = this.name(id, "engine-data");
    try {
      return await this.withEngineTemplate(images, phase, async (t) => {
        if (
          t.spare &&
          (await this.run("docker", ["volume", "inspect", t.spare])).code === 0
        ) {
          this.claimed.add(t.spare);
          this.writeTemplate({ ...t, spare: undefined });
          phase("Using a ready engine copy", t.images.join(", "));
          return t.spare;
        }
        await this.ensureDiskSpace(t.bytes);
        phase("Copying the engine template", t.images.join(", "));
        await this.volume(volume, false, this.sessionLabels(id));
        await this.cloneEngineData(t.volume, volume);
        return undefined;
      });
    } catch (error) {
      await this.run("docker", ["volume", "rm", volume]);
      // Missing images and disk space stop preparation; anything else falls
      // back to copying the images into the started engine.
      if (error instanceof DomainError) throw error;
      phase(
        "Engine template unavailable; copying preloaded images directly",
        redact(String(error)).slice(-300),
      );
    }
  }
  /** Removes a session engine and its storage; the next start uses the template. */
  private async dropEngine(id: string) {
    await this.run("docker", ["rm", "-fv", this.name(id, "engine")]);
    for (const volume of new Set([
      this.engineVolume(id),
      this.name(id, "engine-data"),
    ]))
      await this.run("docker", ["volume", "rm", volume]);
  }
  /** Releases a sleeping session's engine storage, never a running engine's. */
  async releaseEngine(id: string) {
    return this.lock(id, async () => {
      // Only this installation's sessions; another installation may share Docker.
      const s = this.state(id);
      if (s?.status !== "sleeping") return false;
      const running = await this.run("docker", [
        "inspect",
        "--format",
        "{{.State.Running}}",
        this.name(id, "engine"),
      ]);
      if (running.code === 0 && running.stdout.trim() === "true") return false;
      await this.dropEngine(id);
      this.save(id, { ...s, engineVolume: undefined });
      return true;
    });
  }
  /**
   * Removes the dependency directories setup installed in a sleeping
   * session's checkout, so an archived session keeps only its source; setup
   * runs again when it wakes. Only whole directories Git ignores are removed,
   * and a session without a completed setup keeps everything.
   */
  async releaseDependencies(id: string) {
    return this.lock(id, async () => {
      const done = resolve(this.directory(id), "setup.done");
      if (this.state(id)?.status !== "sleeping" || !existsSync(done)) return [];
      const listed = await this.gitResult(id, [
        "ls-files",
        "-z",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
      ]);
      if (listed.code) return [];
      const repo = this.repo(id);
      const removable = listed.stdout.split("\0").filter((path) => {
        if (!path.endsWith("/")) return false;
        const target = resolve(repo, path);
        const inside = relative(repo, target);
        return (
          dependencyDirectories.includes(basename(target)) &&
          !!inside &&
          !inside.startsWith("..") &&
          lstatSync(target, { throwIfNoEntry: false })?.isDirectory()
        );
      });
      // Setup is due again even if removal is interrupted.
      rmSync(done, { force: true });
      for (const path of removable)
        await rm(resolve(repo, path), {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 200,
        });
      return removable;
    });
  }
  /**
   * Removes a sleeping archived session's containers, network, built image
   * and data: its data volumes, its engine's shared files and backing
   * services' data. Only data saved as the project's data outlives the
   * archive; restoring the session prepares it again from that data or its
   * seed.
   */
  async releaseArchive(id: string) {
    return this.lock(id, async () => {
      const s = this.state(id);
      if (s?.status !== "sleeping" || s.releasedArchive) return false;
      const running = await this.run("docker", [
        "inspect",
        "--format",
        "{{.State.Running}}",
        this.name(id),
      ]);
      if (running.code === 0 && running.stdout.trim() === "true") return false;
      for (const suffix of this.containers(s.definition))
        await this.run("docker", ["rm", "-fv", this.name(id, suffix)]);
      await this.run("docker", ["network", "rm", this.name(id, "network")]);
      if (s.definition.build)
        await this.run("docker", ["image", "rm", this.name(id, "image")]);
      // A volume Docker still refuses to remove is tried again next time.
      let complete = true;
      for (const volume of [
        ...dataVolumes(s.definition).map((name) => `data-${name}`),
        "engine-shared",
      ]) {
        const removed = await this.run("docker", [
          "volume",
          "rm",
          this.name(id, volume),
        ]);
        if (removed.code && !/no such volume/i.test(removed.stderr))
          complete = false;
      }
      if (complete) this.save(id, { ...s, releasedArchive: true });
      return complete;
    });
  }
  /**
   * Removes a sleeping archived session's runtime home and logs; preparing it
   * again creates them afresh. `busy` is checked before each removal.
   */
  async releaseArchivedFiles(id: string, busy: () => boolean) {
    return this.lock(id, async () => {
      const removed: string[] = [];
      if (this.state(id)?.status !== "sleeping") return removed;
      const running = await this.run("docker", [
        "inspect",
        "--format",
        "{{.State.Running}}",
        this.name(id),
      ]);
      if (running.code === 0 && running.stdout.trim() === "true")
        return removed;
      for (const folder of ["runtime-home", "logs"]) {
        const target = resolve(this.directory(id), folder);
        if (!existsSync(target) || busy()) continue;
        await rm(target, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 200,
        });
        removed.push(folder);
      }
      return removed;
    });
  }
  /**
   * Removes this installation's labelled containers, networks, volumes and
   * built images whose session no longer exists, and data volumes a
   * session's definition no longer declares. Docker refuses to remove a
   * volume any container still mounts.
   */
  async releaseOrphans() {
    const known = new Map(
      this.sessionStates().map(({ id, state }) => [id, state]),
    );
    const installation = `workbench.installation=${this.installation()}`;
    const list = async (args: string[]) => {
      const r = await this.run("docker", args);
      return r.code
        ? []
        : r.stdout
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => line.trim().split("\t"));
    };
    const labelled = '{{.Name}}\t{{.Label "workbench.session"}}';
    const removed: string[] = [];
    // Checked again just before removal: a session created since the
    // listing has its directory before any of its resources.
    const orphaned = (session?: string) =>
      !!session &&
      idSchema.safeParse(session).success &&
      !existsSync(this.directory(session));
    for (const [name, session] of await list([
      "ps",
      "--all",
      "--filter",
      `label=${installation}`,
      "--format",
      '{{.Names}}\t{{.Label "workbench.session"}}',
    ]))
      if (orphaned(session)) {
        await this.run("docker", ["rm", "-fv", name]);
        removed.push(name);
      }
    for (const [name, session] of await list([
      "network",
      "ls",
      "--filter",
      `label=${installation}`,
      "--format",
      labelled,
    ]))
      if (orphaned(session) && name === this.name(session, "network")) {
        await this.run("docker", ["network", "rm", name]);
        removed.push(name);
      }
    for (const [name] of await list([
      "image",
      "ls",
      "--filter",
      `label=${installation}`,
      "--format",
      "{{.Repository}}",
    ])) {
      const session = /^workbench-([a-zA-Z0-9-]+)-image$/.exec(name)?.[1];
      if (orphaned(session)) {
        await this.run("docker", ["image", "rm", name]);
        removed.push(name);
      }
    }
    // Data volumes predate the installation label; their names and session
    // label identify this installation's sessions.
    for (const [name, session, owner] of await list([
      "volume",
      "ls",
      "--filter",
      "label=workbench.session",
      "--format",
      `${labelled}\t{{.Label "workbench.installation"}}`,
    ])) {
      if (!session) continue;
      const stale = known.has(session)
        ? await this.lock(session, async () => {
            const definition = this.state(session)?.definition;
            return (
              !!definition &&
              name.startsWith(this.name(session, "data-")) &&
              !dataVolumes(definition).some(
                (volume) => name === this.name(session, `data-${volume}`),
              )
            );
          })
        : owner === this.installation() && orphaned(session);
      if (
        stale &&
        (await this.run("docker", ["volume", "rm", name])).code === 0
      )
        removed.push(name);
    }
    return removed;
  }
  /**
   * Removes dangling images, such as those a rebuilt agent or session image
   * replaced, unless a container still uses them. Only images this
   * installation built or the agent image's own builds are considered, along
   * with engine images and agent base images the workbench no longer uses.
   * With buildx installed, the default builder's cache is kept under 2 GB.
   */
  async pruneImages() {
    for (const label of [
      `workbench.installation=${this.installation()}`,
      agentRevisionLabel,
    ])
      await this.run("docker", [
        "image",
        "prune",
        "--force",
        "--filter",
        `label=${label}`,
      ]);
    if ((await this.run("docker", ["buildx", "version"])).code === 0)
      await this.run("docker", [
        "builder",
        "prune",
        "--force",
        "--keep-storage",
        "2GB",
      ]);
    // Docker refuses to remove a volume or image a container still uses, so
    // sessions whose engine still runs an earlier image keep it.
    const clis = await this.run("docker", [
      "volume",
      "ls",
      "--filter",
      "name=workbench-engine-cli-",
      "--format",
      `{{.Name}}\t{{.Label "${engineImageLabel}"}}`,
    ]);
    for (const line of clis.code ? [] : clis.stdout.split("\n")) {
      const [name, image] = line.trim().split("\t");
      if (
        !name?.startsWith("workbench-engine-cli-") ||
        name === this.engineCli() ||
        (await this.run("docker", ["volume", "rm", name])).code
      )
        continue;
      if (image && image !== this.engineImage())
        await this.run("docker", ["image", "rm", image]);
    }
  }
  /**
   * Removes archived projects' shared caches; restoring a project builds
   * them again. A cache a container still mounts stays until a later pass.
   */
  async releaseCaches(archivedProjects: Iterable<string>) {
    const archived = new Set(archivedProjects);
    const removed: string[] = [];
    if (!archived.size) return removed;
    const listed = await this.run("docker", [
      "volume",
      "ls",
      "--filter",
      "label=workbench.cache",
      "--format",
      '{{.Name}}\t{{.Label "workbench.cache"}}',
    ]);
    for (const line of listed.code ? [] : listed.stdout.split("\n")) {
      const [name, project] = line.trim().split("\t");
      if (
        project &&
        archived.has(project) &&
        name.startsWith(`workbench-cache-${project}-`) &&
        (await this.run("docker", ["volume", "rm", name])).code === 0
      )
        removed.push(name);
    }
    return removed;
  }
  /** This installation's sessions with their runtime state. */
  private sessionStates() {
    const sessions = resolve(this.config.root, "sessions");
    return (existsSync(sessions) ? readdirSync(sessions) : [])
      .filter((id) => idSchema.safeParse(id).success)
      .map((id) => ({ id, state: this.state(id) }));
  }
  private async volumeNames() {
    const r = await this.run("docker", ["volume", "ls", "--quiet"]);
    return r.code
      ? undefined
      : new Set(r.stdout.split("\n").map((name) => name.trim()));
  }
  private async sessionEngineCount() {
    const volumes = await this.volumeNames();
    return volumes
      ? this.sessionStates().filter(({ id }) =>
          volumes.has(this.engineVolume(id)),
        ).length
      : undefined;
  }
  /** Sleeping sessions whose engine storage still exists. */
  async releasableEngines() {
    const volumes = await this.volumeNames();
    if (!volumes) return [];
    return this.sessionStates()
      .filter(
        ({ id, state }) =>
          state?.status === "sleeping" &&
          (volumes.has(this.engineVolume(id)) ||
            volumes.has(this.name(id, "engine-data"))),
      )
      .map(({ id }) => id);
  }
  private templateBuild?: Promise<unknown>;
  private templateFailures = new Map<string, number>();
  /**
   * Keeps one template and one ready copy for each preload set environments
   * use, building them one at a time in the background, and removes
   * superseded, unused and partial ones. Engine storage is therefore bounded
   * by awake sessions plus two copies per preload set in use.
   */
  async maintainEngineTemplates(wanted: string[][]) {
    const families = new Map<string, string[]>();
    for (const images of wanted) {
      const sorted = [...new Set(images)].sort();
      if (sorted.length)
        families.set(JSON.stringify([this.engineImage(), sorted]), sorted);
    }
    const keep = new Set<string>(),
      unresolved = new Set<string>(),
      missing: { key: string; images: string[] }[] = [],
      spareless: { key: string; images: string[] }[] = [];
    for (const [family, images] of families)
      try {
        const { key } = await this.templateKey(images);
        keep.add(key);
        const failed = this.templateFailures.get(key) ?? 0;
        if (Date.now() - failed <= templateRetry) continue;
        const t = this.template(key);
        if (!t) missing.push({ key, images });
        else if (!t.spare) spareless.push({ key, images });
      } catch {
        unresolved.add(family);
      }
    const busy = (key: string) => this.locks.has(`engine-template:${key}`);
    const recorded = this.templates();
    for (const t of recorded) {
      const family = JSON.stringify([t.engineImage, t.images]);
      if (keep.has(t.key) || unresolved.has(family) || busy(t.key)) continue;
      // A rebuilt image supersedes its template at once; a template no
      // environment uses is kept a while for sessions that are restored.
      if (
        !families.has(family) &&
        Date.now() - Date.parse(t.lastUsedAt) < templateGrace
      )
        continue;
      await this.lock(`engine-template:${t.key}`, async () => {
        const current = this.template(t.key) ?? t;
        rmSync(this.templateFile(t.key), { force: true });
        await this.run("docker", ["volume", "rm", t.volume]);
        if (current.spare)
          await this.run("docker", ["volume", "rm", current.spare]);
      });
    }
    // Volumes of builds and copies that never completed, such as after a
    // crash, and ready copies no template or session refers to any more.
    const used = new Set([
      ...this.templates().flatMap((t) => (t.spare ? [t.spare] : [])),
      ...this.sessionStates().flatMap(({ state }) =>
        state?.engineVolume ? [state.engineVolume] : [],
      ),
      ...this.claimed,
    ]);
    for (const label of ["engine-template", "engine-spare"]) {
      const volumes = await this.run("docker", [
        "volume",
        "ls",
        "--quiet",
        "--filter",
        `label=workbench.${label}=${this.installation()}`,
      ]);
      for (const volume of volumes.code ? [] : volumes.stdout.split("\n")) {
        const name = volume.trim();
        const template = /^workbench-engine-template-([0-9a-f]{24})$/.exec(
          name,
        )?.[1];
        const spare =
          /^workbench-engine-spare-([0-9a-f]{24})-[0-9a-f]{8}$/.exec(name)?.[1];
        if (
          (template && !this.template(template) && !busy(template)) ||
          (spare && !used.has(name) && !busy(spare))
        )
          await this.run("docker", ["volume", "rm", name]);
      }
    }
    if (this.templateBuild) return;
    const build = missing[0],
      refill = spareless[0];
    if (build)
      this.templateBuild = this.withEngineTemplate(
        build.images,
        () => {},
        async () => {},
      ).catch(() => this.templateFailures.set(build.key, Date.now()));
    else if (refill)
      this.templateBuild = this.withEngineTemplate(
        refill.images,
        () => {},
        (t) => this.copySpare(t),
      ).catch(() => this.templateFailures.set(refill.key, Date.now()));
    this.templateBuild?.finally(() => (this.templateBuild = undefined));
  }
  /** Copies the template ahead of time, so the next new engine need not wait. */
  private async copySpare(t: EngineTemplate) {
    if (t.spare) return;
    await this.ensureDiskSpace(t.bytes);
    const spare = `workbench-engine-spare-${t.key}-${randomUUID().slice(0, 8)}`;
    await this.volume(spare, false, [
      `workbench.engine-spare=${this.installation()}`,
    ]);
    try {
      await this.cloneEngineData(t.volume, spare);
    } catch (error) {
      await this.run("docker", ["volume", "rm", spare]);
      throw error;
    }
    this.writeTemplate({ ...t, spare });
  }
  /** CPU and memory of session containers and the host, for diagnostics. */
  async resourceReport(): Promise<ResourceReport> {
    const listed = await this.run("docker", [
      "ps",
      "--no-trunc",
      "--filter",
      "label=workbench.session",
      "--format",
      '{{.ID}}\t{{.Names}}\t{{.Label "workbench.session"}}\t{{.Label "workbench.role"}}',
    ]);
    const ids = listed.code
      ? []
      : listed.stdout
          .split("\n")
          .map((line) => line.split("\t")[0]?.trim())
          .filter((id): id is string => !!id && /^[0-9a-f]{12,64}$/.test(id));
    // A container that exits between listing and sampling is skipped.
    const stats = ids.length
      ? await this.run("docker", [
          "stats",
          "--no-stream",
          "--no-trunc",
          "--format",
          "{{json .}}",
          ...ids,
        ])
      : { code: 0, stdout: "" };
    return {
      checkedAt: new Date().toISOString(),
      host: hostResources(),
      sessions: sessionResources(listed.stdout, stats.stdout),
    };
  }
  /** Bounded storage figures for diagnostics. */
  async storageReport() {
    const df = await this.run("docker", [
      "system",
      "df",
      "--format",
      "{{json .}}",
    ]);
    const docker = df.code
      ? undefined
      : df.stdout
          .split("\n")
          .filter((line) => line.trim().startsWith("{"))
          .map((line) => {
            const x = JSON.parse(line);
            return {
              type: String(x.Type),
              count: Number(x.TotalCount),
              size: String(x.Size),
              reclaimable: String(x.Reclaimable),
            };
          });
    return {
      checkedAt: new Date().toISOString(),
      freeBytes: await this.freeSpace(),
      docker,
      sessionEngines: await this.sessionEngineCount(),
      templates: this.templates().map((t) => ({
        images: t.images,
        bytes: t.bytes,
        createdAt: t.createdAt,
        lastUsedAt: t.lastUsedAt,
        readyCopy: !!t.spare,
      })),
      buildingTemplate: !!this.templateBuild,
    };
  }
  // A session needs its checkout; it does not need a working preview. Once the
  // repository is in place, setup/start/service failures are reported so the
  // agent can repair the environment instead of the turn being blocked.
  async prepareChecked(
    target: { session: Session; environment: Environment; project: Project },
    source?: SourceTransport,
    phase?: PreparePhase,
    options?: { fullPreviewWait?: boolean; deferPreview?: boolean },
  ): Promise<{ state: RuntimeState; error?: string }> {
    try {
      return {
        state: await this.prepare(
          target.session,
          target.environment,
          target.project,
          source,
          phase,
          options,
        ),
      };
    } catch (error) {
      const state = this.state(target.session.id);
      if (!state?.baseRevision) throw error;
      state.status = "failed";
      this.save(target.session.id, state);
      return { state, error: redact(String(error)).slice(-5000) };
    }
  }
  /** Manual control needs a runtime even after a checkout-only turn. Keep an
   * existing shell usable when setup failed, so the owner can repair it. */
  async prepareManual(
    target: { session: Session; environment: Environment; project: Project },
    source?: SourceTransport,
  ): Promise<{ state: RuntimeState; error?: string }> {
    const state = this.state(target.session.id);
    if (state?.baseRevision) {
      const alive = await this.run("docker", [
        "inspect",
        "--format",
        "{{.State.Running}}",
        this.name(target.session.id),
      ]);
      if (!alive.code && alive.stdout.trim() === "true")
        return { state, error: target.environment.error };
    }
    return this.prepareChecked(target, source, undefined, {
      deferPreview: true,
    });
  }
  async startPreview(id: string, start: string) {
    const check = await this.run("docker", [
      "exec",
      this.name(id),
      "python3",
      "-c",
      "import os; p='/session-logs/preview.pid'; pid=int(open(p).read()) if os.path.isfile(p) else 0; os.kill(pid,0) if pid>1 else exit(1)",
    ]);
    if (check.code === 0) return;
    // A stale pid would read as an exited preview until the new one is written.
    rmSync(resolve(this.directory(id), "logs", "preview.pid"), { force: true });
    const script =
      "import os,subprocess\nlog=open('/session-logs/preview.log','a')\np=subprocess.Popen(" +
      JSON.stringify(start) +
      ",shell=True,stdout=log,stderr=log,start_new_session=True)\nopen('/session-logs/preview.pid','w').write(str(p.pid))\ncode=p.wait()\nlog.write('\\nPreview process exited with code '+str(code)+'\\n');log.flush()";
    await this.docker([
      "exec",
      "-d",
      this.name(id),
      "python3",
      "-u",
      "-c",
      script,
    ]);
  }
  /**
   * Waits for every preview port while the start command's process group runs,
   * so a cold build is not cut off; an exited process or a listener that only
   * the container itself can reach fails at once.
   */
  async awaitPreview(
    id: string,
    services: { port: number; target: string }[],
    timeout = this.previewWait.start,
    signal?: AbortSignal,
  ) {
    const deadline = Date.now() + timeout;
    const controller = new AbortController();
    const polling = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const failure = async (reason: string, timedOut = false) => {
      const log = (await this.logs(id)).find((l) => l.name === "preview.log");
      const message = `${reason} ${log?.content.slice(-3000) || "Inspect the start command."}`;
      return timedOut ? new PreviewTimeout(message) : new Error(message);
    };
    const checks = services.map(async (service) => {
      for (;;) {
        polling.throwIfAborted();
        try {
          const response = await fetch(service.target, {
            signal: AbortSignal.any([polling, AbortSignal.timeout(1000)]),
            redirect: "manual",
          });
          await response.body?.cancel();
          return;
        } catch {
          /* Docker's published socket can open before the app starts. */
        }
        polling.throwIfAborted();
        // A pid file not yet written means the start command is still launching.
        const running = await this.run("docker", [
          "exec",
          this.name(id),
          "python3",
          "-c",
          previewProbe,
          String(service.port),
        ]);
        polling.throwIfAborted();
        if (running.code === loopbackOnly)
          throw await failure(
            `Preview port ${service.port} listens only on loopback inside the container, so the preview cannot reach it. Make the start command listen on 0.0.0.0:${service.port}.`,
          );
        if (running.code !== 0)
          throw await failure(
            `Preview process exited before port ${service.port} opened.`,
          );
        if (Date.now() > deadline)
          throw await failure(
            `Preview port ${service.port} did not open within ${Math.round(timeout / 1000)} seconds.`,
            true,
          );
        await delay(500, undefined, { signal: polling });
      }
    });
    try {
      await Promise.all(checks);
    } catch (error) {
      // A failed port must not leave siblings polling after their owner returns.
      // Drain them before publishing failure or removing the background check,
      // and retain the first causal error instead of a sibling's cancellation.
      controller.abort();
      await Promise.allSettled(checks);
      throw error;
    }
  }
  async stopPreview(id: string) {
    await this.run("docker", [
      "exec",
      this.name(id),
      "python3",
      "-c",
      "import os,signal,time; p='/session-logs/preview.pid'; pid=int(open(p).read()) if os.path.isfile(p) else 0\nif pid>1:\n try: os.killpg(pid,signal.SIGTERM)\n except ProcessLookupError: pass\n for _ in range(100):\n  try: os.killpg(pid,0)\n  except ProcessLookupError: break\n  time.sleep(0.05)\n else:\n  try: os.killpg(pid,signal.SIGKILL)\n  except ProcessLookupError: pass",
    ]);
    rmSync(resolve(this.directory(id), "logs", "preview.pid"), { force: true });
  }
  async refreshPreview(id: string, force = false) {
    return this.lock(id, async () => {
      const state = this.state(id);
      ensure(
        state?.status === "ready",
        "Prepare the environment before refreshing its preview",
      );
      this.cancelPreviewCheck(id);
      // A runtime stopped or removed outside the workbench, for example by a
      // Docker restart or prune, is asleep; preparation recreates it.
      const alive = await this.run("docker", [
        "inspect",
        "--format",
        "{{.State.Running}}",
        this.name(id),
      ]);
      if (alive.code || alive.stdout.trim() !== "true")
        return this.save(id, { ...state, status: "sleeping", services: [] });
      ensure(
        !(await this.merging(id)),
        "Resolve merge conflicts before rebuilding the preview",
        409,
      );
      await this.stageAll(id);
      const tree = await this.git(id, ["write-tree"]);
      if (!force && state.previewTree === tree) {
        this.resumePreviewCheck(id);
        return state;
      }
      if (state.definition.refresh) {
        const result = await this.exec(id, state.definition.refresh);
        writeFileSync(
          resolve(this.directory(id), "logs", "refresh.log"),
          result.output,
        );
        // The preview still serves the previous build: the next preparation
        // must rebuild instead of reporting the environment ready.
        if (result.code) this.save(id, { ...state, status: "failed" });
        ensure(
          result.code === 0,
          `Preview rebuild failed:\n${result.output.slice(-3000)}`,
        );
        try {
          await this.stopPreview(id);
          await this.startPreview(id, state.definition.start);
          await this.awaitPreview(id, state.services);
        } catch (error) {
          this.save(id, { ...state, status: "failed" });
          throw error;
        }
      }
      const updated = this.save(id, {
        ...state,
        previewTree: tree,
        previewRevision: String(Date.now()),
        preview: state.definition.refresh
          ? {
              status: state.services.length ? "ready" : "none",
              attempt: randomUUID(),
            }
          : state.preview,
      });
      // Saving an edit for a watcher does not prove its HTTP port has opened.
      this.resumePreviewCheck(id);
      return updated;
    });
  }
  /**
   * A fresh clone of the session's Git at `revision`. The revisions earlier
   * rounds judged (`earlier`) are fetched too, since a restored checkpoint
   * can leave them unreachable from every ref; one that is gone is skipped.
   * `compared` says whether the last of them could be fetched.
   */
  async reviewSnapshot(
    id: string,
    directory: string,
    revision: string,
    earlier: readonly string[] = [],
  ) {
    const repo = resolve(directory, "review-repo"),
      git = resolve(directory, "review-git");
    // A retried review may target a newer revision, so always start from a fresh clone and an empty tree.
    await rm(repo, { recursive: true, force: true });
    await rm(git, { recursive: true, force: true });
    mkdirSync(repo, { recursive: true, mode: 0o755 });
    mkdirSync(resolve(repo, ".git"), { recursive: true });
    const r = await this.run("git", [
      "-c",
      "core.hooksPath=/dev/null",
      "clone",
      "--bare",
      "--no-local",
      resolve(this.directory(id), "git"),
      git,
    ]);
    ensure(r.code === 0, redact(r.stderr));
    // Without the last round's revision the repair can't be told apart.
    let compared = true;
    for (const sha of earlier)
      if (/^[0-9a-f]{40,64}$/.test(sha))
        compared =
          (
            await this.run("git", [
              "-c",
              "core.hooksPath=/dev/null",
              "--git-dir",
              git,
              "fetch",
              "--quiet",
              "--no-tags",
              resolve(this.directory(id), "git"),
              sha,
            ])
          ).code === 0;
    writeFileSync(
      resolve(git, "config"),
      "[core]\n repositoryformatversion = 0\n bare = false\n",
    );
    const checkout = await this.run("git", [
      "--git-dir",
      git,
      "--work-tree",
      repo,
      "-c",
      "core.hooksPath=/dev/null",
      "checkout",
      "-f",
      revision,
      "--",
      ".",
    ]);
    ensure(checkout.code === 0, redact(checkout.stderr));
    return { repo, git, compared };
  }
  /** Container suffixes, the engine first: it lives in the runtime's network. */
  containers(definition: EnvironmentDefinition) {
    return [
      ...(engineOf(definition) ? ["engine"] : []),
      "runtime",
      ...definition.services.map((x) => x.name),
    ];
  }
  async configure(id: string, definition: EnvironmentDefinition) {
    definition = definitionSchema.parse(definition);
    return this.lock(id, async () => {
      const state = this.state(id);
      ensure(state, "Prepare the environment before configuring it");
      this.cancelPreviewCheck(id);
      const topology = (d: EnvironmentDefinition) =>
        JSON.stringify({
          image: d.image,
          build: d.build,
          ports: d.ports,
          services: d.services,
          variables: d.variables,
          volumes: d.volumes ?? [],
          caches: d.caches ?? [],
          engine: engineOf(d) ?? null,
        });
      if (topology(state.definition) !== topology(definition)) {
        for (const suffix of this.containers(state.definition))
          await this.run("docker", ["rm", "-fv", this.name(id, suffix)]);
        // Data volumes the new definition no longer declares go with them.
        const declared = dataVolumes(definition);
        for (const name of dataVolumes(state.definition))
          if (!declared.includes(name))
            await this.run("docker", [
              "volume",
              "rm",
              this.name(id, `data-${name}`),
            ]);
        // Different preloads start from their own template.
        if (
          JSON.stringify(engineOf(state.definition)) !==
          JSON.stringify(engineOf(definition))
        ) {
          await this.dropEngine(id);
          state.engineVolume = undefined;
        }
        state.status = "sleeping";
        state.services = [];
        state.generation++;
      } else if (
        state.definition.start !== definition.start ||
        state.definition.setup !== definition.setup ||
        state.definition.refresh !== definition.refresh ||
        state.definition.refreshOnPrepare !== definition.refreshOnPrepare ||
        JSON.stringify(state.definition.setupCache) !==
          JSON.stringify(definition.setupCache) ||
        state.preview?.status === "starting"
      ) {
        await this.stopPreview(id);
        state.status = "sleeping";
      }
      if (
        state.definition.setup !== definition.setup ||
        topology(state.definition) !== topology(definition) ||
        JSON.stringify(state.definition.setupCache) !==
          JSON.stringify(definition.setupCache)
      )
        rmSync(resolve(this.directory(id), "setup.done"), { force: true });
      if (state.definition.setup !== definition.setup)
        state.status = "sleeping";
      return this.save(id, {
        ...state,
        definition,
        preview:
          state.status === "sleeping" ? { status: "none" } : state.preview,
      });
    });
  }
  safePath(id: string, path: string, directory = false) {
    ensure(
      path.length <= 1000 &&
        !path.includes("\0") &&
        !path.startsWith("/") &&
        !path.split(/[\\/]/).some((p) => p === ".." || p === ".git"),
      "Invalid session path",
      403,
    );
    const root = realpathSync(this.repo(id));
    const target = resolve(root, path || ".");
    ensure(
      target === root || target.startsWith(root + sep),
      "Path escapes session",
      403,
    );
    let current = root;
    for (const part of relative(root, target).split(sep).filter(Boolean)) {
      current = resolve(current, part);
      if (existsSync(current) || this.isLink(current)) {
        const st = lstatSync(current);
        ensure(
          !st.isSymbolicLink(),
          "Symbolic links are not writable session paths",
          403,
        );
        if (current !== target) ensure(st.isDirectory(), "Invalid path", 403);
      }
    }
    if (existsSync(target)) {
      const st = lstatSync(target);
      ensure(
        directory ? st.isDirectory() : st.isFile(),
        "Expected a regular session file",
        400,
      );
    }
    return target;
  }
  private isLink(path: string) {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  }
  async files(id: string, includeIgnored = false) {
    if (!includeIgnored) {
      const paths = (
        await this.git(id, [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
        ])
      )
        .split("\0")
        .filter(Boolean);
      return [...new Set(paths)]
        .filter((path) => {
          try {
            const info = lstatSync(this.safePath(id, path));
            return info.isFile() && info.nlink === 1;
          } catch {
            return false;
          }
        })
        .sort()
        .slice(0, 3000);
    }
    const root = this.repo(id);
    const files: string[] = [];
    const visit = (path: string) => {
      if (files.length >= 3000) return;
      for (const e of readdirSync(path, { withFileTypes: true })) {
        if (
          [".git", "node_modules", ".cache", ".venv", "dist"].includes(
            e.name,
          ) ||
          e.isSymbolicLink()
        )
          continue;
        const full = resolve(path, e.name);
        if (e.isDirectory()) visit(full);
        else if (e.isFile())
          files.push(relative(root, full).split(sep).join("/"));
        if (files.length >= 3000) break;
      }
    };
    visit(root);
    return files.sort();
  }
  async read(id: string, path: string) {
    idSchema.parse(id);
    return sessionFile(this.repo(id), path, undefined, this.fileHelper(id));
  }
  async write(id: string, path: string, content: string, version: string) {
    return this.lock(id, async () =>
      sessionFile(
        this.repo(id),
        path,
        { content, version },
        this.fileHelper(id),
      ),
    );
  }
  /** Windows has no openat, so its file helper runs in a Linux container. */
  private fileHelper(id: string) {
    return process.platform === "win32"
      ? { image: this.config.image, user: runtimeUser, runtime: this.name(id) }
      : undefined;
  }
  codeFiles(
    id: string,
    query: import("./protocol.ts").CodeQuery,
    extra: {
      files?: string[];
      position?: { path?: string; line?: number };
    } = {},
  ) {
    return sessionCode(
      this.repo(id),
      { ...query, ...extra },
      this.fileHelper(id),
    );
  }
  async checkpoint(id: string, label: string, message?: string) {
    return this.lock(id, () => this.checkpointLocked(id, label, message));
  }
  /** `checkpoint` for callers already holding the session lock. */
  private async checkpointLocked(id: string, label: string, message?: string) {
    const merging = await this.mergeHead(id);
    if ((await this.mergeConflicts(id)).length)
      return {
        revision: await this.git(id, ["rev-parse", "HEAD"]),
        label: "Merge conflicts awaiting resolution",
        baseRevision: this.state(id)?.baseRevision,
      };
    await this.stageAll(id);
    const paths = (
      await this.git(id, ["diff", "--cached", "--name-only", "-z"])
    )
      .split("\0")
      .filter(Boolean);
    // A new commit is labelled by what changed; otherwise the caller's label
    // describes the moment, such as the start of the session.
    if (paths.length || merging) {
      label = (
        message ||
        (paths.length === 1
          ? `Update ${paths[0]}`
          : `Update ${paths.length} files`)
      )
        .replace(/[\r\n]/g, " ")
        .slice(0, 120);
      await this.git(id, ["commit", "-m", label]);
    }
    const revision = await this.git(id, ["rev-parse", "HEAD"]);
    const state = this.state(id)!;
    this.save(id, { ...state, revision });
    return { revision, label, baseRevision: state.baseRevision };
  }
  /**
   * A merge awaiting resolution: MERGE_HEAD, or unmerged index entries
   * without it (a rewritten-main replay's conflicts). Staging everything
   * then would record conflict markers as resolved.
   */
  async merging(id: string) {
    return (
      !!(await this.mergeHead(id)) || (await this.mergeConflicts(id)).length > 0
    );
  }
  async revision(id: string) {
    if (await this.merging(id)) return undefined;
    await this.stageAll(id);
    const tree = await this.git(id, ["write-tree"]);
    const head = await this.git(id, ["rev-parse", "HEAD^{tree}"]);
    return tree === head
      ? await this.git(id, ["rev-parse", "HEAD"])
      : undefined;
  }
  /**
   * `git add --all` for host-side snapshots, without looking inside nested
   * repositories: Git checks a dirty gitlink by running status in it, which
   * would run its session-controlled config (clean filters) on the host.
   * Recorded gitlinks are left out of the add and updated to their nested
   * HEAD, read from its files without running Git in it.
   */
  private async stageAll(id: string) {
    const links = [
      ...new Set(
        (await this.git(id, ["ls-files", "--stage", "-z"]))
          .split("\0")
          .filter((e) => e.startsWith("160000 "))
          .map((e) => e.slice(e.indexOf("\t") + 1)),
      ),
    ];
    await this.git(id, [
      "add",
      "--all",
      "--",
      ".",
      ...links.map((p) => `:(exclude,literal)${p}`),
    ]);
    for (const path of links) {
      const where = resolve(this.repo(id), path);
      const nested = resolve(where, ".git");
      if (!existsSync(where)) {
        await this.git(id, ["update-index", "--force-remove", "--", path]);
        continue;
      }
      if (!existsSync(nested)) {
        // No longer a nested repository: its files are staged as usual.
        await this.git(id, ["--literal-pathspecs", "add", "--all", "--", path]);
        continue;
      }
      // Read from files only: any Git command in the nested repository
      // could run its session-controlled config, such as a partial clone's
      // lazy fetch through remote.origin.uploadpack.
      const revision = nestedHead(nested);
      if (revision)
        await this.git(id, [
          "update-index",
          "--cacheinfo",
          `160000,${revision},${path}`,
        ]);
    }
  }
  async mergeHead(id: string): Promise<string | undefined> {
    const path = resolve(this.directory(id), "git", "MERGE_HEAD");
    return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
  }
  async mergeConflicts(id: string) {
    return (
      await this.git(id, [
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
  /**
   * A main integration's merge of `revision`. An update to main that
   * following started and hasn't landed (its runtime record matches the
   * checkout) comes first: while its conflicts remain they are returned, and
   * `revision` waits; once they are resolved it lands as its own checkpoint
   * (`landed`) and `revision` is merged after it. A merge the integration
   * itself started continues.
   */
  async mergeMain(id: string, revision: string, branch = "main") {
    ensure(/^[a-f0-9]{40,64}$/.test(revision), "Invalid main revision");
    return this.lock(id, async () => {
      const update = await this.pendingFollowLocked(id);
      if (!update) return this.mergeLocked(id, revision);
      const conflicts = await this.unmerged(id);
      if (conflicts.length)
        return { mainRevision: revision, conflicts, update };
      // A replay cut short before it applied the session's changes is
      // recovered by the next safe point (recoveryFollow), never landed.
      ensure(
        update.kind === "merge" ||
          this.state(id)?.baseRevision === update.mainRevision,
        "An interrupted update to main must be recovered before integrating",
        409,
      );
      const landed = await this.landUpdate(id, branch, update, []);
      return { ...(await this.mergeLocked(id, revision)), landed };
    });
  }
  /**
   * The update to main pending in the checkout that following started (its
   * runtime record, follow.update.json), not a main integration's own merge:
   * a merge whose MERGE_HEAD is the update's main, or a replay on the
   * rewritten main it reset to.
   */
  async pendingFollow(id: string) {
    return this.lock(id, () => this.pendingFollowLocked(id));
  }
  private async pendingFollowLocked(id: string) {
    const u = this.savedUpdate(id);
    if (!u) return;
    const pending = await this.mergeHead(id);
    if (u.kind === "merge") return pending === u.mainRevision ? u : undefined;
    if (pending) return;
    const head = await this.git(id, ["rev-parse", "HEAD"]);
    return head === u.mainRevision ? u : undefined;
  }
  private async mergeLocked(id: string, revision: string) {
    const pending = await this.mergeHead(id);
    if (pending)
      return {
        mainRevision: pending,
        conflicts: await this.mergeConflicts(id),
      };
    // A rewritten-main replay awaiting resolution (no MERGE_HEAD): its
    // conflicts are resolved first, on the main it reset to (HEAD); the
    // merge of `revision` follows once they are.
    const replay = await this.mergeConflicts(id);
    if (replay.length) {
      const head = await this.git(id, ["rev-parse", "HEAD"]);
      const state = this.state(id)!;
      if (state.baseRevision !== head)
        this.save(id, { ...state, baseRevision: head });
      return { mainRevision: head, conflicts: replay };
    }
    ensure(
      await this.revision(id),
      "Checkpoint changes before integrating main",
      409,
    );
    const result = await this.gitResult(id, [
      "-c",
      "commit.gpgSign=false",
      "merge",
      "--no-ff",
      "--no-commit",
      revision,
    ]);
    const conflicts = await this.mergeConflicts(id);
    if (result.code !== 0 && !conflicts.length) {
      // A failure without conflicts leaves nothing half-merged behind.
      if (await this.mergeHead(id))
        await this.gitResult(id, ["merge", "--abort"]);
      throw new Error(redact(result.stderr || result.stdout));
    }
    return { mainRevision: revision, conflicts };
  }
  /** Whether merging `revision` into HEAD would conflict, without touching the checkout. */
  async probeMerge(id: string, revision: string) {
    const r = await this.gitResult(id, [
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "HEAD",
      revision,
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
  private async ancestor(id: string, ancestor: string, descendant: string) {
    return (
      (
        await this.gitResult(id, [
          "merge-base",
          "--is-ancestor",
          ancestor,
          descendant,
        ])
      ).code === 0
    );
  }
  /** Paths with unmerged entries, also after a rebase that left conflicts. */
  private async unmerged(id: string) {
    return this.mergeConflicts(id);
  }
  /**
   * Moves the session onto the default branch's commit `main`, under the
   * session lock held once (it is not reentrant). The pure gitPlan decides
   * how from the facts read here. Nothing is pushed or delivered. Each move
   * is checkpointed so it can be undone; earlier history stays reachable
   * under refs/workbench/followed/*.
   */
  async follow(
    id: string,
    input: {
      main: string;
      branch: string;
      conflicts: "resolve" | "defer";
      /** Called with the plan before the checkout changes, to save the turn's intent. */
      intent?: (
        plan: GitPlan,
        before: string,
        base: string,
      ) => Promise<unknown>;
      /**
       * The update this turn saved before an interruption (status merging):
       * a half-applied one is rolled back to its `before` head and base
       * first, so the fresh plan below starts from the session's own work.
       */
      resume?: FollowUpdate;
      /** Only finish a pending update; never start one (a draft PR's resolving step). */
      only?: "continue";
    },
  ): Promise<FollowResult> {
    ensure(/^[a-f0-9]{40,64}$/.test(input.main), "Invalid main revision");
    return this.lock(id, async () => {
      // An update an interruption cut short still invalidates setup.
      await this.settleUpdate(id);
      try {
        const result = await this.followLocked(id, {
          ...input,
          // The runtime's own record of an update an interruption cut
          // short, whichever execution started it.
          resume: this.savedUpdate(id) ?? input.resume,
        });
        if (!result.pending) this.forgetUpdate(id);
        return result;
      } finally {
        await this.settleUpdate(id);
      }
    });
  }
  private async followLocked(
    id: string,
    input: Parameters<Runtime["follow"]>[1],
  ): Promise<FollowResult> {
    {
      ensure(this.state(id)?.baseRevision, "The session has no checkout yet");
      const checkpoints: FollowResult["checkpoints"] = [];
      let pendingHead = await this.mergeHead(id);
      let pendingConflicts = await this.unmerged(id);
      const resumed = input.resume
        ? await this.resumeUpdate(
            id,
            input.resume,
            !!pendingHead || pendingConflicts.length > 0,
          )
        : undefined;
      if (resumed?.landed) {
        const u = input.resume!;
        const commits =
          u.kind === "merge"
            ? await this.count(id, u.oldBase, u.mainRevision)
            : 0;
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
        pendingHead = await this.mergeHead(id);
        pendingConflicts = await this.unmerged(id);
      }
      const state = this.state(id)!;
      const M = input.main;
      const base = state.baseRevision!;
      // A rebase whose replay finished before the interruption lands now.
      const pending =
        !!pendingHead || pendingConflicts.length > 0 || !!resumed?.replayed;
      if (!pending && !(await this.revision(id)))
        checkpoints.push(
          await this.checkpointLocked(id, "Before updating to main"),
        );
      const head = await this.git(id, ["rev-parse", "HEAD"]);
      const [headTree, baseTree] = (
        await this.git(id, ["rev-parse", `${head}^{tree}`, `${base}^{tree}`])
      ).split("\n");
      const facts: GitFacts = {
        pendingMerge: pending,
        mainContained: await this.ancestor(id, M, head),
        headIsAncestor: await this.ancestor(id, head, M),
        baseIsAncestor: await this.ancestor(id, base, M),
        ownChanges: headTree !== baseTree,
        conflicts: input.conflicts,
      };
      let plan = gitPlan(facts);
      let probed: string[] = [];
      if (plan === "probe") {
        const probe = await this.probeMerge(id, M);
        probed = probe.conflicts;
        plan = gitPlan({ ...facts, mergeClean: probe.clean });
      }
      const commits = facts.baseIsAncestor
        ? Number(await this.git(id, ["rev-list", "--count", `${base}..${M}`]))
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
        const revision = await this.git(id, ["rev-parse", "HEAD"]);
        this.save(id, { ...this.state(id)!, revision, baseRevision: M });
        if (moved) {
          await this.invalidateSetup(id, head);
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
        this.git(id, [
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
            input.resume &&
            input.resume.mainRevision === target &&
            input.resume;
          const pendingUpdate: FollowUpdate = {
            kind: pendingHead ? "merge" : "rebase",
            mainRevision: target,
            before: own ? own.before : head,
            oldBase: own ? own.oldBase : base,
          };
          if (!pendingHead && base !== target) {
            this.save(id, { ...this.state(id)!, baseRevision: target });
          }
          if (pendingConflicts.length)
            return result("conflicted", {
              to: pendingUpdate.mainRevision,
              conflicts: pendingConflicts,
              pending: pendingUpdate,
              ...(!pendingHead && { rebasing: true }),
            });
          // Every conflict was resolved: the pending update lands now.
          const landed = await this.landUpdate(
            id,
            input.branch,
            pendingUpdate,
            [],
          );
          checkpoints.push(landed);
          return result("current", {
            from: pendingUpdate.oldBase,
            to: pendingUpdate.mainRevision,
            commits: landed.update.commits,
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
      this.markUpdate(id, head);
      if (plan === "merge" || plan === "rebase")
        this.saveUpdate(id, {
          kind: plan,
          mainRevision: M,
          before: head,
          oldBase: base,
        });
      if (plan === "fast-forward") {
        await this.git(id, ["merge", "--ff-only", M]);
        await landed(true);
        return result("current", { moved: true });
      }
      if (plan === "reset") {
        await keep();
        await this.git(id, ["reset", "--keep", M]);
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
        const { conflicts } = await this.mergeLocked(id, M);
        if (conflicts.length) {
          // The files on disk moved even though the merge waits.
          await this.invalidateSetup(id, head);
          return result("conflicted", {
            conflicts,
            pending: pendingUpdate("merge"),
          });
        }
        await this.git(id, [
          "-c",
          "commit.gpgSign=false",
          "commit",
          "-m",
          label,
        ]);
        await landed(true);
        return result("current", { moved: true });
      }
      // rebase: main was rewritten under the session's own changes, which
      // are reapplied on top of the new main.
      // The session's net change as one commit on its old base, replayed on
      // the new main with Git's three-way merge (old base as merge base).
      const squash = await this.git(id, [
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
      await this.git(id, ["reset", "--hard", M]);
      const applied = await this.gitResult(id, [
        "cherry-pick",
        "--no-commit",
        squash,
      ]);
      const conflicts = await this.unmerged(id);
      if (applied.code !== 0 && !conflicts.length) {
        await this.gitResult(id, ["cherry-pick", "--abort"]);
        await this.git(id, ["reset", "--hard", head]);
        throw new Error(
          redact(
            applied.stderr || "The session's changes could not be reapplied",
          ),
        );
      }
      const rebased = rebaseLabel(input.branch, M);
      this.save(id, { ...this.state(id)!, baseRevision: M });
      await this.invalidateSetup(id, head);
      if (conflicts.length)
        return result("conflicted", {
          conflicts,
          rebasing: true,
          pending: pendingUpdate("rebase"),
        });
      await this.commitUpdate(id, rebased);
      const revision = await this.git(id, ["rev-parse", "HEAD"]);
      this.save(id, { ...this.state(id)!, revision, baseRevision: M });
      checkpoints.push({
        revision,
        label: rebased,
        baseRevision: M,
        update: update("after"),
      });
      return result("current", { moved: true });
    }
  }
  /**
   * The base the agent last knew, for a repository whose application record
   * has no baseline yet (upstream.reportedRevision). Following main records it
   * before anything moves the checkout, so an update interrupted before its
   * report reached the application is still described from there.
   */
  followBaseline(id: string, sourceId: string): string | undefined {
    const file = resolve(this.directory(id), "follow.baseline.json");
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
  keepFollowBaseline(id: string, sourceId: string, revision: string) {
    const file = resolve(this.directory(id), "follow.baseline.json");
    writeFileSync(`${file}.tmp`, JSON.stringify({ sourceId, revision }));
    renameSync(`${file}.tmp`, file);
  }
  forgetFollowBaseline(id: string) {
    rmSync(resolve(this.directory(id), "follow.baseline.json"), {
      force: true,
    });
  }
  /**
   * The merge or rebase this session's runtime started and has not finished,
   * saved before the checkout changed, so any later execution (a new turn or
   * a wake, not only the one that started it) resumes it before a new plan.
   */
  savedUpdate(id: string): FollowUpdate | undefined {
    const file = resolve(this.directory(id), "follow.update.json");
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
  private saveUpdate(id: string, u: FollowUpdate) {
    const file = resolve(this.directory(id), "follow.update.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(u));
    renameSync(`${file}.tmp`, file);
  }
  private forgetUpdate(id: string) {
    rmSync(resolve(this.directory(id), "follow.update.json"), { force: true });
  }
  /**
   * Records, before an update moves files, the checkout setup last saw
   * (`from`), so its invalidation survives an interruption. An earlier
   * unsettled record is kept: no setup ran since, so it is still what setup saw.
   */
  private markUpdate(id: string, from: string) {
    const marker = resolve(this.directory(id), "setup.update");
    if (!existsSync(marker)) writeFileSync(marker, from);
  }
  /** Applies a recorded update's setup invalidation, then forgets the record. */
  private async settleUpdate(id: string) {
    const marker = resolve(this.directory(id), "setup.update");
    if (!existsSync(marker)) return;
    const from = readFileSync(marker, "utf8").trim();
    try {
      await this.invalidateSetup(id, from);
    } catch {
      // The recorded commit is unreadable: rerunning setup is the safe side.
      if (this.state(id)?.definition?.setup)
        writeFileSync(resolve(this.directory(id), "setup.stale"), "");
    }
    rmSync(marker, { force: true });
  }
  /**
   * Commits a landing update. A merge always commits (it records main as a
   * parent); a replay whose changes main already holds, or whose conflicts
   * were all resolved to main's side, changes nothing: it lands on main
   * itself, with no commit.
   */
  private async commitUpdate(id: string, label: string) {
    if (!(await this.mergeHead(id))) {
      await this.stageAll(id);
      if (
        (await this.gitResult(id, ["diff", "--cached", "--quiet"])).code === 0
      )
        return;
    }
    await this.git(id, ["-c", "commit.gpgSign=false", "commit", "-m", label]);
  }
  private async count(id: string, from: string, to: string) {
    if (!(await this.ancestor(id, from, to))) return 0;
    return Number(
      await this.git(id, ["rev-list", "--count", `${from}..${to}`]),
    );
  }
  /**
   * Marks setup stale when dependency manifests on disk differ from `from`
   * (the checkout setup last saw before an update), so preparation reruns
   * it. Extra paths count as changed too: conflicted files setup may have
   * read with markers in them.
   */
  private async invalidateSetup(
    id: string,
    from: string,
    extra: string[] = [],
  ) {
    const definition = this.state(id)?.definition;
    if (!definition) return;
    const changed = (
      await this.git(id, ["diff", ...safeDiff, "--name-only", "-z", from, "--"])
    )
      .split("\0")
      .filter(Boolean);
    if (dependencyChange(definition, [...changed, ...extra]))
      writeFileSync(resolve(this.directory(id), "setup.stale"), "");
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
  private async resumeUpdate(id: string, u: FollowUpdate, pending: boolean) {
    if (pending) return;
    const head = await this.git(id, ["rev-parse", "HEAD"]);
    if (head === u.before) return;
    const state = this.state(id)!;
    const parents = (
      await this.git(id, ["rev-list", "--parents", "-n", "1", head])
    ).split(" ");
    const committed =
      u.kind === "merge"
        ? parents[1] === u.before && parents[2] === u.mainRevision
        : parents.length === 2 &&
          parents[1] === u.mainRevision &&
          state.baseRevision === u.mainRevision;
    if (committed) {
      if (state.baseRevision !== u.mainRevision) {
        this.save(id, {
          ...state,
          revision: head,
          baseRevision: u.mainRevision,
        });
        await this.invalidateSetup(id, u.before);
      }
      return { landed: head };
    }
    if (u.kind !== "rebase" || head !== u.mainRevision) return;
    if (state.baseRevision === u.mainRevision) return { replayed: true };
    const kept = await this.gitResult(id, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/workbench/followed/${u.before.slice(0, 12)}^{commit}`,
    ]);
    const target = kept.code === 0 ? kept.stdout.trim() : u.before;
    this.markUpdate(id, head);
    await this.gitResult(id, ["cherry-pick", "--quit"]);
    await this.git(id, ["reset", "--hard", target]);
    this.save(id, { ...state, revision: target, baseRevision: u.oldBase });
    // Setup may have rerun on the half-applied tree.
    await this.invalidateSetup(id, u.mainRevision);
    return { rolledBack: true };
  }
  /** Commits a pending update whose conflicts are resolved, as its own checkpoint. */
  private async landUpdate(
    id: string,
    branch: string,
    u: FollowUpdate,
    resolved: string[],
  ) {
    const merged = (await this.mergeHead(id)) ?? u.mainRevision;
    const commits =
      u.kind === "merge" ? await this.count(id, u.oldBase, merged) : 0;
    const label =
      u.kind === "merge"
        ? followLabel(branch, merged, commits)
        : rebaseLabel(branch, merged);
    await this.stageAll(id);
    // Setup may have run on the conflicted tree: everything the update
    // changes, and every resolved file, counts.
    const head = await this.git(id, ["rev-parse", "HEAD"]);
    await this.invalidateSetup(id, head, resolved);
    if (u.before !== head) await this.invalidateSetup(id, u.before);
    await this.commitUpdate(id, label);
    const revision = await this.git(id, ["rev-parse", "HEAD"]);
    this.save(id, { ...this.state(id)!, revision, baseRevision: merged });
    this.forgetUpdate(id);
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
  async finishUpdate(
    id: string,
    branch: string,
    update: FollowUpdate,
    resolved: string[],
  ) {
    return this.lock(id, async () => {
      if ((await this.unmerged(id)).length) return undefined;
      return this.landUpdate(id, branch, update, resolved);
    });
  }
  async resolveMergeConflicts(id: string, paths: string[]) {
    return this.lock(id, async () => {
      const conflicts = await this.mergeConflicts(id);
      // A rebase onto a rewritten main leaves conflicts without MERGE_HEAD.
      ensure(
        (await this.mergeHead(id)) || conflicts.length,
        "No merge is awaiting resolution",
        409,
      );
      ensure(
        paths.length && paths.every((p) => conflicts.includes(p)),
        "Select unresolved conflict paths",
        409,
      );
      for (const path of paths) {
        const target = this.safePath(id, path);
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
      await this.git(id, [
        "--literal-pathspecs",
        "add",
        "--all",
        "--",
        ...paths,
      ]);
      return { conflicts: await this.mergeConflicts(id) };
    });
  }
  async diff(id: string) {
    const s = this.state(id)!;
    const committed = await this.git(id, [
      "diff",
      // Keep nested session-controlled config out of host-side dirty checks.
      ...safeDiff,
      s.baseRevision,
      "--",
      ".",
    ]);
    const untracked = await this.git(id, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);
    // Empty when nothing changed, so callers can say so.
    return {
      content: [
        committed.trimEnd(),
        ...untracked
          .split("\n")
          .filter(Boolean)
          .map((p) => `New file: ${p}`),
      ]
        .filter(Boolean)
        .join("\n"),
      revision: s.revision,
    };
  }
  /**
   * Restores a checkpoint and the base it was taken on, so undoing an update
   * to main does not show main's changes reversed. An older checkpoint without
   * a recorded base keeps the current one when it is part of the restored
   * code, and otherwise takes their common ancestor.
   */
  async restore(id: string, revision: string, baseRevision?: string) {
    ensure(/^[a-f0-9]{40,64}$/.test(revision), "Invalid checkpoint revision");
    ensure(
      !baseRevision || /^[a-f0-9]{40,64}$/.test(baseRevision),
      "Invalid base revision",
    );
    return this.lock(id, async () => {
      if (await this.mergeHead(id))
        await this.gitResult(id, ["merge", "--abort"]);
      await this.git(id, ["reset", "--hard", revision]);
      await this.git(id, ["clean", "-fd"]);
      const state = this.state(id)!;
      let base = state.baseRevision;
      if (baseRevision) base = baseRevision;
      else if (base && !(await this.ancestor(id, base, revision))) {
        const common = await this.gitResult(id, ["merge-base", revision, base]);
        if (!common.code && common.stdout.trim()) base = common.stdout.trim();
      }
      return this.save(id, { ...state, revision, baseRevision: base });
    });
  }
  /**
   * Runs the definition's test command the one way the workbench ever runs it:
   * in the session's runtime container, as its user, with its variables, in
   * /repo. Post-turn validation and definition proofs both call this, so they
   * cannot drift apart. A passing run is reused while the definition, the
   * code and the installed setup are unchanged.
   */
  async validate(
    id: string,
    {
      timeoutMs = validationTimeout,
      definition,
    }: {
      timeoutMs?: number;
      /** The definition the result must belong to, checked under the lock. */
      definition?: EnvironmentDefinition;
    } = {},
  ): Promise<ValidationRun> {
    // Preparation, configuration and checkpoints wait for a running test,
    // and it for them.
    return this.lock(id, () => this.runValidation(id, timeoutMs, definition));
  }
  private async runValidation(
    id: string,
    timeoutMs: number,
    expected?: EnvironmentDefinition,
  ): Promise<ValidationRun> {
    const state = this.state(id);
    ensure(state, "Prepare the environment before validating it");
    if (
      expected &&
      canonicalJson(definitionSchema.parse(expected)) !==
        canonicalJson(state.definition)
    )
      return {
        status: "superseded",
        code: -1,
        output:
          "The session's environment definition changed before its test command ran; nothing was validated.",
        durationMs: 0,
      };
    const test = state.definition.test;
    if (!test.trim())
      return { status: "skipped", code: 0, output: "", durationMs: 0 };
    const key = await this.validationKey(id, state.definition);
    const file = resolve(this.directory(id), "validation.json");
    try {
      const last = JSON.parse(readFileSync(file, "utf8"));
      if (key && last.key === key)
        return {
          status: "passed",
          code: 0,
          output: String(last.output ?? ""),
          durationMs: 0,
          cached: true,
        };
    } catch {
      /* A missing or unreadable cache entry triggers a fresh run. */
    }
    const started = Date.now();
    const seconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
    // The bound applies inside the container, so a hanging test stops there
    // too. Images without timeout(1) still run the command unbounded inside.
    const r = await this.run(
      "docker",
      [
        "exec",
        this.name(id),
        "sh",
        "-c",
        'command -v timeout >/dev/null 2>&1 && exec timeout -k 10 "$1" sh -c "$2"; exec sh -c "$2"',
        "validate",
        seconds,
        test,
      ],
      { timeout: timeoutMs + 30_000 },
    );
    const output = redact(r.stdout + "\n" + r.stderr).slice(-100_000);
    const status =
      r.timedOut || r.code === 124
        ? "timed_out"
        : r.code === 0
          ? "passed"
          : "failed";
    mkdirSync(resolve(this.directory(id), "logs"), { recursive: true });
    writeFileSync(
      resolve(this.directory(id), "logs", "validation.log"),
      `$ ${test}\n${output}\nExit code: ${r.code}${status === "timed_out" ? ` (timed out after ${seconds}s)` : ""}\n`,
    );
    if (status === "passed" && key)
      writeFileSync(
        file,
        JSON.stringify({ key, output: output.slice(-20_000) }),
        { mode: 0o600 },
      );
    else rmSync(file, { force: true });
    return { status, code: r.code, output, durationMs: Date.now() - started };
  }
  /**
   * The checkout's current content, tracked and unignored files alike, or
   * nothing during a merge.
   */
  async workTree(id: string) {
    if (await this.merging(id)) return;
    await this.stageAll(id);
    return this.git(id, ["write-tree"]);
  }
  /** What a test run depends on: the definition, the code and installed setup. */
  private async validationKey(id: string, d: EnvironmentDefinition) {
    try {
      const tree = await this.workTree(id);
      if (!tree) return;
      const done = resolve(this.directory(id), "setup.done");
      // Everything a test may depend on, including how the application
      // starts and rebuilds; only the idle timeout and testOnTurn cannot.
      const { idleMinutes: _, testOnTurn: __, ...definition } = d;
      return hash(
        JSON.stringify({
          tree,
          setup: existsSync(done) ? readFileSync(done, "utf8") : "",
          generation: this.state(id)?.generation,
          definition: canonicalJson(definition),
        }),
      );
    } catch {
      return;
    }
  }
  async exec(id: string, script: string) {
    const r = await this.run("docker", [
      "exec",
      this.name(id),
      "sh",
      "-c",
      script,
    ]);
    return {
      code: r.code,
      output: redact(r.stdout + "\n" + r.stderr).slice(-100_000),
    };
  }
  async logs(id: string) {
    const logs = resolve(this.directory(id), "logs");
    if (!existsSync(logs)) return [];
    return readdirSync(logs)
      .filter(
        (p) =>
          p.endsWith(".log") && !lstatSync(resolve(logs, p)).isSymbolicLink(),
      )
      .slice(0, 40)
      .flatMap((p) => {
        let fd: number | undefined;
        try {
          fd = openSync(
            resolve(logs, p),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) return [];
          const buffer = Buffer.alloc(Math.min(stat.size, 30_000));
          const length = readSync(
            fd,
            buffer,
            0,
            buffer.length,
            Math.max(0, stat.size - buffer.length),
          );
          return [
            {
              name: p,
              content: redact(buffer.subarray(0, length).toString("utf8")),
            },
          ];
        } catch {
          return [];
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      });
  }
  async sleep(id: string) {
    return this.lock(id, async () => {
      const s = this.state(id);
      if (!s) return;
      this.cancelPreviewCheck(id);
      for (const suffix of this.containers(s.definition))
        await this.run("docker", [
          "stop",
          "--time",
          "10",
          this.name(id, suffix),
        ]);
      rmSync(resolve(this.directory(id), "logs", "preview.pid"), {
        force: true,
      });
      // An engine's contents are disposable: idle and archived sessions give
      // its storage back, and waking starts again from the shared template.
      await this.dropEngine(id);
      return this.save(id, {
        ...s,
        status: "sleeping",
        services: [],
        engineVolume: undefined,
        preview: { status: "none" },
      });
    });
  }
  async resetData(id: string) {
    return this.lock(id, async () => {
      const s = this.state(id)!;
      // Volumes are released by removing every container that mounts them.
      const runtimeData = !!s.definition.volumes?.length;
      for (const suffix of this.containers(s.definition))
        if (
          ["engine", "runtime"].includes(suffix)
            ? runtimeData
            : s.definition.services.some((x) => x.name === suffix && x.volume)
        )
          await this.run("docker", ["rm", "-fv", this.name(id, suffix)]);
      for (const name of dataVolumes(s.definition))
        await this.run("docker", [
          "volume",
          "rm",
          this.name(id, `data-${name}`),
        ]);
      // Recreated volumes take the project's data or seed again.
      rmSync(resolve(this.directory(id), "seed.pending"), { force: true });
      this.save(id, {
        ...s,
        status: "sleeping",
        generation: s.generation + 1,
        services: [],
      });
      return this.state(id);
    });
  }
}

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
