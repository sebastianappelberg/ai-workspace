import { DomainError, ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import type { ArtifactContent, ArtifactWrite } from "../shared/artifacts.ts";
import type {
  Artifact,
  CiReport,
  Delivery,
  Environment,
  Execution,
  Job,
  Message,
  Model,
  Origin,
  Project,
  Provider,
  Session,
  SessionLive,
  SessionView,
  TokenUsage,
} from "../shared/types.ts";
import type { SessionDelivery } from "./authority.ts";
import { createArtifacts, type Artifacts } from "./domain/artifacts.ts";
import {
  createConversation,
  type Conversation,
} from "./domain/conversation.ts";
import { createDeliveries, type Deliveries } from "./domain/deliveries.ts";
import {
  createDeliveryPublication,
  type DeliveryPublication,
} from "./domain/delivery-publication.ts";
import {
  createEnvironment,
  type EnvironmentDomain,
} from "./domain/environment.ts";
import {
  gistOf,
  holdLimited,
  inferIntent,
  latestCi,
  leased,
  openDelivery,
  openDeliveryStatuses,
  ownerControls,
  pauseRetryAt,
  publicDelivery,
  publicExecution,
  redactArtifact,
  replyLimit,
  systemMessage,
  turnOf,
} from "./domain/helpers.ts";
import { createModels, type Models } from "./domain/models.ts";
import { createReports, type Reports } from "./domain/reports.ts";
import { createScheduler, type Scheduler } from "./domain/scheduler.ts";
import { createSessions, type Sessions } from "./domain/sessions.ts";
import { createTurns, type Turns } from "./domain/turns.ts";
import type {
  ActivityInput,
  ArtifactInput,
  AskWorkspace,
  CheckpointInput,
  CompleteResult,
  CreateSessionInput,
  DeliveryFeedbackInput,
  DeliveryUpdateInput,
  MessageInput,
} from "./domain/types.ts";
import { createLanding, type Landing } from "./domain/landing.ts";
import { createMetrics, type MetricsQuery } from "./domain/metrics.ts";
import { createViews, type Views } from "./domain/views.ts";
import {
  createWorkerStatus,
  type WorkerStatus,
} from "./domain/worker-status.ts";
import { createOperations, type Operations } from "./operations.ts";
import type {
  DeliveryTarget,
  FollowReport,
  SessionRetention,
  TurnState,
  Work,
} from "./protocol.ts";
import { createRepositoryOperations } from "./repository-operations.ts";
import { signals } from "./signals.ts";
import type { Store } from "./store.ts";

export {
  DomainError,
  ensure,
  redact,
  redactArtifact,
  replyLimit,
  gistOf,
  pauseRetryAt,
  inferIntent,
  openDeliveryStatuses,
  ownerControls,
  holdLimited,
};
export type { AskWorkspace };

export class Domain {
  /** Installed by the shared Workspace action layer. Runs in the publication transaction. */
  registerProposal?: (artifact: Artifact, raw: string) => string | void;
  proposeDefinition?: (
    e: Execution,
    definition: Project["definition"],
  ) => { id: string; artifactId: string };
  /** Installed by the Workspace: starts a Workspace session for work without a project. */
  askWorkspace?: AskWorkspace;
  /** Installed by automations: the recovery tick fires due schedules. */
  tick?: (at?: Date) => void;
  /** Long environment operations the owner requested (server/operations.ts). */
  readonly operations: Operations;
  readonly repositoryCreations: ReturnType<typeof createRepositoryOperations>;
  /** Refuses a change to a session's environment while an operation runs. */
  ensureNotProving(s: Session) {
    this.operations.ensureIdle(s);
  }
  private readonly worker: WorkerStatus;
  private readonly models: Models;
  private readonly artifacts: Artifacts;
  private readonly environment: EnvironmentDomain;
  private readonly sessions: Sessions;
  private readonly reports: Reports;
  private readonly views: Views;
  private readonly workMetrics: ReturnType<typeof createMetrics>;
  private readonly conversation: Conversation;
  private readonly deliveries: Deliveries;
  private readonly landing: Landing;
  private readonly deliveryPublication: DeliveryPublication;
  private readonly turns: Turns;
  private readonly scheduler: Scheduler;
  store: Store;
  constructor(store: Store) {
    this.store = store;
    this.worker = createWorkerStatus(store, { recover: () => this.recover() });
    this.models = createModels(store, this.worker);
    this.artifacts = createArtifacts(store, {
      registerProposal: (a, raw) => this.registerProposal?.(a, raw),
    });
    this.environment = createEnvironment(store, {
      checkpoint: (s, input) => this.artifacts.checkpoint(s, input),
      invalidate: (s) => this.invalidate(s),
    });
    this.sessions = createSessions(store, this.models, this.artifacts, {
      wakeParent: (id) => this.reports.wakeParent(id),
      pendingMerge: (id) => this.pendingMerge(id),
      openOperation: (id) => this.operations.open(id),
      configuringEnvironment: (id) => this.operations.isConfiguring(id),
      requestDelivery: (id, owner, messageId, mode) =>
        this.requestDelivery(id, owner, messageId, mode),
      enqueue: (s, m, kind, delivery, parent, reviewAndFix) =>
        this.enqueue(s, m, kind, delivery, parent, reviewAndFix),
    });
    this.reports = createReports(store, this.sessions, {
      enqueue: (s, m, kind) => this.enqueue(s, m, kind),
      awaitingLimit: (s) => this.awaitingLimit(s),
    });
    this.views = createViews(store, this.sessions, this.worker, {
      landsAfter: (d) => this.landing.landsAfter(d),
    });
    this.workMetrics = createMetrics(store);
    this.conversation = createConversation(store, this.sessions);
    this.deliveries = createDeliveries(
      store,
      {
        sessions: this.sessions,
        artifacts: this.artifacts,
        reports: this.reports,
      },
      {
        enqueue: (s, m, kind, delivery, parent, reviewAndFix) =>
          this.enqueue(s, m, kind, delivery, parent, reviewAndFix),
      },
    );
    this.operations = createOperations(store, this);
    this.repositoryCreations = createRepositoryOperations(store);
    this.landing = createLanding(store, {
      deliveries: this.deliveries,
      models: this.models,
      operations: this.operations,
    });
    this.deliveryPublication = createDeliveryPublication(
      store,
      {
        sessions: this.sessions,
        deliveries: this.deliveries,
        landing: this.landing,
        operations: this.operations,
      },
      { recover: () => this.recover() },
    );
    this.turns = createTurns(
      store,
      {
        worker: this.worker,
        models: this.models,
        artifacts: this.artifacts,
        environment: this.environment,
        sessions: this.sessions,
        reports: this.reports,
        deliveries: this.deliveries,
        landing: this.landing,
      },
      { recover: () => this.recover() },
    );
    this.scheduler = createScheduler(store, {
      models: this.models,
      environment: this.environment,
      reports: this.reports,
      conversation: this.conversation,
      deliveries: this.deliveries,
      landing: this.landing,
      turns: this.turns,
      operations: this.operations,
      repositoryCreations: this.repositoryCreations,
    });
    signals(store).subscribe("report-to-origin", (signal) =>
      this.reports.reportToOrigin(signal),
    );
    this.models.seedSettings();
    // Selections saved earlier may not fit the catalog already stored.
    this.models.applyCatalogDefaults();
  }
  resolveModel(model: Model, kind?: Execution["kind"]): Model {
    return this.models.resolveModel(model, kind);
  }
  supportedModel(model: Model): Model {
    return this.models.supported(model);
  }
  applyCatalogDefaults() {
    this.models.applyCatalogDefaults();
  }
  failingLogins(owner: string): string[] {
    return this.models.failingLogins(owner);
  }
  defaultModel(owner: string): Model {
    return this.models.defaultModel(owner);
  }
  defaultReviewModel(owner: string): Model {
    return this.models.defaultReviewModel(owner);
  }
  defaultAutomationModel(): Model {
    return this.models.defaultAutomationModel();
  }
  archive(id: string, owner: string, archived: boolean): Session {
    return this.sessions.archive(id, owner, archived);
  }
  archiveSelfBlocker(s: Session): string | undefined {
    return this.sessions.archiveSelfBlocker(s);
  }
  archiveProject(id: string, owner: string, archived: boolean): Project {
    return this.sessions.archiveProject(id, owner, archived);
  }
  project(id: string, owner: string): Project {
    return this.sessions.project(id, owner);
  }
  session(id: string, owner: string): Session {
    return this.sessions.session(id, owner);
  }
  createProject(owner: string, name: string): Project {
    return this.sessions.createProject(owner, name);
  }
  workspace(owner: string): Project {
    return this.sessions.workspace(owner);
  }
  inWorkspace(s: Session) {
    return this.sessions.inWorkspace(s);
  }
  openSubSessions(s: Session): Session[] {
    return this.sessions.openSubSessions(s);
  }
  isSubSessionOf(s: Session, ancestorId: string) {
    return this.sessions.isSubSessionOf(s, ancestorId);
  }
  createSession(owner: string, input: CreateSessionInput): Session {
    return this.sessions.createSession(owner, input);
  }
  touch(s: Session) {
    this.sessions.touch(s);
  }
  message(id: string, owner: string, input: MessageInput): Message {
    return this.sessions.message(id, owner, input);
  }
  requestSessionDelivery(
    sessionId: string,
    owner: string,
    action: SessionDelivery,
    acting: { e: Execution; origin: Origin | undefined },
    from: Origin | undefined,
    fromSession?: Message["fromSession"],
  ): Delivery | undefined {
    return this.deliveries.requestSessionDelivery(
      sessionId,
      owner,
      action,
      acting,
      from,
      fromSession,
    );
  }
  pendingMerge(sessionId: string) {
    return this.deliveries.pendingMerge(sessionId);
  }
  resumesDelivery(sessionId: string, message?: { build: boolean }) {
    return this.deliveries.resumesDelivery(sessionId, message);
  }
  openDelivery(sessionId: string) {
    return openDelivery(this.store, sessionId);
  }
  /** Whether a reviewed delivery will be published without its owner. */
  publishable(d: Delivery, s: Session) {
    return this.landing.publishable(d, s);
  }
  /** The session whose merge lands before this approved one, if any. */
  landsAfter(d: Delivery | undefined) {
    return this.landing.landsAfter(d);
  }
  /** Stops a reviewed delivery whose publication isn't claimed yet. */
  stopReadyDelivery(id: string, error: string) {
    this.deliveries.stopReady(id, error);
  }
  interruptedDelivery(sessionId: string) {
    return this.deliveries.interruptedDelivery(sessionId);
  }
  reconcileDeliveries(sessionId?: string) {
    this.deliveries.reconcileDeliveries(sessionId);
  }
  cancelDelivery(id: string, owner: string, requestId: string) {
    return this.deliveries.cancelDelivery(id, owner, requestId);
  }
  deliveryHeld(sessionId: string) {
    return this.deliveries.deliveryHeld(sessionId);
  }
  enqueue(
    s: Session,
    m: Message,
    kind: Execution["kind"],
    delivery?: Delivery,
    parent?: Execution,
    reviewAndFix = false,
  ) {
    return this.turns.enqueue(s, m, kind, delivery, parent, reviewAndFix);
  }
  publicExecution(e: Execution) {
    return publicExecution(e);
  }
  publicDelivery<T extends Delivery | undefined>(d: T): T {
    return publicDelivery(d);
  }
  requestDelivery(
    id: string,
    owner: string,
    messageId?: string,
    mode: "draft_pr" | "merge_main" = "draft_pr",
    origin?: Origin,
  ) {
    return this.deliveries.requestDelivery(id, owner, messageId, mode, origin);
  }
  requestMerge(id: string, owner: string, requestId: string, origin?: Origin) {
    return this.deliveries.requestMerge(id, owner, requestId, origin);
  }
  reintegrateMain(id: string, mainRevision?: string) {
    return this.deliveries.reintegrateMain(id, mainRevision);
  }
  authorized(d: Delivery, s: Session) {
    return this.deliveries.authorized(d, s);
  }
  stopUnauthorized(d: Delivery, stepEnded = false) {
    return this.deliveries.stopUnauthorized(d, stepEnded);
  }
  deliveryTargets(ownerLogin?: string): DeliveryTarget[] {
    return this.deliveryPublication.deliveryTargets(ownerLogin);
  }
  recordCi(id: string, report: CiReport) {
    return this.deliveryPublication.recordCi(id, report);
  }
  latestCi(sessionId: string) {
    return latestCi(this.store, sessionId);
  }
  claimDelivery(id: string, ownerLogin?: string) {
    return this.deliveryPublication.claimDelivery(id, ownerLogin);
  }
  renewDelivery(id: string, token: string) {
    return this.deliveryPublication.renewDelivery(id, token);
  }
  recordSquash(
    id: string,
    token: string,
    squash: NonNullable<Delivery["squash"]>,
  ) {
    return this.deliveryPublication.recordSquash(id, token, squash);
  }
  updateDelivery(id: string, b: DeliveryUpdateInput): Delivery {
    return this.deliveryPublication.updateDelivery(id, b);
  }
  ensureReviewAvailable(s: Session) {
    this.deliveries.ensureReviewAvailable(s);
  }
  requestReviewFix(
    id: string,
    owner: string,
    requestId: string,
    origin?: Origin,
  ) {
    return this.deliveries.requestReviewFix(id, owner, requestId, origin);
  }
  retryDeliveryReview(
    id: string,
    owner: string,
    requestId: string,
    origin?: Origin,
  ) {
    return this.deliveries.retryDeliveryReview(id, owner, requestId, origin);
  }
  pendingTitles(limit = 5): { sessionId: string; prompt: string }[] {
    return this.sessions.pendingTitles(limit);
  }
  generatedTitle(id: string, title?: string, usage?: TokenUsage) {
    return this.sessions.generatedTitle(id, title, usage);
  }
  claimWork(): Work | null {
    return this.scheduler.claimWork();
  }
  claim(): Job | null {
    return this.scheduler.claim();
  }
  retention(sessionId: string, executionIds: string[]): SessionRetention {
    return this.conversation.retention(sessionId, executionIds);
  }
  turnOf(e: Execution): TurnState {
    return turnOf(e);
  }
  saveTurn(id: string, token: string, turn: TurnState) {
    return this.turns.saveTurn(id, token, turn);
  }
  setArchiveSelf(executionId: string, archiveSelf: boolean) {
    return this.turns.setArchiveSelf(executionId, archiveSelf);
  }
  /** The session with its queued turns paused, as archiving leaves them. */
  held(s: Session) {
    return this.sessions.held(s);
  }
  /** Whether a queued turn will start in the session by itself. */
  awaitingTurn(s: Session) {
    return this.scheduler.awaitingTurn(s);
  }
  /** The session's runs that resume by themselves after a provider limit. */
  awaitingLimit(s: Session) {
    return this.scheduler.awaitingLimit(s);
  }
  limitReset(provider: Provider) {
    this.scheduler.limitReset(provider);
  }
  /** Whether its latest pause is a provider limit it resumes from by itself. */
  limitPaused(s: Session) {
    return this.scheduler.limitPaused(s);
  }
  /** Whether that pause is a provider limit, but it waits for Resume. */
  limitHeld(s: Session) {
    return this.scheduler.limitHeld(s);
  }
  resumeLimited() {
    this.scheduler.resumeLimited();
  }
  recover() {
    this.scheduler.recover();
  }
  leased(id: string, token: string) {
    return leased(this.store, id, token);
  }
  heartbeat(
    id: string,
    token: string,
    progress?: string,
    reply?: string,
    activity: ActivityInput[] = [],
  ) {
    return this.turns.heartbeat(id, token, progress, reply, activity);
  }
  complete(id: string, token: string, result: CompleteResult) {
    return this.turns.complete(id, token, result);
  }
  awaitSubSessions(
    parent: Session,
    e: Execution,
    origin: Origin | undefined,
    sessionIds: string[],
  ) {
    return this.reports.awaitSubSessions(parent, e, origin, sessionIds);
  }
  wakeParent(sessionId: string) {
    return this.reports.wakeParent(sessionId);
  }
  reportToWorkspace(
    ownerId: string,
    origin: { sessionId: string; requestedAt?: string },
    outcome: string,
  ) {
    this.reports.reportToWorkspace(ownerId, origin, outcome);
  }
  systemMessage(s: Session, content: string, intent: Message["intent"]) {
    return systemMessage(this.store, s, content, intent);
  }
  checkpoint(s: Session, input: CheckpointInput) {
    return this.artifacts.checkpoint(s, input);
  }
  artifact(s: Session, input: ArtifactInput) {
    return this.artifacts.artifact(s, input);
  }
  systemArtifact(
    s: Session,
    stream: string,
    input: ArtifactContent & { executionId?: string },
  ) {
    return this.artifacts.systemArtifact(s, stream, input);
  }
  publishArtifact(executionId: string, leaseToken: string, raw: ArtifactWrite) {
    return this.artifacts.publishArtifact(executionId, leaseToken, raw);
  }
  interrupt(id: string, owner: string, handoff = false) {
    return this.turns.interrupt(id, owner, handoff);
  }
  resume(
    id: string,
    owner: string,
    models?: Partial<Pick<Session, "model" | "reviewModel">>,
  ) {
    return this.turns.resume(id, owner, models);
  }
  releaseControl(id: string, owner: string) {
    return this.turns.releaseControl(id, owner);
  }
  requeue(e: Execution) {
    return this.turns.requeue(e);
  }
  followFor(s: Session, point: "turn" | "wake", e?: Execution) {
    return this.environment.followFor(s, point, e);
  }
  applyFollow(s: Session, report: FollowReport, executionId?: string) {
    return this.environment.applyFollow(s, report, executionId);
  }
  markDefinition(
    s: Session,
    definition: unknown,
    by: "owner" | "agent",
    also: Partial<Environment> = {},
  ) {
    this.environment.markDefinition(s, definition, by, also);
  }
  invalidate(s: Session) {
    this.deliveries.invalidate(s);
  }
  view(id: string, owner: string): SessionView {
    return this.views.view(id, owner);
  }
  live(
    id: string,
    owner: string,
    executionId: string,
    from: number,
    generation?: number,
  ): SessionLive {
    return this.views.live(id, owner, executionId, from, generation);
  }
  sessionDiagnostics(id: string, owner: string) {
    return this.views.sessionDiagnostics(id, owner);
  }
  deliveryFeedback(id: string, feedback: DeliveryFeedbackInput) {
    return this.deliveries.deliveryFeedback(id, feedback);
  }
  usage(projectId: string) {
    return this.views.usage(projectId);
  }
  announceWorker<T>(also: () => T): T {
    return this.worker.announceWorker(also);
  }
  reportWorker(report: Record<string, unknown>) {
    this.worker.reportWorker(report);
  }
  checkWorker() {
    this.worker.checkWorker();
  }
  workerStatus() {
    return this.worker.workerStatus();
  }
  /** What the owner's sessions cost and how they ended, as figures only. */
  metrics(owner: string, query?: MetricsQuery) {
    if (query?.projectId) this.project(query.projectId, owner);
    return this.workMetrics(owner, query);
  }
  diagnostics(id: string, owner: string) {
    return this.views.diagnostics(id, owner);
  }
}
