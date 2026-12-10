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
  type StartupTiming,
} from "../../shared/types.ts";
import type { WorkerConfig, command } from "../execution.ts";
import type { GitPlan } from "../follow-machine.ts";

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

// Compiled stacks may build for minutes on a cold cache before listening.
export const previewStartTimeout = 300_000;

/** A preview that kept running without opening its port in time. */
export class PreviewTimeout extends Error {}

export type PreparePhase = (title: string, detail?: string) => void;

export const defaultEngineImage = "docker:28.5.2-dind";
export const engineImageLabel = "workbench.engine-image";
export const engineHost = "tcp://127.0.0.1:2375";

/** Directories setup installs; Git ignores them in every session checkout. */
export const dependencyDirectories = ["node_modules", ".venv", ".cache"];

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

/**
 * Dynamic host surface backed by the Runtime instance. Submodules always read
 * fields and dispatch methods through `RuntimeHost` rather than caching bound
 * references so test overrides on the facade take effect dynamically.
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
  exec(id: string, script: string): Promise<{ code: number; output: string }>;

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
  ): Promise<string | undefined>;
  workTree(id: string): Promise<string | undefined>;
  merging(id: string): Promise<boolean>;
  stageAll(id: string): Promise<void>;
  volume(name: string, owned?: boolean, labels?: string[]): Promise<boolean>;
  sessionStates(): { id: string; state: RuntimeState | undefined }[];
  engineImage(): string;
  engineCli(): string;
  engineVolume(id: string): string;
  freeSpace(): Promise<Record<string, number | undefined>>;
  templates(): EngineTemplate[];
  isBuildingTemplate(): boolean;
}
