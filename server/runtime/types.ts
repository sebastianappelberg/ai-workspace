// Shared types, constants, pure helpers, and the dynamic host surface for
// server/runtime/ submodules. Keep this file a strict leaf with no imports
// from server/runtime.ts or sibling modules.
import { createHash } from "node:crypto";
import {
  idSchema,
  type CheckpointUpdate,
  type Environment,
  type EnvironmentDefinition,
  type PreviewState,
  type Project,
  type StartupTiming,
} from "../../shared/types.ts";
import type { WorkerConfig, command } from "../execution.ts";
import type { GitPlan } from "../follow-machine.ts";

export const hash = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");

export interface PreloadedImage {
  /** Image ID on the host engine when it was loaded. */
  host: string;
  /** Image ID inside the session DinD engine after loading (may differ across image stores). */
  engine: string;
}

export interface AdoptedEngineVolume {
  volume?: string;
  preloadedImages: Record<string, PreloadedImage>;
}

export interface RuntimeState {
  definition: EnvironmentDefinition;
  baseRevision: string;
  revision: string;
  branch: string;
  services: { port: number; target: string; url?: string }[];
  previewRevision?: string;
  preview?: PreviewState;
  /** Its start command has not run yet; a new worker runs it. */
  previewLaunching?: boolean;
  startup?: StartupTiming;
  /** The files the preview was last built from. */
  previewTree?: string;
  generation: number;
  status: Environment["status"];
  /** Stable host port per preview port, kept when the container is replaced. */
  publicPorts?: Record<string, number>;
  /** Definition and HEAD whose preview last ran without opening in time. */
  previewTimeout?: string;
  /** Engine storage taken over from a ready copy; absent means the session's own name. */
  engineVolume?: string;
  /** Host and DinD image IDs last loaded into this session's engine. */
  preloadedImages?: Record<string, PreloadedImage>;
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
   * superseded: the session's definition or files were no longer the ones
   * the caller asked to validate, so nothing ran.
   * killed: something ended the pre-merge tests from outside, usually a lack
   * of memory, which blames no code.
   */
  status:
    "passed" | "failed" | "timed_out" | "killed" | "skipped" | "superseded";
  code: number;
  output: string;
  durationMs: number;
  /** A passing run for the same definition, code and setup was reused. */
  cached?: boolean;
}

export interface ValidationOptions {
  /** Which of the definition's test commands runs. */
  run?: "test" | "testBeforeMerge";
  timeoutMs?: number;
  /** The definition the result must belong to, checked under the lock. */
  definition?: EnvironmentDefinition;
  /**
   * Runs `test` as strictly as pre-merge tests: a pass must be proven, and
   * anything else ends the containers. `testBeforeMerge` always runs so.
   */
  beforeMerge?: boolean;
  /** The commit whose files the result must describe, checked likewise. */
  revision?: string;
  /** Pre-merge tests: ends them, and the environment goes to sleep. */
  signal?: AbortSignal;
}

export const runtimeUser = `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`;

/**
 * /tmp for the runtime container and an independent review's agent; other
 * agent turns mount the session's own folder (server/agent-tmp.ts). Toolchains
 * build there and then run what they built (Go test binaries, native modules,
 * build scripts), so it is executable. Docker adds noexec to a tmpfs unless
 * exec is explicit. The same user already writes and runs programs in /repo,
 * its home and the toolchain caches, so noexec here protected nothing.
 * tmpfs pages count against the container's memory limit.
 */
export const projectTmpfs = "/tmp:rw,exec,nosuid,nodev,size=512m";

// Compiled stacks may build for minutes on a cold cache before listening.
export const previewStartTimeout = 300_000;

/**
 * The application's own failure to build, start or open. Any other error of a
 * preview, such as Docker's, says nothing about the code.
 */
export class PreviewFailure extends Error {}
/** A preview that kept running without opening its port in time. */
export class PreviewTimeout extends PreviewFailure {}

export type PreparePhase = (title: string, detail?: string) => void;

export const defaultEngineImage = "docker:28.5.2-dind";
export const engineImageLabel = "workbench.engine-image";
export const engineHost = "tcp://127.0.0.1:2375";

/** Directories setup installs; Git ignores them in every session checkout. */
export const dependencyDirectories = ["node_modules", ".venv", ".cache"];

/**
 * Suffix of the volume that names a session's checkout for an independent
 * review (review-dependencies.ts). It holds no files of its own.
 */
export const checkoutVolume = "checkout";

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
  /** DinD image IDs inside the template, recorded after preloading the builder. */
  engineImages?: Record<string, string>;
}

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

/** The default branch as trusted code last fetched it into a session. */
export const mainRef = "refs/remotes/workbench/main";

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

/** Unused this long, a session's dependencies and a setup snapshot are removed. */
export const idleRetentionMs = 30 * 24 * 60 * 60_000;

/** Unused this long, a project loses its shared caches (idle-caches.ts). */
export const idleCacheRetentionMs = 7 * 24 * 60 * 60_000;

/** Narrow source surface needed to clone and configure `origin`. */
export interface CloneSource {
  readonly target: { readonly remote: string };
  mirror<T>(fn: (dir: string) => Promise<T>, timeout?: number): Promise<T>;
}

/** Input to `follow`, describing the target main commit and conflict handling. */
export interface FollowInput {
  main: string;
  branch: string;
  conflicts: "resolve" | "defer";
  /** Called with the plan before the checkout changes, to save the turn's intent. */
  intent?: (plan: GitPlan, before: string, base: string) => Promise<unknown>;
  /**
   * The update this turn saved before an interruption (status merging):
   * a half-applied one is rolled back to its `before` head and base
   * first, so the fresh plan below starts from the session's own work.
   */
  resume?: FollowUpdate;
  /** Only finish a pending update; never start one (a draft PR's resolving step). */
  only?: "continue";
}

/**
 * Dynamic host surface backed by the Runtime instance. Submodules always read
 * fields and dispatch methods through `RuntimeHost` rather than caching bound
 * references so test overrides on the facade take effect dynamically.
 *
 * Overridable properties and methods through `RuntimeHost`:
 * - Mutable fields/getters: `config`, `run`, `previewWait`, `serviceWait`,
 *   `onPreviewChanged`, `transferSignal`
 * - Core primitives & test hooks: `state`, `save`, `lock`, `docker`, `exec`,
 *   `git`, `gitResult`, `awaitPreview`, `logs`, `validationKey`,
 *   `invalidateSetup`, `settleUpdate`, `workTree`, `merging`, `stageAll`
 * - Delegated lifecycle & submodule hooks: `directory`, `repo`, `name`,
 *   `installation`, `sessionLabels`, `labelArgs`, `hasLock`, `containers`,
 *   `safePath`, `read`, `volume`, `sessionStates`, `engineImage`, `engineCli`,
 *   `engineVolume`, `freeSpace`, `templates`, `isBuildingTemplate`,
 *   `initialize`, `clonedBranch`, `mergeHead`, `mergeConflicts`, `revision`,
 *   `checkpointLocked`, `probeMerge`, `ancestor`, `count`, `prepareData`,
 *   `cacheArgs`, `pathArgs`, `engineClientArgs`, `startEngine`,
 *   `provisionEngineData`, `adoptEngineVolume`, `setupCache`,
 *   `restoreSetupCache`, `saveSetupCache`, `publicUrl`, `stablePorts`,
 *   `startPreview`, `stopPreview`, `refreshPreview`, `waitForPreview`,
 *   `beginPreviewCheck`, `resumePreviewCheck`, `cancelPreviewCheck`
 */
export interface RuntimeHost {
  readonly config: WorkerConfig;
  readonly run: typeof command;
  readonly previewWait: { start: number; repeat: number };
  readonly serviceWait: { timeoutMs: number; pollMs: number };
  readonly onPreviewChanged?: (
    id: string,
    state: RuntimeState,
  ) => Promise<unknown>;
  readonly transferSignal: AbortSignal;

  directory(id: string): string;
  repo(id: string): string;
  name(id: string, suffix?: string): string;
  installation(): string;
  sessionLabels(id: string): string[];
  labelArgs(id: string): string[];
  state(id: string): RuntimeState | undefined;
  save(id: string, state: RuntimeState): RuntimeState;
  lock<T>(id: string, fn: () => Promise<T>): Promise<T>;
  hasLock(key: string): boolean;
  docker(args: string[], input?: string): Promise<string>;
  containers(definition: EnvironmentDefinition): string[];
  /**
   * `mark` names a variable its processes carry, by which they are found.
   * `ended`: the script itself ended with this code, not `docker exec`.
   */
  exec(
    id: string,
    script: string,
    mark?: string,
  ): Promise<{ code: number; output: string; ended: boolean }>;

  git(id: string, args: string[], input?: string): Promise<string>;
  gitResult(
    id: string,
    args: string[],
    input?: string,
  ): ReturnType<typeof command>;
  safePath(id: string, path: string, directory?: boolean): string;
  read(
    id: string,
    path: string,
  ): Promise<{ path: string; content: string; version: string }>;
  logs(id: string): Promise<{ name: string; content: string }[]>;
  awaitPreview(
    id: string,
    services: { port: number; target: string }[],
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<void>;
  validationKey(
    id: string,
    definition: EnvironmentDefinition,
    run?: ValidationOptions["run"],
  ): Promise<string | undefined>;
  workTree(id: string): Promise<string | undefined>;
  merging(id: string): Promise<boolean>;
  stageAll(id: string): Promise<void>;
  volume(name: string, owned?: boolean, labels?: string[]): Promise<boolean>;
  sessionStates(): { id: string; state: RuntimeState | undefined }[];
  engineImage(): string;
  engineCli(): string;
  engineVolume(id: string): string;
  transfer(image: string, engine: string): Promise<void>;
  freeSpace(): Promise<Record<string, number | undefined>>;
  templates(): EngineTemplate[];
  isBuildingTemplate(): boolean;

  initialize(id: string, source?: CloneSource): Promise<string>;
  clonedBranch(id: string): { defaultBranch?: string };
  mergeHead(id: string): Promise<string | undefined>;
  mergeConflicts(id: string): Promise<string[]>;
  revision(id: string): Promise<string | undefined>;
  checkpointLocked(
    id: string,
    label: string,
    message?: string,
  ): Promise<{
    revision: string;
    label: string;
    baseRevision?: string;
  }>;
  probeMerge(
    id: string,
    revision: string,
  ): Promise<{ clean: boolean; conflicts: string[] }>;
  ancestor(id: string, ancestor: string, descendant: string): Promise<boolean>;
  count(id: string, from: string, to: string): Promise<number>;
  settleUpdate(id: string): Promise<void>;
  invalidateSetup(id: string, from: string, extra?: string[]): Promise<void>;
  prepareData(
    id: string,
    definition: EnvironmentDefinition,
    project: Project,
  ): Promise<void>;
  cacheArgs(projectId: string, declared?: string[]): Promise<string[]>;
  pathArgs(image: string, first?: string[]): Promise<string[]>;
  engineClientArgs(id: string): Promise<string[]>;
  startEngine(
    id: string,
    definition: EnvironmentDefinition,
    restarted: boolean,
    phase?: PreparePhase,
    engineData?: Promise<void>,
  ): Promise<void>;
  provisionEngineData(
    id: string,
    definition: EnvironmentDefinition,
    phase: PreparePhase,
  ): Promise<AdoptedEngineVolume | undefined>;
  adoptEngineVolume(
    id: string,
    state: RuntimeState,
    adopted?: AdoptedEngineVolume,
  ): Promise<void>;
  setupCache(
    id: string,
    projectId: string,
    definition: EnvironmentDefinition,
  ): Promise<string | undefined>;
  restoreSetupCache(
    id: string,
    cache: string,
    definition: EnvironmentDefinition,
  ): Promise<boolean>;
  saveSetupCache(
    id: string,
    cache: string,
    definition: EnvironmentDefinition,
  ): Promise<void>;
  publicUrl(id: string, port: number): string;
  stablePorts(
    id: string,
    ports: number[],
    previous?: Record<string, number>,
  ): Promise<Record<string, number>>;
  startPreview(id: string, start: string): Promise<void>;
  /** Fails unless nothing of it is left running. */
  stopPreview(id: string): Promise<void>;
  refreshPreview(id: string, force?: boolean): Promise<RuntimeState>;
  waitForPreview(id: string): Promise<RuntimeState>;
  sleepLocked(id: string): Promise<RuntimeState | undefined>;
  beginPreviewCheck(
    id: string,
    state: RuntimeState,
    timeout: number,
    timeoutKey?: string,
  ): void;
  resumePreviewCheck(id: string): void;
  cancelPreviewCheck(id: string): void;
}
