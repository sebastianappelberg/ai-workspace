// The owner's actions, shared by the owner routes and the Workspace agent's
// tools so both pass exactly the same checks.
import { z } from "zod";
import { harnessIds, perHarness } from "../shared/harnesses.ts";
import { Store, entity, now } from "./store.ts";
import { Domain, DomainError, ensure, redact } from "./domain.ts";
import type { Gateway } from "./gateway.ts";
import { deliverySignal } from "./signals.ts";
import {
  workerCalls,
  type EnvironmentReport,
  type Input,
  type Output,
  type WorkerCallName,
  type WorkerCalls,
  newRepositorySchema,
  repositoryRetrySchema,
} from "./protocol.ts";
import { statusKey, type GitHubConnection } from "./github.ts";
import { createConnections, OperationsData } from "./connections/index.ts";
import { connectionsHost } from "./connections-host.ts";
import { createAutomations } from "./automations.ts";
import { createSnippets, ensureFits, filledLimits } from "./snippets.ts";
import { projectPatch } from "./validation.ts";
import { canonicalJson } from "../contract/approvals.ts";
import { idSchema, modelSchema } from "../shared/types.ts";
import type { Config } from "./auth.ts";
import { may } from "./authority.ts";
import { changeHostSettings, type hostSettingsPatch } from "./host-update.ts";
import type {
  DefinitionValidation,
  Delivery,
  Environment,
  Execution,
  ListedSession,
  Origin,
  Project,
  RecentMerge,
  Session,
  Settings,
} from "../shared/types.ts";
const openDeliveryStatuses: Delivery["status"][] = [
  "integrating",
  "awaiting_input",
  "reviewing",
  "repairing",
  "testing",
  "ready",
  "draft",
  "checks",
  "blocked",
  "owner_review",
];
export const sessionPatch = z.object({
  title: z.string().trim().min(1).max(100).optional(),
  model: modelSchema.optional(),
  /** null removes the session's own, so its next review picks one. */
  reviewModel: modelSchema.nullable().optional(),
  readOnly: z.boolean().optional(),
  contextDocumentIds: z.array(idSchema).max(100).optional(),
});
export const settingsPatch = z.object({
  // A client from before a harness was added leaves its default as it is.
  providers: z.object(perHarness(() => modelSchema.optional())),
  review: modelSchema,
  automation: modelSchema.optional(),
  defaultProvider: z.enum(harnessIds).optional(),
  balanceProviders: z.boolean().optional(),
  capacity: z.number().int().min(1).max(16),
  /** Stops new automation runs; runs in progress continue. */
  automationsPaused: z.boolean().optional(),
});
export type Actions = ReturnType<typeof createActions>;
export const projectCreateSchema = projectPatch
  .extend({
    name: z.string().trim().min(1).max(100),
    requestId: idSchema.optional(),
    newRepository: newRepositorySchema.optional(),
  })
  .refine(
    (b) => !b.newRepository || (!!b.requestId && !b.sources?.length),
    "Creating a repository needs a requestId and cannot also select existing repositories",
  );
export function createActions(
  store: Store,
  domain: Domain,
  gateway: Gateway,
  github?: GitHubConnection,
  operationsData = new OperationsData(),
  config?: Config,
) {
  const { operations, platforms, reads, batches, approvals, access, jobs } =
    createConnections(connectionsHost(store, domain, github), operationsData);
  // A changed source credential is listed with again at once.
  store.observe("meta", (before, after) => {
    if (after.id === statusKey && before?.value !== after.value)
      platforms.sourceCredentialChanged();
  });
  // A project made, archived or restored, or its sources changed: what its
  // owner's sources reach is listed again at once.
  store.observe("projects", (before, after) => {
    const remotes = (p?: Project) =>
      p && !p.archivedAt ? p.sources.map((r) => r.remote ?? "").join("\n") : "";
    if (remotes(before) !== remotes(after))
      platforms.sourcesChanged(after.ownerId);
  });
  const automations = createAutomations(store, domain);
  // A deleted automation leaves every access grant that named it.
  const removeAutomation = automations.remove;
  automations.remove = (owner, id) =>
    store.transaction(() => {
      const removed = removeAutomation(owner, id);
      access.forgetAutomation(owner, id);
      return removed;
    });
  const snippets = createSnippets(store);
  const env = (s: Session) => store.require("environments", s.id);
  /** A short call to the worker, with the session's current records. */
  function call<K extends WorkerCallName>(
    s: Session,
    name: K,
    ...[input]: {} extends Input<WorkerCalls[K]>
      ? [input?: Input<WorkerCalls[K]>]
      : [input: Input<WorkerCalls[K]>]
  ): Promise<Output<WorkerCalls[K]>> {
    return gateway.call(
      workerCalls[name].path,
      s,
      env(s),
      input ?? {},
      store.require("projects", s.projectId),
    ) as Promise<Output<WorkerCalls[K]>>;
  }
  /**
   * The session's changes. A merge to main makes them part of its base, so
   * until it changes again they are the ones that merge delivered.
   */
  function diff(s: Session) {
    const [d] = store.list("deliveries", {
      sessionId: s.id,
      newest: true,
      limit: 1,
    });
    return call(
      s,
      "diff",
      d?.mode === "merge_main" && d.status === "merged" && d.squash
        ? { delivered: { from: d.squash.mainRevision, to: d.squash.revision } }
        : {},
    );
  }
  function event(s: Session, type: string, data: unknown) {
    store.event(type, data, s.projectId, s.id);
  }
  /** Applies what the worker reports of the session's environment. */
  function recordEnvironment(s: Session, value: Partial<EnvironmentReport>) {
    return store.transaction(() => {
      const updated = store.put("environments", {
        ...env(s),
        ...value,
        id: s.id,
        sessionId: s.id,
        projectId: s.projectId,
        lastUsedAt: now(),
        error: value.error ? redact(String(value.error)) : undefined,
      });
      event(s, "environment.updated", { id: s.id, status: updated.status });
      return updated;
    });
  }
  /** Prepares the runtime for the owner's manual editing. */
  async function prepareManual(s: Session) {
    store.transaction(() => {
      const current = store.require("sessions", s.id);
      ensure(
        !current.orchestrate,
        "Orchestration sessions have no runtime or editable files; use a sub-session",
        409,
      );
      store.put("environments", {
        ...env(current),
        status: "preparing",
        error: undefined,
      });
      event(current, "environment.preparing", { id: current.id });
    });
    try {
      const { follow, ...report } = await call(s, "prepareManual");
      const recorded = recordEnvironment(s, report);
      if (follow) domain.applyFollow(s, follow);
      return recorded;
    } catch (e) {
      store.transaction(() => {
        store.put("environments", {
          ...env(s),
          status: "failed",
          error: redact(String(e)),
        });
        event(s, "environment.failed", { id: s.id });
      });
      throw e;
    }
  }
  /**
   * The owner's save of a session's definition to the project gets the same
   * proof as an agent's: setup, start and the test command, run by the worker
   * as an operation. Only a passing definition is saved; a failing one starts
   * a Build turn in the session whose agent fixes it (server/operations.ts).
   */
  function proveForProject(s: Session) {
    return domain.operations.request(s, "prove", {
      definition: env(s).definition,
      // The default this proof may replace: a newer save to the project wins.
      base: canonicalJson(store.require("projects", s.projectId).definition),
    });
  }
  /** Saves the owner's definition although nothing proved it passes. */
  function flagForProject(s: Session, reason?: string) {
    domain.ensureNotProving(s);
    return store.transaction(() => {
      const validation: DefinitionValidation = {
        status: "flagged",
        reason: reason || "Saved by the owner without a passing validation.",
        by: "owner",
        at: now(),
      };
      const p = store.require("projects", s.projectId);
      store.put("projects", {
        ...p,
        definition: env(s).definition,
        tuned: { by: "owner", at: now(), sessionId: s.id, validation },
      });
      store.event("project.updated", { id: p.id }, p.id);
      const value = store.put("environments", { ...env(s), validation });
      event(s, "environment.updated", { id: s.id });
      return value;
    });
  }
  /**
   * The owner's active sessions, each with its open delivery if it has one. A
   * delivery that ended is not listed, so when its last step was a
   * sub-session's latest turn and its outcome, such as a merge, isn't told
   * there, the session says so itself.
   */
  function listedSessions(owner: string): ListedSession[] {
    const open = new Map(
      store
        .all("deliveries", { status: openDeliveryStatuses })
        .map((d) => [d.sessionId, d]),
    );
    return store
      .list("sessions", {
        ownerId: owner,
        archived: false,
        projectArchived: false,
        limit: 100,
      })
      .map((s) => {
        const d = open.get(s.id);
        if (d) return { ...s, delivery: deliverySignal(store, d) };
        const [ended] = s.parentId
          ? store.list("deliveries", {
              sessionId: s.id,
              newest: true,
              limit: 1,
            })
          : [];
        return (ended?.toParent || ended?.status === "merged") &&
          deliverySignal(store, ended).ownsLastTurn
          ? { ...s, toParent: true }
          : s;
      });
  }
  /** The latest merges: merging usually archives a session out of that list. */
  function recentMerges(owner: string): RecentMerge[] {
    return store
      .list("deliveries", { status: "merged", newest: true, limit: 20 })
      .flatMap((d) => {
        const s = store.get("sessions", d.sessionId);
        return s?.ownerId === owner && d.mergedAt
          ? [
              {
                sessionId: s.id,
                title: s.title,
                mergedAt: d.mergedAt,
                ...(s.parentId && { parentId: s.parentId }),
              },
            ]
          : [];
      });
  }
  /** Schedules that aren't running, and why. */
  function attentionIn(list: ReturnType<typeof automations.list>) {
    return list.flatMap((a) =>
      a.attention ? [{ automationId: a.id, name: a.name, ...a.attention }] : [],
    );
  }
  function state(owner: string) {
    // The Workspace exists from the owner's first look at the workbench.
    domain.workspace(owner);
    const worker = domain.workerStatus();
    const listed = automations.list(owner);
    // A later success on the same provider shows its login works again.
    const authNotices = domain.failingLogins(owner).map((provider) => ({
      provider,
      message: `${provider} authentication failed in a session. Check its diagnostics and retry; sign in again if the login cannot be renewed.`,
    }));
    return {
      projects: store.list("projects", {
        ownerId: owner,
        archived: false,
        limit: 100,
      }),
      sessions: listedSessions(owner),
      merges: recentMerges(owner),
      limitNotices: store
        .all("limitNotices", { ownerId: owner })
        .filter((n) => n.sentAt),
      cursor: store.cursor(),
      settings: store.require("settings", "settings"),
      /** What a session started now without a model would run on. */
      defaultModel: domain.defaultModel(owner),
      /** The same for the first review of a session without a review model. */
      defaultReviewModel: domain.defaultReviewModel(owner),
      harnesses: store.list("harnesses"),
      quotas: store.list("quotas"),
      github: github?.status() ?? { status: "disconnected" },
      worker,
      authNotices,
      operationsHealth: operations.health(owner),
      automations: listed,
      automationsAttention: attentionIn(listed),
      snippets: snippets.names(owner),
      hostUpdate: store.get("meta", "host:update")
        ? JSON.parse(store.require("meta", "host:update").value)
        : undefined,
    };
  }
  function createProject(
    owner: string,
    input: z.input<typeof projectCreateSchema>,
  ) {
    const b = projectCreateSchema.parse(input);
    // Resolve a retried request before checking today's connection. A lost
    // response must still find the project after the owner disconnects.
    const fingerprint = canonicalJson(b);
    const create = () => {
      const connection = github?.status();
      if (b.newRepository)
        ensure(
          connection?.status === "connected" && connection.login,
          "Connect GitHub in Settings before creating a repository",
          409,
        );
      const p = domain.createProject(owner, b.name);
      const { requestId: _, newRepository, ...patch } = b;
      updateProject(owner, p.id, patch);
      if (newRepository)
        domain.repositoryCreations.request(
          store.require("projects", p.id),
          connection!.login!,
          newRepository,
        );
      return { fingerprint, projectId: p.id };
    };
    return store.transaction(() => {
      const saved = b.requestId
        ? store.dedupe(`new-project:${owner}`, b.requestId, create)
        : create();
      ensure(
        saved.fingerprint === fingerprint,
        "This project request was already used for different settings",
        409,
      );
      return domain.project(saved.projectId, owner);
    });
  }
  function retryRepository(
    owner: string,
    id: string,
    input: z.input<typeof repositoryRetrySchema>,
  ) {
    const p = domain.project(id, owner);
    const b = repositoryRetrySchema.parse(input);
    const connection = github?.status();
    ensure(
      connection?.status === "connected" &&
        connection.login === p.repositoryCreation?.owner,
      `Connect GitHub as ${p.repositoryCreation?.owner ?? "the original account"} before retrying`,
      409,
    );
    return domain.repositoryCreations.retry(p, b);
  }
  function cancelRepository(owner: string, id: string) {
    return domain.repositoryCreations.cancel(domain.project(id, owner));
  }
  function updateProject(
    owner: string,
    id: string,
    patch: z.infer<typeof projectPatch>,
  ) {
    const p = domain.project(id, owner);
    ensure(
      !patch.sources ||
        !p.repositoryCreation ||
        p.repositoryCreation.status === "succeeded",
      "Finish repository setup before changing this project's repositories",
      409,
    );
    // An absent field leaves the project's value; it never erases it.
    const b = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined),
    ) as typeof patch;
    // The Workspace has no repository, application or data of its own.
    if (p.scope) {
      ensure(!b.sources?.length, "The Workspace holds no repositories");
      ensure(
        b.allowContainerEngine === undefined &&
          b.data === undefined &&
          b.reviewBeforeMerge === undefined &&
          b.autoMerge === undefined &&
          b.archiveOnMerge === undefined,
        "The Workspace has no container engine, project data or merges",
      );
      ensure(
        !b.definition ||
          (!b.definition.ports.length &&
            !b.definition.services.length &&
            !b.definition.engine),
        "The Workspace has no preview ports, services or container engine",
      );
    }
    if (b.instructions !== undefined)
      ensureFits(
        store,
        owner,
        b.instructions,
        filledLimits.project,
        p.scope ? "Workspace instructions" : "Project instructions",
      );
    return store.transaction(() => {
      if (b.documents) {
        ensure(
          new Set(b.documents.map((d) => d.id)).size === b.documents.length,
          "Document identifiers must be unique",
        );
        b.documents = b.documents.map((d) => {
          const previous = p.documents.find((x) => x.id === d.id);
          const changed =
            !previous ||
            previous.content !== d.content ||
            previous.name !== d.name;
          const version = changed
            ? (previous?.version ?? 0) + 1
            : previous!.version;
          if (changed)
            store.put("documentRevisions", {
              ...entity(),
              projectId: p.id,
              documentId: d.id,
              name: d.name,
              content: d.content,
              version,
            });
          return { ...d, version };
        });
      }
      // A repository keeps the default branch a merge learned for its remote.
      if (b.sources)
        b.sources = b.sources.map((r) => {
          const known = p.sources.find(
            (x) => x.remote === r.remote,
          )?.defaultBranch;
          return known ? { ...r, defaultBranch: known } : r;
        });
      // A definition the owner edits is theirs; turns no longer re-tune it.
      const edited =
        !!b.definition &&
        canonicalJson(b.definition) !== canonicalJson(p.definition);
      const value = store.put("projects", {
        ...p,
        ...b,
        data: b.data ? { ...p.data, ...b.data } : p.data,
        ...(edited && !p.scope && { tuned: { by: "owner", at: now() } }),
        lastInteractionAt: now(),
      });
      store.event("project.updated", { id: p.id }, p.id);
      return value;
    });
  }
  // Hands the definition back to the next Build turn, which tunes it again.
  function retuneProject(owner: string, id: string) {
    const p = domain.project(id, owner);
    ensure(!p.scope, "The Workspace has no environment to tune");
    return store.transaction(() => {
      const value = store.put("projects", { ...p, tuned: undefined });
      store.event("project.updated", { id: p.id }, p.id);
      return value;
    });
  }
  function updateSession(
    owner: string,
    id: string,
    b: z.infer<typeof sessionPatch>,
  ) {
    const s = domain.session(id, owner);
    ensure(
      !s.activeExecutionId && s.writer !== "delivery",
      "Interrupt the current turn before changing session permissions or model",
      409,
    );
    // The terminal stays open only while the session is unlocked.
    ensure(
      !(b.readOnly && !s.readOnly && s.writer === "owner"),
      "Release manual control before enabling the read-only lock",
      409,
    );
    if (b.reviewModel !== undefined)
      ensure(
        !store.require("projects", s.projectId).scope,
        "Workspace sessions do not run independent reviews",
      );
    if (b.contextDocumentIds) {
      const p = domain.project(s.projectId, owner);
      ensure(
        b.contextDocumentIds.every((id) =>
          p.documents.some((d) => d.id === id),
        ),
        "Document does not belong to this project",
      );
    }
    return store.transaction(() => {
      const value = store.put("sessions", {
        ...s,
        ...b,
        ...(b.model && { model: domain.supportedModel(b.model) }),
        reviewModel: b.reviewModel
          ? domain.supportedModel(b.reviewModel)
          : b.reviewModel === null
            ? undefined
            : s.reviewModel,
        // The owner's name is final; a title still being generated is dropped.
        ...(b.title && { titlePending: undefined }),
        lastInteractionAt: now(),
      });
      event(s, "session.updated", { id: s.id });
      return value;
    });
  }
  function updateSettings(b: z.infer<typeof settingsPatch>): Settings {
    ensure(
      harnessIds.every((id) => (b.providers[id]?.harness ?? id) === id),
      "Provider models must match their provider",
    );
    return store.transaction(() => {
      const settings = store.require("settings", "settings");
      const value = store.put("settings", {
        ...settings,
        ...b,
        providers: perHarness((id) =>
          domain.supportedModel(b.providers[id] ?? settings.providers[id]),
        ),
        review: domain.supportedModel(b.review),
        automation: domain.supportedModel(b.automation ?? settings.automation),
      });
      store.event("settings.updated", { id: "settings" });
      return value;
    });
  }
  /** The installation's own updates: the owner's alone, so no agent tool has it. */
  function updateHost(
    patch: z.infer<typeof hostSettingsPatch>,
    acting: { e?: Execution; origin?: Origin } = {},
  ) {
    const allowed = may(acting.e, acting.origin, "host_updates");
    ensure(allowed === true, String(allowed), 403);
    ensure(config, "This installation does not update this way", 404);
    changeHostSettings(config, patch);
  }
  // Preparing, resetting and rebuilding run as operations the worker claims;
  // the environment reports their progress. Sleeping is quick and runs now.
  // Checks throw before any work starts, so a caller that lets the work run
  // in the background still gets the refusal.
  function environmentAction(
    owner: string,
    id: string,
    action: "prepare" | "sleep" | "reset-data",
    operationId?: string,
  ): Promise<Environment> {
    const s = domain.session(id, owner);
    domain.ensureNotProving(s);
    if (action !== "sleep") {
      ensure(
        !s.orchestrate,
        "Orchestration sessions have no runtime or data; use a sub-session",
        409,
      );
      domain.operations.request(s, action, {}, operationId);
      return Promise.resolve(env(s));
    }
    ensure(
      !s.activeExecutionId && !s.writer,
      "Pause active work and release manual control first",
      409,
    );
    return call(s, "sleep").then((value) =>
      "status" in value ? recordEnvironment(s, value) : env(s),
    );
  }
  function refreshPreview(owner: string, id: string): Promise<Environment> {
    const s = domain.session(id, owner);
    ensure(
      !s.orchestrate,
      "Orchestration sessions have no preview; use a sub-session",
      409,
    );
    domain.operations.request(s, "refresh", { force: true });
    return Promise.resolve(env(s));
  }
  function saveData(owner: string, id: string): Promise<Environment> {
    const s = domain.session(id, owner);
    ensure(
      !s.orchestrate,
      "Orchestration sessions have no project data; use a sub-session",
      409,
    );
    domain.project(s.projectId, owner);
    domain.operations.request(s, "save-data");
    return Promise.resolve(env(s));
  }
  // The connected GitHub account's repositories, for adding projects.
  async function githubRepositories() {
    ensure(github, "GitHub connection is unavailable", 503);
    const connection = github.status();
    ensure(
      connection.status === "connected",
      "Connect GitHub in Settings to list your repositories.",
      409,
    );
    try {
      return {
        login: connection.login!,
        repositories: await github.repositories(),
      };
    } catch (error) {
      throw new DomainError((error as Error).message, 502);
    }
  }
  return {
    operations,
    platforms,
    batches,
    approvals,
    access,
    reads,
    jobs,
    env,
    call,
    diff,
    proveForProject,
    flagForProject,
    event,
    automations,
    snippets,
    recordEnvironment,
    prepareManual,
    saveData,
    state,
    createProject,
    retryRepository,
    cancelRepository,
    updateProject,
    retuneProject,
    updateSession,
    updateSettings,
    updateHost,
    environmentAction,
    refreshPreview,
    githubRepositories,
  };
}
