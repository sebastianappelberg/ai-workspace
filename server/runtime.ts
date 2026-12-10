// Trusted Docker boundary. No application, worker or GitHub credential is mounted into a development container.
import {
  mkdirSync,
  existsSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import type { ResourceReport } from "./resources.ts";
import { command, containerPidsArg, type WorkerConfig } from "./execution.ts";
import type {
  Session,
  Environment,
  EnvironmentDefinition,
  Project,
  StartupTiming,
} from "../shared/types.ts";
import type { CodeQuery } from "./protocol.ts";
import { gitPlan, type GitFacts, type GitPlan } from "./follow-machine.ts";
import type { SourceTransport } from "./sources.ts";
import {
  localGitEnvironment,
  remoteGit,
  remoteGitError,
} from "./git-credentials.ts";
import { previewOwnerToken } from "./auth.ts";
import { dataVolumes, definitionSchema, engineOf } from "./validation.ts";
import { idSchema } from "../shared/types.ts";
import {
  PreviewTimeout,
  dependencyDirectories,
  followLabel,
  hash,
  previewStartTimeout,
  projectTmpfs,
  projectVolume,
  rebaseLabel,
  runtimeUser,
  safeDiff,
  setupCacheSnapshots,
  defaultEngineImage,
  dependencyChange,
  type EngineTemplate,
  type FollowResult,
  type FollowUpdate,
  type PreparePhase,
  type RuntimeHost,
  type RuntimeState,
  type ValidationRun,
} from "./runtime/types.ts";
import {
  adoptEngineVolume,
  cloneEngineData,
  createEngineState,
  dropEngine,
  engineCli,
  engineClientArgs,
  engineImage,
  engineReady,
  engineVolume,
  ensureDiskSpace,
  freeSpace,
  hostImages,
  maintainEngineTemplates,
  preload,
  provisionEngineData,
  recoverEngineCopies,
  releaseEngine,
  startEngine,
  template,
  templateKey,
  templates,
  transfer,
  withEngineTemplate,
} from "./runtime/engine.ts";
import {
  awaitPreview,
  beginPreviewCheck,
  cancelPreviewCheck,
  publicUrl,
  refreshPreview,
  resumePreviewCheck,
  stablePorts,
  startPreview,
  stopPreview,
  stopPreviewChecks,
  waitForPreview,
  type PreviewCheckMap,
} from "./runtime/preview.ts";
import {
  maintainSetupCaches,
  restoreSetupCache,
  saveSetupCache,
  setupCache,
} from "./runtime/setup-cache.ts";
import {
  cacheArgs,
  copyVolume,
  helper,
  pathArgs,
  prepareData,
  pruneImages,
  releasableEngines,
  releaseArchive,
  releaseArchivedFiles,
  releaseCaches,
  releaseDependencies,
  releaseOrphans,
  resourceReport,
  sessionStates,
  storageReport,
  volume,
} from "./runtime/storage.ts";
import {
  codeFiles,
  files,
  infer,
  logs,
  readFile,
  safePath,
  validate,
  validationKey,
  writeFile,
} from "./runtime/files-validation.ts";

export {
  defaultEngineImage,
  dependencyChange,
  followLabel,
  hash,
  projectTmpfs,
  projectVolume,
  rebaseLabel,
  runtimeUser,
  safeDiff,
  setupCacheSnapshots,
  type EngineTemplate,
  type FollowResult,
  type FollowUpdate,
  type RuntimeState,
  type ValidationRun,
};

export class Runtime {
  private transferStop = new AbortController();
  cancelTransfers() {
    this.transferStop.abort();
  }
  private locks = new Map<string, Promise<unknown>>();
  /** The default branch a checkout was cloned from, until its state is saved. */
  private clonedBranches = new Map<string, string>();
  private previewChecks: PreviewCheckMap = new Map();
  private engineState = createEngineState();
  private get templateBuild() {
    return this.engineState.templateBuild;
  }
  private readonly host: RuntimeHost = this.createHost();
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
  private createHost(): RuntimeHost {
    const host = {
      directory: (id: string) => this.directory(id),
      repo: (id: string) => this.repo(id),
      name: (id: string, suffix?: string) => this.name(id, suffix),
      installation: () => this.installation(),
      sessionLabels: (id: string) => this.sessionLabels(id),
      labelArgs: (id: string) => this.labelArgs(id),
      state: (id: string) => this.state(id),
      save: (id: string, s: RuntimeState) => this.save(id, s),
      lock: <T>(id: string, fn: () => Promise<T>) => this.lock(id, fn),
      hasLock: (key: string) => this.locks.has(key),
      docker: (args: string[], input?: string) => this.docker(args, input),
      containers: (definition: EnvironmentDefinition) =>
        this.containers(definition),
      exec: (id: string, script: string) => this.exec(id, script),
      git: (id: string, args: string[], input?: string) =>
        this.git(id, args, input),
      gitResult: (id: string, args: string[], input?: string) =>
        this.gitResult(id, args, input),
      safePath: (id: string, path: string, directory?: boolean) =>
        this.safePath(id, path, directory),
      read: (id: string, path: string) => this.read(id, path),
      logs: (id: string) => this.logs(id),
      awaitPreview: (
        id: string,
        services: { port: number; target: string }[],
        timeout?: number,
        signal?: AbortSignal,
      ) => this.awaitPreview(id, services, timeout, signal),
      validationKey: (id: string, definition: EnvironmentDefinition) =>
        this.validationKey(id, definition),
      workTree: (id: string) => this.workTree(id),
      merging: (id: string) => this.merging(id),
      stageAll: (id: string) => this.stageAll(id),
      volume: (name: string, owned?: boolean, labels?: string[]) =>
        this.volume(name, owned, labels),
      sessionStates: () => this.sessionStates(),
      engineImage: () => this.engineImage(),
      engineCli: () => this.engineCli(),
      engineVolume: (id: string) => this.engineVolume(id),
      freeSpace: () => this.freeSpace(),
      templates: () => this.templates(),
      isBuildingTemplate: () => !!this.templateBuild,
    };
    Object.defineProperties(host, {
      config: { get: () => this.config, enumerable: true },
      run: { get: () => this.run, enumerable: true },
      previewWait: { get: () => this.previewWait, enumerable: true },
      serviceWait: { get: () => this.serviceWait, enumerable: true },
      onPreviewChanged: { get: () => this.onPreviewChanged, enumerable: true },
      transferSignal: {
        get: () => this.transferStop.signal,
        enumerable: true,
      },
    });
    return host as unknown as RuntimeHost;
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
    return infer(this.host, id, definition);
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
    cancelPreviewCheck(this.previewChecks, id);
  }
  /** Stop polling on worker shutdown; the application's process keeps running. */
  async stopPreviewChecks() {
    return stopPreviewChecks(this.previewChecks);
  }
  resumePreviewCheck(id: string) {
    resumePreviewCheck(this.host, this.previewChecks, id);
  }
  private beginPreviewCheck(
    id: string,
    state: RuntimeState,
    timeout: number,
    timeoutKey?: string,
  ) {
    beginPreviewCheck(
      this.host,
      this.previewChecks,
      id,
      state,
      timeout,
      timeoutKey,
    );
  }
  /** Used only when a caller actually needs a ready preview. */
  async waitForPreview(id: string) {
    return waitForPreview(this.host, this.previewChecks, id);
  }
  /** Opt-in, project-private snapshots of installed, ignored dependencies. */
  private async setupCache(
    id: string,
    projectId: string,
    definition: EnvironmentDefinition,
  ) {
    return setupCache(this.host, id, projectId, definition);
  }
  private async restoreSetupCache(
    id: string,
    cache: string,
    definition: EnvironmentDefinition,
  ) {
    return restoreSetupCache(this.host, id, cache, definition);
  }
  private async saveSetupCache(
    id: string,
    cache: string,
    definition: EnvironmentDefinition,
  ) {
    return saveSetupCache(this.host, id, cache, definition);
  }
  /**
   * Keeps the setup cache bounded: removes archived projects' snapshots and
   * the copies an interrupted save left behind, and keeps each project's
   * most recently used snapshots. Restoring a project builds them again.
   */
  async maintainSetupCaches(archivedProjects: Iterable<string>) {
    return maintainSetupCaches(this.host, archivedProjects);
  }

  /** Creates a volume if missing, owned by the runtime user unless `owned` is false. */
  async volume(name: string, owned = true, labels: string[] = []) {
    return volume(this.host, name, owned, labels);
  }
  // Trusted one-shot maintenance of volumes: the agent image, no network, and
  // only the file capabilities needed to keep ownership while copying.
  helper(mounts: string[], command: string[]) {
    return helper(this.host, mounts, command);
  }
  /** Replaces a volume's contents with another's, keeping owners and modes. */
  copyVolume(from: string, to: string) {
    return copyVolume(this.host, from, to);
  }
  // Fresh session volumes start from the project's saved data when there is
  // some; otherwise they start empty and the definition's seed runs once.
  async prepareData(
    id: string,
    definition: EnvironmentDefinition,
    project: Project,
  ) {
    return prepareData(this.host, id, definition, project);
  }
  async cacheArgs(projectId: string, declared: string[] = []) {
    return cacheArgs(this.host, projectId, declared);
  }
  // A per-session hostname keeps each session's cookies away from the
  // workbench and from other sessions, unlike a shared 127.0.0.1.
  publicUrl(id: string, port: number) {
    return publicUrl(id, port);
  }
  /** Stable host ports for a session's preview ports, unique across sessions. */
  async stablePorts(
    id: string,
    ports: number[],
    previous: Record<string, number> = {},
  ) {
    return stablePorts(this.host, id, ports, previous);
  }
  private engineImage() {
    return engineImage(this.host);
  }
  private engineCli() {
    return engineCli(this.host);
  }
  /**
   * The image's PATH followed by the toolchains cache's commands, so
   * toolchains a project's setup installed there are found in runtime, agent
   * and review containers alike. They add commands the image lacks and never
   * replace the image's own, such as the harness, node, git or the shell.
   * `first` comes before both.
   */
  async pathArgs(image: string, first: string[] = []) {
    return pathArgs(this.host, image, first);
  }
  // The runtime uses the engine's own CLI and plugins, copied once per engine
  // image into a read-only volume, and reaches the engine on its loopback.
  async engineClientArgs(id: string) {
    return engineClientArgs(this.host, id);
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
    return startEngine(
      this.host,
      this.engineState,
      id,
      definition,
      restarted,
      phase,
      engineData,
    );
  }
  async engineReady(name: string) {
    return engineReady(this.host, name);
  }
  /** Copies the images an engine lacks from the host engine. */
  async preload(engine: string, images: string[], phase: PreparePhase) {
    return preload(this.host, engine, images, phase);
  }
  /** Copies an image from the host engine into a session engine. */
  async transfer(image: string, engine: string) {
    return transfer(this.host, image, engine);
  }
  /** IDs and total size of host images; a missing image is a definition error. */
  async hostImages(images: string[]) {
    return hostImages(this.host, images);
  }
  /** Free bytes where engine data lands; undefined when it cannot be measured. */
  async freeSpace(): Promise<Record<string, number | undefined>> {
    return freeSpace(this.host);
  }
  // Running out of space mid-copy can take the whole Docker engine down, so
  // copies of engine data need twice their size free before they start.
  async ensureDiskSpace(bytes: number) {
    return ensureDiskSpace(this.host, bytes);
  }
  /** Labels this installation's templates; other installations may share Docker. */
  private installation() {
    return hash(this.config.root).slice(0, 12);
  }
  template(key: string): EngineTemplate | undefined {
    return template(this.host, key);
  }
  templates(): EngineTemplate[] {
    return templates(this.host);
  }
  /** One template per engine image and exact preloaded image IDs, shared by every project. */
  async templateKey(images: string[]) {
    return templateKey(this.host, images);
  }
  /** Runs `fn` with the current template for `images`, building it first if needed. */
  async withEngineTemplate<T>(
    images: string[],
    phase: PreparePhase,
    fn: (template: EngineTemplate) => Promise<T>,
  ) {
    return withEngineTemplate(this.host, images, phase, fn);
  }
  // overlay2 layers hold whiteout devices and trusted.overlay xattrs, so the
  // copy needs MKNOD and SYS_ADMIN and must fail rather than drop an xattr.
  async cloneEngineData(from: string, to: string) {
    return cloneEngineData(this.host, from, to);
  }
  async recoverEngineCopies() {
    return recoverEngineCopies(this.host);
  }
  /** The volume holding a session engine's /var/lib/docker. */
  engineVolume(id: string) {
    return engineVolume(this.host, id);
  }
  // A copy taken over for state that has since been replaced, for example
  // by a configuration change, is given back instead of overwriting it.
  private async adopt(id: string, state: RuntimeState, adopted?: string) {
    return adoptEngineVolume(this.host, this.engineState, id, state, adopted);
  }
  // A new engine with preloaded images takes over the template's ready copy,
  // or copies the shared template instead of loading every image again.
  // Returns the name of a ready copy it took over.
  async provisionEngineData(
    id: string,
    definition: EnvironmentDefinition,
    phase: PreparePhase,
  ): Promise<string | undefined> {
    return provisionEngineData(
      this.host,
      this.engineState,
      id,
      definition,
      phase,
    );
  }
  /** Removes a session engine and its storage; the next start uses the template. */
  private async dropEngine(id: string) {
    return dropEngine(this.host, id);
  }
  /** Releases a sleeping session's engine storage, never a running engine's. */
  async releaseEngine(id: string) {
    return releaseEngine(this.host, id);
  }
  /**
   * Removes the dependency directories setup installed in a sleeping
   * session's checkout, so an archived session keeps only its source; setup
   * runs again when it wakes. Only whole directories Git ignores are removed,
   * and a session without a completed setup keeps everything.
   */
  async releaseDependencies(id: string) {
    return releaseDependencies(this.host, id);
  }
  /**
   * Removes a sleeping archived session's containers, network, built image
   * and data: its data volumes, its engine's shared files and backing
   * services' data. Only data saved as the project's data outlives the
   * archive; restoring the session prepares it again from that data or its
   * seed.
   */
  async releaseArchive(id: string) {
    return releaseArchive(this.host, id);
  }
  /**
   * Removes a sleeping archived session's runtime home and logs; preparing it
   * again creates them afresh. `busy` is checked before each removal.
   */
  async releaseArchivedFiles(id: string, busy: () => boolean) {
    return releaseArchivedFiles(this.host, id, busy);
  }
  /**
   * Removes this installation's labelled containers, networks, volumes and
   * built images whose session no longer exists, and data volumes a
   * session's definition no longer declares. Docker refuses to remove a
   * volume any container still mounts.
   */
  async releaseOrphans() {
    return releaseOrphans(this.host);
  }
  /**
   * Removes dangling images, such as those a rebuilt agent or session image
   * replaced, unless a container still uses them. Only images this
   * installation built or the agent image's own builds are considered, along
   * with engine images and agent base images the workbench no longer uses.
   * With buildx installed, the default builder's cache is kept under 2 GB.
   */
  async pruneImages() {
    return pruneImages(this.host);
  }
  /**
   * Removes archived projects' shared caches; restoring a project builds
   * them again. A cache a container still mounts stays until a later pass.
   */
  async releaseCaches(archivedProjects: Iterable<string>) {
    return releaseCaches(this.host, archivedProjects);
  }
  /** This installation's sessions with their runtime state. */
  private sessionStates() {
    return sessionStates(this.host);
  }
  /** Sleeping sessions whose engine storage still exists. */
  async releasableEngines() {
    return releasableEngines(this.host);
  }
  /**
   * Keeps one template and one ready copy for each preload set environments
   * use, building them one at a time in the background, and removes
   * superseded, unused and partial ones. Engine storage is therefore bounded
   * by awake sessions plus two copies per preload set in use.
   */
  async maintainEngineTemplates(wanted: string[][]) {
    return maintainEngineTemplates(this.host, this.engineState, wanted);
  }
  /** CPU and memory of session containers and the host, for diagnostics. */
  async resourceReport(): Promise<ResourceReport> {
    return resourceReport(this.host);
  }
  /** Bounded storage figures for diagnostics. */
  async storageReport() {
    return storageReport(this.host);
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
    return startPreview(this.host, id, start);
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
    return awaitPreview(this.host, id, services, timeout, signal);
  }
  async stopPreview(id: string) {
    return stopPreview(this.host, id);
  }
  async refreshPreview(id: string, force = false) {
    return refreshPreview(this.host, this.previewChecks, id, force);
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
    return safePath(this.host, id, path, directory);
  }
  async files(id: string, includeIgnored = false) {
    return files(this.host, id, includeIgnored);
  }
  async read(id: string, path: string) {
    return readFile(this.host, id, path);
  }
  async write(id: string, path: string, content: string, version: string) {
    return writeFile(this.host, id, path, content, version);
  }
  codeFiles(
    id: string,
    query: CodeQuery,
    extra: {
      files?: string[];
      position?: { path?: string; line?: number };
    } = {},
  ) {
    return codeFiles(this.host, id, query, extra);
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
    options: {
      timeoutMs?: number;
      /** The definition the result must belong to, checked under the lock. */
      definition?: EnvironmentDefinition;
    } = {},
  ): Promise<ValidationRun> {
    return validate(this.host, id, options);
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
    return validationKey(this.host, id, d);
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
    return logs(this.host, id);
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
