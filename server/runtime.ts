// Trusted Docker boundary. No application, worker or GitHub credential is mounted into a development container.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import {
  idSchema,
  type Environment,
  type EnvironmentDefinition,
  type Project,
  type Session,
} from "../shared/types.ts";
import { command, type WorkerConfig } from "./execution.ts";
import type { CodeQuery } from "./protocol.ts";
import type { ResourceReport } from "./resources.ts";
import type { SourceTransport } from "./sources.ts";
import { dataVolumes, definitionSchema, engineOf } from "./validation.ts";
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
  codeFiles,
  confirmTestsEnded,
  holds,
  files,
  leftTests,
  logs,
  readFile,
  safePath,
  testsMayRun,
  validate,
  validationKey,
  writeFile,
} from "./runtime/files-validation.ts";
import {
  finishUpdate,
  follow,
  followBaseline,
  forgetFollowBaseline,
  invalidateSetup,
  keepFollowBaseline,
  mergeMain,
  pendingFollow,
  savedUpdate,
  settleUpdate,
} from "./runtime/follow.ts";
import {
  ancestor,
  checkpoint,
  checkpointLocked,
  count,
  change,
  diff,
  git,
  gitResult,
  gitSubcommand,
  initialize,
  mergeConflicts,
  mergeHead,
  merging,
  mirrorPath,
  nestedHead,
  probeMerge,
  resolveMergeConflicts,
  restore,
  reviewSnapshot,
  revision,
  stageAll,
  withMirror,
  workTree,
} from "./runtime/git.ts";
import {
  cacheLock,
  idleCacheProjects,
  releaseIdleCaches,
} from "./runtime/idle-caches.ts";
import { prepareSession } from "./runtime/prepare.ts";
import {
  awaitPreview,
  beginPreviewCheck,
  cancelPreviewCheck,
  checkPreview,
  provePreview,
  endingStarts,
  openPreview,
  publicUrl,
  refreshPreview,
  resumePreviewCheck,
  stablePorts,
  startPreview,
  stopPreview,
  stopPreviewChecks,
  stopUnusedPreview,
  waitForPreview,
  type PreviewCheckMap,
} from "./runtime/preview.ts";
import { prunePulledImages } from "./runtime/pulled-images.ts";
import { mountsRefused } from "./runtime/review-dependencies.ts";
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
  defaultEngineImage,
  dependencyChange,
  followLabel,
  hash,
  idleRetentionMs,
  previewStartTimeout,
  projectTmpfs,
  projectVolume,
  rebaseLabel,
  runtimeUser,
  mainRef,
  safeDiff,
  setupCacheSnapshots,
  type AdoptedEngineVolume,
  type CloneSource,
  type EngineTemplate,
  type FollowInput,
  type FollowResult,
  type FollowUpdate,
  type PreparePhase,
  type RuntimeHost,
  type RuntimeState,
  type ValidationOptions,
  type ValidationRun,
} from "./runtime/types.ts";

export {
  idleCacheProjects,
  defaultEngineImage,
  dependencyChange,
  followLabel,
  gitSubcommand,
  hash,
  idleRetentionMs,
  mainRef,
  mountsRefused,
  nestedHead,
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
  config: WorkerConfig;
  run: typeof command;
  constructor(config: WorkerConfig, run = command) {
    this.config = config;
    this.run = run;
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
      exec: (id: string, script: string, mark?: string) =>
        this.exec(id, script, mark),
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
      validationKey: (
        id: string,
        definition: EnvironmentDefinition,
        run?: ValidationOptions["run"],
      ) => this.validationKey(id, definition, run),
      workTree: (id: string) => this.workTree(id),
      merging: (id: string) => this.merging(id),
      stageAll: (id: string) => this.stageAll(id),
      volume: (name: string, owned?: boolean, labels?: string[]) =>
        this.volume(name, owned, labels),
      sessionStates: () => this.sessionStates(),
      engineImage: () => this.engineImage(),
      engineCli: () => this.engineCli(),
      engineVolume: (id: string) => this.engineVolume(id),
      transfer: (image: string, engine: string) => this.transfer(image, engine),
      freeSpace: () => this.freeSpace(),
      templates: () => this.templates(),
      isBuildingTemplate: () => !!this.templateBuild,
      initialize: (id: string, source?: CloneSource) =>
        this.initialize(id, source),
      clonedBranch: (id: string) => this.clonedBranch(id),
      mergeHead: (id: string) => this.mergeHead(id),
      mergeConflicts: (id: string) => this.mergeConflicts(id),
      revision: (id: string) => this.revision(id),
      checkpointLocked: (id: string, label: string, message?: string) =>
        this.checkpointLocked(id, label, message),
      probeMerge: (id: string, rev: string) => this.probeMerge(id, rev),
      ancestor: (id: string, anc: string, descendant: string) =>
        this.ancestor(id, anc, descendant),
      count: (id: string, from: string, to: string) => this.count(id, from, to),
      settleUpdate: (id: string) => this.settleUpdate(id),
      invalidateSetup: (id: string, from: string, extra?: string[]) =>
        this.invalidateSetup(id, from, extra),
      prepareData: (
        id: string,
        definition: EnvironmentDefinition,
        project: Project,
      ) => this.prepareData(id, definition, project),
      cacheArgs: (projectId: string, declared?: string[]) =>
        this.cacheArgs(projectId, declared),
      pathArgs: (image: string, first?: string[]) =>
        this.pathArgs(image, first),
      engineClientArgs: (id: string) => this.engineClientArgs(id),
      startEngine: (
        id: string,
        definition: EnvironmentDefinition,
        restarted: boolean,
        phase?: PreparePhase,
        engineData?: Promise<void>,
      ) => this.startEngine(id, definition, restarted, phase, engineData),
      provisionEngineData: (
        id: string,
        definition: EnvironmentDefinition,
        phase: PreparePhase,
      ) => this.provisionEngineData(id, definition, phase),
      adoptEngineVolume: (
        id: string,
        state: RuntimeState,
        adopted?: AdoptedEngineVolume,
      ) => this.adopt(id, state, adopted),
      setupCache: (
        id: string,
        projectId: string,
        definition: EnvironmentDefinition,
      ) => this.setupCache(id, projectId, definition),
      restoreSetupCache: (
        id: string,
        cache: string,
        definition: EnvironmentDefinition,
      ) => this.restoreSetupCache(id, cache, definition),
      saveSetupCache: (
        id: string,
        cache: string,
        definition: EnvironmentDefinition,
      ) => this.saveSetupCache(id, cache, definition),
      publicUrl: (id: string, port: number) => this.publicUrl(id, port),
      stablePorts: (
        id: string,
        ports: number[],
        previous?: Record<string, number>,
      ) => this.stablePorts(id, ports, previous),
      startPreview: (id: string, start: string) => this.startPreview(id, start),
      stopPreview: (id: string) => this.stopPreview(id),
      refreshPreview: (id: string, force?: boolean) =>
        this.refreshPreview(id, force),
      waitForPreview: (id: string) => this.waitForPreview(id),
      sleepLocked: (id: string) => this.sleepLocked(id),
      beginPreviewCheck: (
        id: string,
        state: RuntimeState,
        timeout: number,
        timeoutKey?: string,
      ) => this.beginPreviewCheck(id, state, timeout, timeoutKey),
      resumePreviewCheck: (id: string) => this.resumePreviewCheck(id),
      cancelPreviewCheck: (id: string) => this.cancelPreviewCheck(id),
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
    return git(this.host, id, args, input);
  }
  gitResult(id: string, args: string[], input?: string) {
    return gitResult(this.host, id, args, input);
  }
  mirror(remote: string) {
    return mirrorPath(this.host, remote);
  }
  async withMirror<T>(
    remote: string,
    token: string | undefined,
    fn: (mirror: string) => Promise<T>,
    timeout?: number,
  ) {
    return withMirror(this.host, remote, token, fn, timeout);
  }
  /** Takes the default branch `initialize` cloned, for the state it saves. */
  private clonedBranch(id: string): { defaultBranch?: string } {
    const defaultBranch = this.clonedBranches.get(id);
    this.clonedBranches.delete(id);
    return defaultBranch ? { defaultBranch } : {};
  }
  async initialize(id: string, source?: CloneSource) {
    return initialize(this.host, this.clonedBranches, id, source);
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
          definition: environment.definition,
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
      if (found.code)
        await this.docker([
          "network",
          "create",
          ...this.labelArgs(id),
          network,
        ]);
      return state;
    });
  }
  async prepare(
    session: Session,
    environment: Environment,
    project: Project,
    source?: SourceTransport,
    phase: PreparePhase = () => {},
    options: { fullPreviewWait?: boolean; deferPreview?: boolean } = {},
  ) {
    return prepareSession(
      this.host,
      session,
      environment,
      project,
      source,
      phase,
      options,
    );
  }
  private cancelPreviewCheck(id: string) {
    cancelPreviewCheck(this.previewChecks, id);
  }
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
  async waitForPreview(id: string) {
    return waitForPreview(this.host, this.previewChecks, id);
  }
  /** Starts a stopped preview; `retry` also one that failed. */
  async openPreview(id: string, retry = false) {
    return openPreview(this.host, this.previewChecks, id, retry);
  }
  async checkPreview(id: string, options: { start: boolean }) {
    return checkPreview(this.host, this.previewChecks, id, options);
  }
  /** Starts the preview anew; the application's own failure, if any. */
  async provePreview(id: string, signal?: AbortSignal) {
    return provePreview(this.host, this.previewChecks, id, signal);
  }
  async stopUnusedPreview(
    id: string,
    permit: Parameters<typeof stopUnusedPreview>[3],
  ) {
    return stopUnusedPreview(this.host, this.previewChecks, id, permit);
  }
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
  async maintainSetupCaches(archivedProjects: Iterable<string>) {
    return maintainSetupCaches(this.host, archivedProjects);
  }
  async volume(name: string, owned = true, labels: string[] = []) {
    return volume(this.host, name, owned, labels);
  }
  helper(mounts: string[], command: string[]) {
    return helper(this.host, mounts, command);
  }
  copyVolume(from: string, to: string) {
    return copyVolume(this.host, from, to);
  }
  async prepareData(
    id: string,
    definition: EnvironmentDefinition,
    project: Project,
  ) {
    return prepareData(this.host, id, definition, project);
  }
  async cacheArgs(projectId: string, declared: string[] = []) {
    return this.lock(cacheLock(projectId), () =>
      cacheArgs(this.host, projectId, declared),
    );
  }
  publicUrl(id: string, port: number) {
    return publicUrl(id, port);
  }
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
  async pathArgs(image: string, first: string[] = []) {
    return pathArgs(this.host, image, first);
  }
  async engineClientArgs(id: string) {
    return engineClientArgs(this.host, id);
  }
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
  async preload(engine: string, images: string[], phase: PreparePhase) {
    return preload(this.host, engine, images, phase);
  }
  async transfer(image: string, engine: string) {
    return transfer(this.host, image, engine);
  }
  async hostImages(images: string[]) {
    return hostImages(this.host, images);
  }
  async freeSpace(): Promise<Record<string, number | undefined>> {
    return freeSpace(this.host);
  }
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
  async templateKey(images: string[]) {
    return templateKey(this.host, images);
  }
  async withEngineTemplate<T>(
    images: string[],
    phase: PreparePhase,
    fn: (template: EngineTemplate) => Promise<T>,
  ) {
    return withEngineTemplate(this.host, images, phase, fn);
  }
  async cloneEngineData(from: string, to: string) {
    return cloneEngineData(this.host, from, to);
  }
  async recoverEngineCopies() {
    return recoverEngineCopies(this.host);
  }
  engineVolume(id: string) {
    return engineVolume(this.host, id);
  }
  private async adopt(
    id: string,
    state: RuntimeState,
    adopted?: AdoptedEngineVolume,
  ) {
    return adoptEngineVolume(this.host, this.engineState, id, state, adopted);
  }
  async provisionEngineData(
    id: string,
    definition: EnvironmentDefinition,
    phase: PreparePhase,
  ) {
    return provisionEngineData(
      this.host,
      this.engineState,
      id,
      definition,
      phase,
    );
  }
  private async dropEngine(id: string) {
    return dropEngine(this.host, id);
  }
  async releaseEngine(id: string) {
    return releaseEngine(this.host, id);
  }
  async releaseDependencies(id: string, permit?: () => Promise<boolean>) {
    return releaseDependencies(this.host, id, permit);
  }
  async releaseArchive(id: string) {
    return releaseArchive(this.host, id);
  }
  async releaseArchivedFiles(id: string, busy: () => boolean) {
    return releaseArchivedFiles(this.host, id, busy);
  }
  async releaseOrphans() {
    return releaseOrphans(this.host);
  }
  async pruneImages() {
    return pruneImages(this.host);
  }
  async prunePulledImages(
    inUse: string[] | undefined,
    archivedSessions: Iterable<string>,
  ) {
    return prunePulledImages(this.host, inUse, archivedSessions);
  }
  async releaseCaches(archivedProjects: Iterable<string>) {
    return releaseCaches(this.host, archivedProjects);
  }
  async releaseIdleCaches(
    projects: Iterable<string>,
    idleSessions: (project: string) => Promise<string[] | undefined>,
  ) {
    return releaseIdleCaches(this.host, projects, idleSessions);
  }
  private sessionStates() {
    return sessionStates(this.host);
  }
  async releasableEngines() {
    return releasableEngines(this.host);
  }
  async maintainEngineTemplates(wanted: string[][]) {
    return maintainEngineTemplates(this.host, this.engineState, wanted);
  }
  async resourceReport(): Promise<ResourceReport> {
    return resourceReport(this.host);
  }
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
      if (
        !this.testsMayRun(target.session.id) &&
        (await this.alive(target.session.id))
      )
        return { state, error: target.environment.error };
    }
    const prepared = await this.prepareChecked(target, source, undefined, {
      deferPreview: true,
    });
    ensure(
      !this.testsMayRun(target.session.id),
      prepared.error ?? leftTests,
      409,
    );
    return prepared;
  }
  async startPreview(id: string, start: string) {
    return startPreview(this.host, id, start);
  }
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
  async reviewSnapshot(id: string, directory: string, rev: string) {
    return reviewSnapshot(this.host, id, directory, rev);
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
          state.preloadedImages = undefined;
        }
        state.status = "sleeping";
        state.services = [];
        state.generation++;
      } else if (
        state.definition.start !== definition.start ||
        state.definition.setup !== definition.setup ||
        state.definition.refresh !== definition.refresh ||
        state.definition.refreshOnPrepare !== definition.refreshOnPrepare ||
        !!state.definition.previewAlwaysOn !== !!definition.previewAlwaysOn ||
        JSON.stringify(state.definition.setupCache) !==
          JSON.stringify(definition.setupCache) ||
        state.preview?.status === "starting"
      ) {
        // Without a running container there is nothing to end.
        await this.stopPreview(id).catch(() => {});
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
    return checkpoint(this.host, id, label, message);
  }
  private async checkpointLocked(id: string, label: string, message?: string) {
    return checkpointLocked(this.host, id, label, message);
  }
  async merging(id: string) {
    return merging(this.host, id);
  }
  async revision(id: string) {
    return revision(this.host, id);
  }
  private async stageAll(id: string) {
    return stageAll(this.host, id);
  }
  async mergeHead(id: string): Promise<string | undefined> {
    return mergeHead(this.host, id);
  }
  async mergeConflicts(id: string) {
    return mergeConflicts(this.host, id);
  }
  async mergeMain(id: string, rev: string, branch = "main") {
    return mergeMain(this.host, id, rev, branch);
  }
  async pendingFollow(id: string) {
    return pendingFollow(this.host, id);
  }
  async probeMerge(id: string, rev: string) {
    return probeMerge(this.host, id, rev);
  }
  private async ancestor(id: string, anc: string, descendant: string) {
    return ancestor(this.host, id, anc, descendant);
  }
  async follow(id: string, input: FollowInput): Promise<FollowResult> {
    return follow(this.host, id, input);
  }
  followBaseline(id: string, sourceId: string): string | undefined {
    return followBaseline(this.host, id, sourceId);
  }
  keepFollowBaseline(id: string, sourceId: string, rev: string) {
    return keepFollowBaseline(this.host, id, sourceId, rev);
  }
  forgetFollowBaseline(id: string) {
    return forgetFollowBaseline(this.host, id);
  }
  savedUpdate(id: string): FollowUpdate | undefined {
    return savedUpdate(this.host, id);
  }
  private async settleUpdate(id: string) {
    return settleUpdate(this.host, id);
  }
  private async count(id: string, from: string, to: string) {
    return count(this.host, id, from, to);
  }
  private async invalidateSetup(
    id: string,
    from: string,
    extra: string[] = [],
  ) {
    return invalidateSetup(this.host, id, from, extra);
  }
  async finishUpdate(
    id: string,
    branch: string,
    update: FollowUpdate,
    resolved: string[],
  ) {
    return finishUpdate(this.host, id, branch, update, resolved);
  }
  async resolveMergeConflicts(id: string, paths: string[]) {
    return resolveMergeConflicts(this.host, id, paths);
  }
  /** What one commit changes against another, comparable across bases. */
  async change(id: string, base: string, revision: string) {
    return change(this.host, id, base, revision);
  }
  async diff(id: string, delivered?: { from: string; to: string }) {
    return diff(this.host, id, delivered);
  }
  async restore(id: string, rev: string, baseRevision?: string) {
    return restore(this.host, id, rev, baseRevision);
  }
  async validate(
    id: string,
    options: ValidationOptions = {},
  ): Promise<ValidationRun> {
    const run = validate(this.host, id, options);
    return options.signal
      ? endingStarts(this.host, this.previewChecks, id, options.signal, run)
      : run;
  }
  /** Pre-merge tests, or ones a stopped worker left, may still be running. */
  testsMayRun(id: string) {
    return testsMayRun(this, id);
  }
  /** Whether the session's runtime container is running. */
  async alive(id: string) {
    const r = await this.run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      this.name(id),
    ]);
    return !r.code && r.stdout.trim() === "true";
  }
  async workTree(id: string) {
    return workTree(this.host, id);
  }
  async holds(id: string, revision: string) {
    return holds(this.host, id, revision);
  }
  private async validationKey(
    id: string,
    d: EnvironmentDefinition,
    run?: ValidationOptions["run"],
  ) {
    return validationKey(this.host, id, d, run);
  }
  async exec(id: string, script: string, mark?: string) {
    ensure(!this.testsMayRun(id), leftTests, 409);
    // Only the script's own end prints this line; Docker's failure doesn't.
    const line = `workbench-ended-${randomUUID()}:`;
    const r = await this.run("docker", [
      "exec",
      ...(mark ? ["-e", `${mark}=1`] : []),
      this.name(id),
      "sh",
      "-c",
      ...(mark
        ? [
            'sh -c "$2"; c=$?; printf "\\n%s%s\\n" "$1" "$c" >&2; exit "$c"',
            "exec",
            line,
          ]
        : []),
      script,
    ]);
    const [stderr, said] = r.stderr.split(line);
    return {
      code: r.code,
      output: redact(r.stdout + "\n" + stderr).slice(-100_000),
      ended: said?.trim() === String(r.code),
    };
  }
  async logs(id: string) {
    return logs(this.host, id);
  }
  async sleep(id: string) {
    return this.lock(id, () => this.sleepLocked(id));
  }
  private async sleepLocked(id: string) {
    const s = this.state(id);
    if (!s) return;
    this.cancelPreviewCheck(id);
    for (const suffix of this.containers(s.definition))
      await this.run("docker", ["stop", "--time", "10", this.name(id, suffix)]);
    await confirmTestsEnded(this.host, id);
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
      preloadedImages: undefined,
      preview: { status: "none" },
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
