// The Workspace agent's tools. Reads cover every project the owner has;
// writes go through the same owner actions as the UI, are recorded with their
// inverse so the owner can undo them, and never reach the Workspace itself.
import { z } from "zod";
import { harnessIds, perHarness } from "../shared/harnesses.ts";
import { createHash, randomUUID } from "node:crypto";
import { Store, entity, now } from "./store.ts";
import { Domain, ensure, redact, redactArtifact } from "./domain.ts";
import { secretKey } from "../contract/redact.ts";
import { type Actions, sessionPatch, settingsPatch } from "./actions.ts";
import {
  accessRequestSchema,
  batchProposalSchema,
  logsQuerySchema,
  operationsProposalSchema,
  queueQuerySchema,
  readRequestSchema,
} from "./connections/index.ts";
import { definitionSchema } from "./validation.ts";
import {
  canonicalJson,
  approvalHistoryMs,
  approvalPage,
  proposalLifetimeMs,
  type ApprovalProvider,
  type ApprovalView,
} from "../contract/approvals.ts";
import {
  workspaceLimits,
  proposalActions,
  proposalFormat,
  proposalMime,
} from "../shared/workspace.ts";
import {
  workspaceProposalSchema,
  proposalApplySchema,
  repositoryPrepareSchema,
  codeToolSchema,
  newRepositorySchema,
  type repositoryInspectSchema,
  type RepositoryReadSnapshot,
} from "./protocol.ts";
import { matchRepositories } from "../shared/repositories.ts";
import { describe as integration } from "../integrations/index.ts";
import { declaredOperations } from "../contract/integration.ts";
import {
  platformReads,
  type PlatformRead,
} from "../contract/profiles/platform.ts";
import { contextSummary } from "../shared/usage.ts";
import {
  effectiveOrigin,
  may,
  type Action,
  type SessionDelivery,
} from "./authority.ts";
import { causeOf } from "./signals.ts";
import {
  automationCreateSchema,
  automationPatchSchema,
} from "./automations.ts";
import { snippetCreateSchema, snippetPatchSchema } from "./snippets.ts";
import type { UntrustedPart } from "../shared/signals.ts";
import { DomainError } from "../contract/errors.ts";
import type {
  Execution,
  Model,
  Origin,
  Project,
  ProjectSource,
  Session,
  Tables,
  TurnMode,
  WorkspaceAction,
  Automation,
  Grant,
  Snippet,
} from "../shared/types.ts";
import {
  idSchema,
  modelSchema,
  baseBranch,
  defaultDefinition,
  grants,
  workspaceVia,
} from "../shared/types.ts";
const automationActions = new Set([
  "create_automation",
  "update_automation",
  "enable_automation",
  "run_automation",
  "delete_automation",
]);
/** Snippet writes: the owner applies those that change text in use. */
const snippetActions = new Set(["create_snippet", "update_snippet"]);
/** The fields of a snippet an undo compares. */
const snippetFields = (s: Snippet) => ({ name: s.name, text: s.text });
/** The fields of an automation an undo compares. */
const automationFields = (a: Automation) => ({
  name: a.name,
  enabled: a.enabled,
  trigger: a.trigger,
  schedule: a.schedule ? { cron: a.schedule.cron, tz: a.schedule.tz } : null,
  action: a.action,
  grant: a.grant,
  limits: a.limits,
});
const clip = (value: string, max: number) =>
  value.length > max
    ? `${value.slice(0, max)}… [${value.length - max} more characters]`
    : value;
/**
 * GitHub Actions on the latest commit a session delivered, as read tools show
 * it. Already bounded and redacted by the worker; still untrusted CI output.
 */
const ciView = (ci?: ReturnType<Domain["latestCi"]>) =>
  ci ? { ci: { untrustedCiOutput: true, ...ci } } : {};
/**
 * Redacts, and optionally clips, every string in a JSON value. A string under
 * a key that names a credential is withheld entirely.
 */
function redactDeep(value: unknown, max = Infinity, key = ""): unknown {
  if (typeof value === "string")
    return key && secretKey.test(key) && value
      ? "[redacted]"
      : clip(redact(value), max);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, max, key));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, max, k)]),
    );
  return value;
}
const projectSummary = (p: Project) => ({
  id: p.id,
  name: p.name,
  ...(p.scope && { scope: p.scope }),
  archived: !!p.archivedAt,
  sources: p.sources.map((r) => ({ id: r.id, name: r.name })),
  instructions: clip(p.instructions, 300),
  documents: p.documents.map((d) => ({ id: d.id, name: d.name })),
  allowContainerEngine: !!p.allowContainerEngine,
  ...(p.data && {
    data: { promoteOnMerge: !!p.data.promoteOnMerge, savedAt: p.data.savedAt },
  }),
});
const sessionSummary = (s: Session) => ({
  id: s.id,
  projectId: s.projectId,
  title: s.title,
  status: s.status,
  writer: s.writer,
  readOnly: s.readOnly,
  model: s.model,
  ...(s.reviewModel && { reviewModel: s.reviewModel }),
  lastInteractionAt: s.lastInteractionAt,
  archived: !!s.archivedAt,
  ...(workspaceVia(s.origin) && {
    startedByWorkspaceSession: workspaceVia(s.origin)!.sessionId,
  }),
  ...(s.origin?.kind === "automation" && {
    startedByAutomation: s.origin.automationId,
  }),
});
const sessionInput = z.object({ sessionId: idSchema }).strict();
const projectInput = z.object({ projectId: idSchema }).strict();
/** A Git source: a GitHub repository by URL or owner/name. */
const sourceInput = z
  .object({
    id: idSchema.optional(),
    remote: z.string().trim().min(1).max(300),
    name: z.string().max(100).optional(),
  })
  .strict();
const documentInput = z
  .object({
    id: idSchema.optional(),
    name: z.string().max(100),
    content: z.string().max(100_000),
  })
  .strict();
/**
 * The acting Workspace turn, and who it acts for as that stands now: an
 * automation's run is held to the automation's current grant.
 */
type Context = { ws: Session; e: Execution; origin: Origin | undefined };
/** New delegated work inherits the running automation's resolved selection. */
function delegatedModel(
  ctx: Context | undefined,
  model?: Model,
): Model | undefined {
  return (
    model ??
    (ctx?.origin?.kind === "automation"
      ? {
          harness: ctx.e.harness,
          model: ctx.e.model,
          ...(ctx.e.effort && { effort: ctx.e.effort }),
        }
      : undefined)
  );
}
/** Refuses an action the acting Workspace turn may not take, saying why. */
function allow(ctx: Context, action: Action) {
  const allowed = may(ctx.e, ctx.origin, action);
  ensure(allowed === true, allowed as string, 409);
}
type Applied = {
  kind: "project" | "session" | "settings" | "automation" | "snippet";
  id: string;
  fields: Record<string, unknown>;
};
type Outcome = {
  result: Record<string, unknown>;
  title: string;
  target?: WorkspaceAction["target"];
  undo?: WorkspaceAction["undo"];
  applied?: Applied;
};
export function createWorkspace(
  store: Store,
  domain: Domain,
  actions: Actions,
) {
  const workspaceIds = (owner: string) =>
    new Set(
      store
        .all("projects", { ownerId: owner })
        .filter((p) => p.scope)
        .map((p) => p.id),
    );
  // Writes act on other projects: the Workspace never steers itself.
  function project(owner: string, id: string) {
    const p = domain.project(id, owner);
    ensure(
      !p.scope,
      "Workspace actions act on other projects, not the Workspace itself",
      409,
    );
    return p;
  }
  /** Whether a project is the owner's Workspace. */
  const isWorkspace = (owner: string, id: string) =>
    !!domain.project(id, owner).scope;
  /**
   * Where an automation write may act. The Workspace's own automations are
   * the one exception to "never the Workspace itself": the owner applies
   * those changes (no acting turn: Apply or Undo), and only turning one off
   * or deleting one no access names acts at once (`immediate`).
   */
  function automationProject(
    owner: string,
    id: string,
    ctx: Context | undefined,
    immediate = false,
  ) {
    const p = domain.project(id, owner);
    if (p.scope && (!ctx || immediate)) return p;
    return project(owner, id);
  }
  /** Active or pending access grants that name an automation. */
  const grantsNaming = (owner: string, automationId: string) =>
    actions.access
      .list(owner)
      .filter(
        (g) =>
          (g.status === "active" || g.status === "verifying") &&
          g.scope.to.automations.includes(automationId),
      );
  function session(owner: string, id: string) {
    const s = domain.session(id, owner);
    project(owner, s.projectId);
    return s;
  }
  const docs = (p: Project) =>
    p.documents.map((d) => ({ id: d.id, name: d.name, content: d.content }));
  const sourcesOf = (p: Project) =>
    p.sources.map((r) => ({ id: r.id, name: r.name, remote: r.remote }));
  // The values undo compares, read the same way the action recorded them.
  function current(owner: string, applied: Applied) {
    if (applied.kind === "settings")
      return store.require("settings", "settings");
    if (applied.kind === "automation")
      return automationFields(actions.automations.get(owner, applied.id));
    if (applied.kind === "snippet")
      return snippetFields(actions.snippets.get(owner, applied.id));
    if (applied.kind === "session") {
      const s = domain.session(applied.id, owner);
      return { ...s, archived: !!s.archivedAt };
    }
    const p = domain.project(applied.id, owner);
    return {
      ...p,
      documents: docs(p),
      sources: sourcesOf(p),
      archived: !!p.archivedAt,
    };
  }
  function changed(owner: string, applied: Applied) {
    const value = current(owner, applied) as Record<string, unknown>;
    return Object.keys(applied.fields).filter(
      (k) => JSON.stringify(value[k]) !== JSON.stringify(applied.fields[k]),
    );
  }
  /**
   * Who delegated work acts for. A Workspace turn working for an automation's
   * run passes the run on, with its current grant and depth, so the work it
   * starts is held to that automation and stops when it is lowered or
   * disabled; the owner's own Workspace turns delegate as the Workspace.
   */
  function origin(ctx: Context | undefined, followUp?: boolean): Origin {
    ensure(ctx, "Only a workspace turn can start work", 409);
    if (followUp) allow(ctx, "request_report");
    const via = {
      sessionId: ctx.ws.id,
      executionId: ctx.e.id,
      ...(followUp && { reportBack: { requestedAt: now() } }),
    };
    return ctx.origin?.kind === "automation"
      ? { ...ctx.origin, via }
      : { kind: "workspace", ...via };
  }
  /** A source as the tools take it, matched to the project's by id or remote. */
  function sourceFields(
    p: Project | undefined,
    r: z.infer<typeof sourceInput>,
  ) {
    let url = r.remote.replace(/\.git$/, "");
    if (!url.startsWith("https://github.com/"))
      url = "https://github.com/" + url.replace(/^\/+/, "");
    const name = url.replace("https://github.com/", "");
    ensure(
      /^[\w.-]+\/[\w.-]+$/.test(name),
      `Use a GitHub URL or owner/repository: ${r.remote}`,
    );
    const known =
      p?.sources.find((x) => x.id === r.id) ??
      p?.sources.find((x) => x.remote === url);
    return { id: known?.id ?? r.id ?? randomUUID(), name, remote: url };
  }
  const gitSource = (
    p: Project | undefined,
    r: z.infer<typeof sourceInput>,
  ): ProjectSource => ({ ...sourceFields(p, r), profile: "git_source" });
  function document(p: Project, d: z.infer<typeof documentInput>) {
    const known =
      p.documents.find((x) => x.id === d.id) ??
      (d.id ? undefined : p.documents.find((x) => x.name === d.name));
    return {
      id: known?.id ?? d.id ?? randomUUID(),
      name: d.name,
      content: d.content,
      version: known?.version ?? 1,
    };
  }
  const asRec = (value: unknown) => value as Record<string, unknown>;
  const projectUpdate = z
    .object({
      projectId: idSchema,
      name: z.string().trim().min(1).max(100).optional(),
      instructions: z.string().max(100_000).optional(),
      documents: z.array(documentInput).max(100).optional(),
      sources: z.array(sourceInput).max(30).optional(),
      definition: definitionSchema.optional(),
    })
    .strict();
  const projectCreate = z
    .object({
      name: z.string().trim().min(1).max(100),
      instructions: z.string().max(100_000).optional(),
      documents: z.array(documentInput).max(100).optional(),
      sources: z.array(sourceInput).max(30).optional(),
      definition: definitionSchema.optional(),
      newRepository: newRepositorySchema.optional(),
    })
    .strict()
    .refine(
      (b) => !b.newRepository || !b.sources?.length,
      "Creating a repository cannot also select existing repositories",
    );
  const settingsUpdate = z
    .object({
      defaultProvider: z.enum(harnessIds).optional(),
      providers: z
        .object(perHarness(() => modelSchema.optional()))
        .strict()
        .optional(),
      review: modelSchema.optional(),
      automation: modelSchema.optional(),
      capacity: z.number().int().min(1).max(16).optional(),
      automationsPaused: z.boolean().optional(),
    })
    .strict();
  function archiveSession(owner: string, id: string, archived: boolean) {
    const s = session(owner, id);
    domain.archive(s.id, owner, archived);
    return {
      result: { sessionId: s.id, archived },
      title: `${archived ? "Archived" : "Restored"} session “${s.title}”`,
      target: { projectId: s.projectId, sessionId: s.id },
      undo: {
        action: archived ? "restore_session" : "archive_session",
        input: { sessionId: s.id },
      },
      applied: { kind: "session", id: s.id, fields: { archived } },
    } satisfies Outcome;
  }
  function archiveProject(owner: string, id: string, archived: boolean) {
    const p = project(owner, id);
    domain.archiveProject(p.id, owner, archived);
    return {
      result: { projectId: p.id, archived },
      title: `${archived ? "Archived" : "Restored"} project ${p.name}`,
      target: { projectId: p.id },
      undo: {
        action: archived ? "restore_project" : "archive_project",
        input: { projectId: p.id },
      },
      applied: { kind: "project", id: p.id, fields: { archived } },
    } satisfies Outcome;
  }
  // Environment work can take minutes, longer than a tool call waits: checks
  // run first, then the environment reports its own progress and failures.
  function environment(
    owner: string,
    id: string,
    action: "prepare" | "sleep" | "refresh",
  ): Outcome {
    const s = session(owner, id);
    const started =
      action === "refresh"
        ? actions.refreshPreview(owner, s.id)
        : actions.environmentAction(owner, s.id, action);
    started.catch(() => {});
    return {
      result: {
        sessionId: s.id,
        started: action,
        note: "Runs in the background; read the session to follow its environment status.",
      },
      title: `${action === "prepare" ? "Started the environment of" : action === "sleep" ? "Put to sleep the environment of" : "Rebuilt the preview of"} “${s.title}”`,
      target: { projectId: s.projectId, sessionId: s.id },
      ...(action !== "refresh" && {
        undo: {
          action:
            action === "prepare" ? "sleep_environment" : "prepare_environment",
          input: { sessionId: s.id },
        },
      }),
    };
  }
  // Delivery goes through the owner's own delivery requests. A report-back turn
  // reacts to other sessions' untrusted output, so only the owner's own
  // request can start one.
  function deliver(
    owner: string,
    id: string,
    action: SessionDelivery,
    ctx?: Context,
  ): Outcome {
    ensure(ctx, "Only a workspace turn can start delivery", 409);
    const s = session(owner, id);
    const delivery = domain.requestSessionDelivery(
      s.id,
      owner,
      action,
      ctx,
      origin(ctx),
    );
    return {
      result: {
        sessionId: s.id,
        ...(delivery && { deliveryId: delivery.id, status: delivery.status }),
        note: "Runs in the background; read the session to follow its delivery.",
      },
      title: `${
        action === "open_draft_pr"
          ? "Requested a draft PR for"
          : action === "merge_main"
            ? `Requested a merge to ${baseBranch(store.require("projects", s.projectId), s)} of`
            : action === "review_fix"
              ? "Requested review and fix of"
              : "Retried the delivery review of"
      } “${s.title}”`,
      target: { projectId: s.projectId, sessionId: s.id },
    };
  }
  type WriteEntry = {
    schema: z.ZodType;
    run: (
      owner: string,
      input: unknown,
      ctx?: Context,
      key?: string,
    ) => Outcome;
  };
  const writeAction = <S extends z.ZodType>(
    schema: S,
    run: (
      owner: string,
      input: z.output<S>,
      ctx?: Context,
      key?: string,
    ) => Outcome,
  ): WriteEntry => ({
    schema,
    run: (owner, input, ctx, key) => run(owner, input as z.output<S>, ctx, key),
  });
  const writes: Record<string, WriteEntry> = {
    create_project: writeAction(projectCreate, (owner, b, _ctx, key) => {
      const { documents, sources, ...rest } = b;
      const p = actions.createProject(owner, {
        ...rest,
        ...(key && { requestId: `workspace-proposal-${key}` }),
        ...(documents && {
          documents: documents.map((d) =>
            document({ documents: [] } as unknown as Project, d),
          ),
        }),
        ...(sources && {
          sources: sources.map((r) => gitSource(undefined, r)),
        }),
      });
      const repo = p.repositoryCreation;
      return {
        result: {
          projectId: p.id,
          ...(repo && { repositoryCreation: repo.status }),
        },
        title: repo
          ? `Created project ${p.name} and requested GitHub repository ${repo.owner}/${repo.name}`
          : `Created project ${p.name}`,
        target: { projectId: p.id },
        undo: { action: "archive_project", input: { projectId: p.id } },
        applied: { kind: "project", id: p.id, fields: { archived: false } },
      };
    }),
    update_project: writeAction(projectUpdate, (owner, b) => {
      const p = project(owner, b.projectId);
      const { projectId: _, ...fields } = b;
      ensure(Object.keys(fields).length, "Nothing to update");
      const rawPatch = {
        ...fields,
        documents: fields.documents?.map((d) => document(p, d)),
        sources: fields.sources?.map((r) => gitSource(p, r)),
      };
      const patch = Object.fromEntries(
        Object.entries(rawPatch).filter(([, v]) => v !== undefined),
      ) as Parameters<Actions["updateProject"]>[2];
      const before = asRec(
        current(owner, { kind: "project", id: p.id, fields }),
      );
      const previous = Object.fromEntries(
        Object.keys(patch).map((k) => [k, before[k]]),
      );
      const value = actions.updateProject(owner, p.id, patch);
      const after = asRec(
        current(owner, { kind: "project", id: value.id, fields }),
      );
      return {
        result: { projectId: p.id, updated: Object.keys(patch) },
        title: `Updated ${Object.keys(patch).join(", ")} of project ${value.name}`,
        target: { projectId: p.id },
        undo: {
          action: "update_project",
          input: { projectId: p.id, ...previous },
        },
        applied: {
          kind: "project",
          id: p.id,
          fields: Object.fromEntries(
            Object.keys(patch).map((k) => [k, after[k]]),
          ),
        },
      };
    }),
    archive_project: writeAction(projectInput, (owner, b) =>
      archiveProject(owner, b.projectId, true),
    ),
    restore_project: writeAction(projectInput, (owner, b) =>
      archiveProject(owner, b.projectId, false),
    ),
    make_operable: writeAction(
      z
        .object({
          projectId: idSchema,
          baseUrl: z.string().max(500).optional(),
          sourceId: idSchema.optional(),
          adding: z.enum(["logs", "queues", "operations"]).optional(),
          model: modelSchema.optional(),
          followUp: z.boolean().optional(),
        })
        .strict(),
      (owner, b, ctx) => {
        const p = project(owner, b.projectId);
        const c = actions.operations.makeOperable(owner, p.id, {
          baseUrl: b.baseUrl,
          sourceId: b.sourceId,
          adding: b.adding,
          model: delegatedModel(ctx, b.model),
          requestId: randomUUID(),
          origin: origin(ctx, b.followUp),
        });
        return {
          result: {
            resourceId: c.id,
            status: c.status,
            note:
              c.status === "awaiting_key"
                ? "A Build session starts in the project as soon as the operations runner has made its key."
                : `A Build session has started adding ${b.adding ?? "what's missing"} to this app, which was already connected.`,
            reportsBack: !!b.followUp,
          },
          title: `Started making ${p.name} operable`,
          target: { projectId: p.id },
        };
      },
    ),
    // Decisions on a queue's items. Nothing is sent: the owner applies the
    // batch with a passkey, and the runner checks it before sending anything.
    // Writes to an app: queue decisions, or operations with their input.
    // Secret fields stay empty for the owner, who fills them in when applying.
    connection_propose: writeAction(
      z.union([
        // Asking the owner for access, which only their passkey grants.
        accessRequestSchema
          .extend({
            projectId: idSchema,
            kind: z.literal("access"),
            // For one of the Workspace's automations, rather than this turn.
            automationId: idSchema.optional(),
          })
          .strict(),
        batchProposalSchema
          .omit({ requestId: true })
          .extend({ projectId: idSchema, requestId: idSchema.optional() })
          .strict(),
        operationsProposalSchema
          .omit({ requestId: true })
          .extend({ projectId: idSchema, requestId: idSchema.optional() })
          .strict(),
      ]),
      (owner, b, ctx) => {
        ensure(ctx, "Only a workspace turn can propose", 409);
        const p = project(owner, b.projectId);
        if ("kind" in b) {
          const { projectId: _p, kind: _k, automationId: named, ...asked } = b;
          // For the work that asks: the automation run it works for, or
          // this project's turns. The owner's own Workspace turn may ask for
          // one of the Workspace's automations, which only reach connections
          // through Workspace sessions; a run asks only for its own.
          const running =
            ctx.origin?.kind === "automation"
              ? ctx.origin.automationId
              : undefined;
          ensure(
            !named || !running || named === running,
            "An automation's run asks for access only for its own automation",
            409,
          );
          const forAutomation = named
            ? actions.automations.get(owner, named)
            : undefined;
          ensure(
            !forAutomation || isWorkspace(owner, forAutomation.projectId),
            "Only Workspace automations reach connections: name one of the Workspace's automations",
            409,
          );
          const automationId = forAutomation?.id ?? running;
          const r = actions.access.request(
            owner,
            p.id,
            asked,
            { projectId: p.id, ...(automationId && { automationId }) },
            origin(ctx),
          );
          const a = automationId
            ? store.get("automations", automationId)
            : undefined;
          return {
            result: {
              requestId: r.id,
              status: r.status,
              note: `Asked. It covers nothing until the owner signs it with a passkey in the Approvals inbox, as asked or changed; until then, anything outside built-in access is refused.${
                forAutomation
                  ? ` It covers only the runs of automation “${forAutomation.name}”, not this project's turns; writes run on their own only while it's on with a grant of at least build.${
                      !forAutomation.enabled
                        ? " It is off now."
                        : grants.indexOf(forAutomation.grant) <
                            grants.indexOf("build")
                          ? " Its grant is read only now."
                          : ""
                    }`
                  : ""
              }`,
            },
            title: `Asked for access to ${r.connectionName} for ${a ? `automation “${a.name}”` : p.name}`,
            target: { projectId: p.id },
            undo: {
              action: "connection_discard",
              input: { requestId: r.id },
            },
          };
        }
        const { projectId: _p, ...input } = b;
        // The proposing work's origin: the Workspace's turn, or the
        // automation run it works for.
        const by = origin(ctx);
        const requestId = b.requestId ?? randomUUID();
        // Writes this work may have approved on its own, when the owner's
        // access lets them: never a report-back turn's, nor an automation's
        // that's off or below build.
        const auto =
          may(ctx.e, ctx.origin, "connection_write") === true
            ? {
                projectId: p.id,
                ...(ctx.origin?.kind === "automation" && {
                  automationId: ctx.origin.automationId,
                }),
              }
            : undefined;
        const batch =
          "queue" in input
            ? actions.batches.propose(owner, p.id, { ...input, requestId }, by)
            : actions.batches.proposeOperations(
                owner,
                p.id,
                { ...input, requestId },
                by,
                auto,
              );
        const secrets = batch.items.some((i) => i.secretFields?.length);
        const automatic = batch.status === "approved";
        return {
          result: {
            batchId: batch.id,
            status: batch.status,
            items: batch.items.length,
            note: automatic
              ? "Approved automatically by access the owner signed for this work: the runner checks it and sends it now, and its outcome reports back to this session."
              : `Proposed. Nothing is sent until the owner applies it in the project's Operations tab with a passkey${secrets ? ", after typing the secret fields, which you never see" : ""}; its outcome reports back to this session.`,
          },
          title:
            batch.kind === "write"
              ? `Proposed ${batch.items.length} operation${batch.items.length === 1 ? "" : "s"} for ${batch.resourceName} in ${p.name}`
              : `Proposed ${batch.items.length} decisions on ${batch.queueTitle} in ${p.name}`,
          target: { projectId: p.id },
          // One already approved by access runs at once: there's nothing to undo.
          ...(!automatic && {
            undo: {
              action: "connection_discard",
              input: { batchId: batch.id },
            },
          }),
        };
      },
    ),
    connection_discard: writeAction(
      z.union([
        z.object({ batchId: idSchema }).strict(),
        z.object({ requestId: idSchema }).strict(),
      ]),
      (owner, b) => {
        if ("requestId" in b) {
          const r = actions.access.discardRequest(owner, b.requestId);
          return {
            result: { requestId: r.id, status: r.status },
            title: `Withdrew the request for access to ${r.connectionName}`,
            target: { projectId: r.projectId },
          };
        }
        const batch = actions.batches.discard(owner, b.batchId);
        return {
          result: { batchId: batch.id, status: batch.status },
          title: `Discarded the proposed batch on ${batch.queueTitle}`,
          target: { projectId: batch.projectId },
        };
      },
    ),
    create_session: writeAction(
      z
        .object({
          projectId: idSchema,
          sourceId: idSchema.optional(),
          prompt: z.string().trim().min(1).max(100_000),
          mode: z.enum(["plan", "build"]).optional(),
          model: modelSchema.optional(),
          reviewModel: modelSchema.optional(),
          followUp: z.boolean().optional(),
        })
        .strict(),
      (owner, b, ctx) => {
        const p = project(owner, b.projectId);
        // Sessions started for the owner discuss first unless asked to build.
        const mode = b.mode ?? "plan";
        const s = domain.createSession(owner, {
          projectId: p.id,
          sourceId: b.sourceId,
          prompt: b.prompt,
          model: delegatedModel(ctx, b.model),
          reviewModel: b.reviewModel,
          mode,
          // Explicit, so wording in the prompt never requests a delivery.
          intent: mode === "plan" ? "discuss" : "edit",
          requestId: randomUUID(),
          origin: origin(ctx, b.followUp),
        });
        return {
          result: {
            sessionId: s.id,
            projectId: p.id,
            reportsBack: !!b.followUp,
          },
          title: `Started session “${s.title}” in ${p.name}`,
          target: { projectId: p.id, sessionId: s.id },
          undo: { action: "archive_session", input: { sessionId: s.id } },
          applied: { kind: "session", id: s.id, fields: { archived: false } },
        };
      },
    ),
    send_message: writeAction(
      z
        .object({
          sessionId: idSchema,
          content: z.string().trim().min(1).max(100_000),
          intent: z.enum(["discuss", "edit", "review"]),
          followUp: z.boolean().optional(),
        })
        .strict(),
      (owner, b, ctx) => {
        const s = session(owner, b.sessionId);
        // A Build reply continues a merge waiting for the owner, and any
        // message wakes a paused session's queued delivery; only the owner's
        // own request may do that, never a report of other output.
        if (ctx && domain.resumesDelivery(s.id, { build: b.intent === "edit" }))
          allow(ctx, "resume_delivery");
        const m = domain.message(s.id, owner, {
          content: b.content,
          attachments: [],
          requestId: randomUUID(),
          intent: b.intent,
          mode:
            b.intent === "discuss"
              ? "plan"
              : b.intent === "edit"
                ? "build"
                : undefined,
          origin: origin(ctx, b.followUp),
        });
        return {
          result: {
            sessionId: s.id,
            messageId: m.id,
            reportsBack: !!b.followUp,
          },
          title: `Sent ${b.intent === "edit" ? "a Build request" : b.intent === "review" ? "a review request" : "a message"} to “${s.title}”`,
          target: { projectId: s.projectId, sessionId: s.id },
        };
      },
    ),
    update_session: writeAction(
      sessionPatch.extend({ sessionId: idSchema }).strict(),
      (owner, b) => {
        const s = session(owner, b.sessionId);
        const { sessionId: _, ...patch } = b;
        ensure(Object.keys(patch).length, "Nothing to update");
        const sRec = asRec(s);
        const previous = Object.fromEntries(
          Object.keys(patch).map((k) => [
            k,
            k === "reviewModel" ? domain.reviewModel(s) : sRec[k],
          ]),
        );
        const value = actions.updateSession(owner, s.id, patch);
        const vRec = asRec(value);
        return {
          result: { sessionId: s.id, updated: Object.keys(patch) },
          title: `Changed ${Object.keys(patch)
            .map((k) =>
              k === "contextDocumentIds"
                ? "documents"
                : k === "reviewModel"
                  ? "review model"
                  : k,
            )
            .join(", ")} of session “${value.title}”`,
          target: { projectId: s.projectId, sessionId: s.id },
          undo: {
            action: "update_session",
            input: { sessionId: s.id, ...previous },
          },
          applied: {
            kind: "session",
            id: s.id,
            fields: Object.fromEntries(
              Object.keys(patch).map((k) => [k, vRec[k]]),
            ),
          },
        };
      },
    ),
    interrupt: writeAction(sessionInput, (owner, b) => {
      const s = session(owner, b.sessionId);
      domain.interrupt(s.id, owner);
      return {
        result: { sessionId: s.id, status: "paused" },
        title: `Paused session “${s.title}”`,
        target: { projectId: s.projectId, sessionId: s.id },
        undo: { action: "resume", input: { sessionId: s.id } },
        applied: { kind: "session", id: s.id, fields: { status: "paused" } },
      };
    }),
    resume: writeAction(sessionInput, (owner, b, ctx) => {
      const s = session(owner, b.sessionId);
      if (ctx && domain.resumesDelivery(s.id)) allow(ctx, "resume_delivery");
      const value = domain.resume(s.id, owner);
      return {
        result: { sessionId: s.id, status: value.status },
        title: `Resumed session “${s.title}”`,
        target: { projectId: s.projectId, sessionId: s.id },
        undo: { action: "interrupt", input: { sessionId: s.id } },
      };
    }),
    archive_session: writeAction(sessionInput, (owner, b) =>
      archiveSession(owner, b.sessionId, true),
    ),
    restore_session: writeAction(sessionInput, (owner, b) =>
      archiveSession(owner, b.sessionId, false),
    ),
    prepare_environment: writeAction(sessionInput, (owner, b) =>
      environment(owner, b.sessionId, "prepare"),
    ),
    sleep_environment: writeAction(sessionInput, (owner, b) =>
      environment(owner, b.sessionId, "sleep"),
    ),
    refresh_preview: writeAction(sessionInput, (owner, b) =>
      environment(owner, b.sessionId, "refresh"),
    ),
    update_settings: writeAction(settingsUpdate, (_owner, b) => {
      const stored = store.require("settings", "settings");
      // Absent means off, so undo restores an explicit value.
      const settings = {
        ...stored,
        automationsPaused: !!stored.automationsPaused,
      };
      const next = settingsPatch.parse({
        providers: { ...settings.providers, ...b.providers },
        review: b.review ?? settings.review,
        automation: b.automation ?? settings.automation,
        defaultProvider: b.defaultProvider ?? settings.defaultProvider,
        capacity: b.capacity ?? settings.capacity,
        automationsPaused: b.automationsPaused ?? settings.automationsPaused,
      });
      const bRec = asRec(b);
      const settingsRec = asRec(settings);
      const keys = Object.keys(b).filter((k) => bRec[k] !== undefined);
      ensure(keys.length, "Nothing to update");
      const value = actions.updateSettings(next);
      const vRec = asRec(value);
      return {
        result: { updated: keys },
        title: `Changed settings: ${keys.join(", ")}`,
        target: {},
        undo: {
          action: "update_settings",
          input: Object.fromEntries(keys.map((k) => [k, settingsRec[k]])),
        },
        applied: {
          kind: "settings",
          id: "settings",
          fields: Object.fromEntries(keys.map((k) => [k, vRec[k]])),
        },
      };
    }),
    // Automations: the Workspace writes those that may go as far as build;
    // higher grants, and every change to the Workspace's own automations
    // but turning one off or deleting it, are proposals the owner applies
    // (see needsOwner).
    create_automation: writeAction(automationCreateSchema, (owner, b, ctx) => {
      const p = automationProject(owner, b.projectId, ctx);
      const a = actions.automations.create(owner, b);
      return {
        result: { automationId: a.id, enabled: a.enabled },
        title: `Created automation “${a.name}” in ${p.name}`,
        target: { projectId: p.id },
        undo: { action: "delete_automation", input: { automationId: a.id } },
        applied: {
          kind: "automation",
          id: a.id,
          fields: automationFields(a),
        },
      };
    }),
    update_automation: writeAction(
      automationPatchSchema.extend({ automationId: idSchema }).strict(),
      (owner, b, ctx) => {
        const { automationId, ...patch } = b;
        const before = actions.automations.get(owner, automationId);
        automationProject(owner, before.projectId, ctx);
        ensure(Object.keys(patch).length, "Nothing to update");
        const a = actions.automations.update(owner, automationId, patch);
        const beforeFields = asRec(automationFields(before));
        const afterFields = asRec(automationFields(a));
        const previous: Record<string, unknown> = Object.fromEntries(
          Object.keys(patch).map((k) => [k, beforeFields[k] ?? null]),
        );
        // Action patches merge: omission cannot undo adding an override.
        if (patch.action)
          previous.action = {
            ...before.action,
            model: before.action.model ?? null,
          };
        return {
          result: { automationId: a.id, updated: Object.keys(patch) },
          title: `Changed ${Object.keys(patch).join(", ")} of automation “${a.name}”`,
          target: { projectId: a.projectId },
          undo: {
            action: "update_automation",
            input: { automationId: a.id, ...previous },
          },
          applied: {
            kind: "automation",
            id: a.id,
            fields: Object.fromEntries(
              Object.keys(patch).map((k) => [k, afterFields[k] ?? null]),
            ),
          },
        };
      },
    ),
    enable_automation: writeAction(
      z.object({ automationId: idSchema, enabled: z.boolean() }).strict(),
      (owner, b, ctx) => {
        const before = actions.automations.get(owner, b.automationId);
        // Turning one off takes nothing away the owner can't undo; the
        // built-in, the owner's own safety net, stays theirs to turn off.
        automationProject(
          owner,
          before.projectId,
          ctx,
          !b.enabled && !before.builtIn,
        );
        const a = actions.automations.update(owner, b.automationId, {
          enabled: b.enabled,
        });
        return {
          result: { automationId: a.id, enabled: a.enabled },
          title: `Turned ${a.enabled ? "on" : "off"} automation “${a.name}”`,
          target: { projectId: a.projectId },
          undo: {
            action: "enable_automation",
            input: { automationId: a.id, enabled: before.enabled },
          },
          applied: {
            kind: "automation",
            id: a.id,
            fields: { enabled: a.enabled },
          },
        };
      },
    ),
    delete_automation: writeAction(
      z.object({ automationId: idSchema }).strict(),
      (owner, b, ctx) => {
        const a = actions.automations.get(owner, b.automationId);
        // Undo can't bring back the access that names it, so deleting one
        // that access names is the owner's to apply.
        automationProject(
          owner,
          a.projectId,
          ctx,
          !grantsNaming(owner, a.id).length,
        );
        actions.automations.remove(owner, a.id);
        const {
          id: _,
          createdAt: __,
          updatedAt: ___,
          ownerId: ____,
          builtIn: _____,
          ...kept
        } = a;
        return {
          result: { automationId: a.id, deleted: true },
          title: `Deleted automation “${a.name}”`,
          target: { projectId: a.projectId },
          // Undo creates it again, as it was (its runs stay in the history).
          undo: {
            action: "create_automation",
            input: {
              ...kept,
              ...(kept.schedule && {
                schedule: { cron: kept.schedule.cron, tz: kept.schedule.tz },
              }),
            },
          },
        };
      },
    ),
    run_automation: writeAction(
      z.object({ automationId: idSchema }).strict(),
      (owner, b, ctx) => {
        const a = actions.automations.get(owner, b.automationId);
        automationProject(owner, a.projectId, ctx);
        // Work for an automation's run starts the next run in its chain,
        // under that automation's limits, not as the owner's own Run now.
        const run = actions.automations.runNow(
          owner,
          a.id,
          randomUUID(),
          causeOf(ctx?.origin),
        );
        return {
          result: {
            runId: run.id,
            status: run.status,
            ...(run.sessionId && { sessionId: run.sessionId }),
            ...(run.reason && { reason: run.reason }),
          },
          title: `Ran automation “${a.name}”`,
          target: {
            projectId: a.projectId,
            ...(run.sessionId && { sessionId: run.sessionId }),
          },
        };
      },
    ),
    // Snippets: text the owner reuses as {{Name}}. Changing one in use
    // changes the instructions that use it, so that is the owner's to apply.
    create_snippet: writeAction(snippetCreateSchema, (owner, b) => {
      const created = actions.snippets.create(owner, b);
      return {
        result: { snippetId: created.id, name: created.name },
        title: `Created snippet “${created.name}”`,
        undo: { action: "delete_snippet", input: { snippetId: created.id } },
        applied: {
          kind: "snippet",
          id: created.id,
          fields: snippetFields(created),
        },
      };
    }),
    update_snippet: writeAction(
      snippetPatchSchema.extend({ snippetId: idSchema }).strict(),
      (owner, b) => {
        const { snippetId, ...patch } = b;
        ensure(Object.keys(patch).length, "Nothing to update");
        const before = actions.snippets.get(owner, snippetId);
        const after = actions.snippets.update(owner, snippetId, patch);
        const keys = Object.keys(patch) as ("name" | "text")[];
        return {
          result: { snippetId: after.id, updated: keys },
          title: `Changed ${keys.join(" and ")} of snippet “${after.name}”`,
          undo: {
            action: "update_snippet",
            input: {
              snippetId: after.id,
              ...Object.fromEntries(keys.map((k) => [k, before[k]])),
            },
          },
          applied: {
            kind: "snippet",
            id: after.id,
            fields: Object.fromEntries(keys.map((k) => [k, after[k]])),
          },
        };
      },
    ),
    delete_snippet: writeAction(
      z.object({ snippetId: idSchema }).strict(),
      (owner, b) => {
        const s = actions.snippets.get(owner, b.snippetId);
        actions.snippets.remove(owner, s.id);
        return {
          result: { snippetId: s.id, deleted: true },
          title: `Deleted snippet “${s.name}”`,
          undo: { action: "create_snippet", input: snippetFields(s) },
        };
      },
    ),
    open_draft_pr: writeAction(sessionInput, (owner, b, ctx) =>
      deliver(owner, b.sessionId, "open_draft_pr", ctx),
    ),
    merge_main: writeAction(sessionInput, (owner, b, ctx) =>
      deliver(owner, b.sessionId, "merge_main", ctx),
    ),
    review_fix: writeAction(sessionInput, (owner, b, ctx) =>
      deliver(owner, b.sessionId, "review_fix", ctx),
    ),
    retry_review: writeAction(sessionInput, (owner, b, ctx) =>
      deliver(owner, b.sessionId, "retry_review", ctx),
    ),
  };
  const digest = (value: unknown) =>
    createHash("sha256").update(canonicalJson(value)).digest("hex");
  const ownerSchemas: Record<string, z.ZodType> = {
    allow_container_engine: z
      .object({ projectId: idSchema, allow: z.boolean() })
      .strict(),
    promote_data_on_merge: z
      .object({ projectId: idSchema, promote: z.boolean() })
      .strict(),
    save_project_data: sessionInput,
    reset_session_data: sessionInput,
  };
  function proposalInput(
    owner: string,
    action: string,
    raw: Record<string, unknown>,
  ): Record<string, unknown> {
    if (action === "update_project") {
      const b = projectUpdate
        .extend({
          removeDefinitionFields: z
            .array(
              z.enum(
                Object.keys(definitionSchema.shape) as [string, ...string[]],
              ),
            )
            .max(30)
            .optional(),
          definition: z
            .object(definitionSchema.shape)
            .partial()
            .strict()
            .optional(),
        })
        .strict()
        .parse(raw);
      const p = project(owner, b.projectId);
      ensure(Object.keys(b).length > 1, "Nothing to update");
      const { removeDefinitionFields, ...fields } = b;
      const definition = { ...p.definition, ...b.definition } as Record<
        string,
        unknown
      >;
      for (const key of removeDefinitionFields ?? []) delete definition[key];
      return projectUpdate.parse({
        ...fields,
        ...(b.documents && {
          documents: b.documents.map((d) => {
            const { version, ...value } = document(p, d);
            return value;
          }),
        }),
        ...(b.sources && {
          sources: b.sources.map((r) => sourceFields(p, r)),
        }),
        ...((b.definition || removeDefinitionFields?.length) && {
          definition: definitionSchema.parse(definition),
        }),
      });
    }
    if (action === "create_project") {
      const b = projectCreate.parse(raw);
      return {
        ...b,
        instructions: b.instructions ?? "",
        documents: (b.documents ?? []).map((d) => {
          const { version, ...value } = document(
            { documents: [] } as unknown as Project,
            d,
          );
          return value;
        }),
        sources: (b.sources ?? []).map((r) => sourceFields(undefined, r)),
        definition: b.definition ?? defaultDefinition(),
      };
    }
    const schema = ownerSchemas[action] ?? writes[action]?.schema;
    ensure(schema, "Unsupported proposal action");
    const parsed = schema.parse(raw);
    const b =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    if (
      action === "update_settings" &&
      b.providers &&
      typeof b.providers === "object"
    )
      b.providers = {
        ...store.require("settings", "settings").providers,
        ...(b.providers as Record<string, unknown>),
      };
    // The Workspace's own automations are the owner's to apply here.
    if (typeof b.projectId === "string")
      if (action === "create_automation")
        automationProject(owner, b.projectId, undefined);
      else project(owner, b.projectId);
    if (typeof b.sessionId === "string") session(owner, b.sessionId);
    return b;
  }
  function proposalBefore(
    owner: string,
    action: string,
    b: Record<string, unknown>,
  ): Record<string, unknown> {
    if (
      action === "create_project" ||
      action === "create_automation" ||
      action === "create_snippet"
    )
      return {};
    if (automationActions.has(action))
      return automationFields(
        actions.automations.get(owner, String(b.automationId)),
      );
    if (action === "update_snippet")
      return snippetFields(actions.snippets.get(owner, String(b.snippetId)));
    if (action === "update_settings") {
      const stored = asRec(store.require("settings", "settings"));
      return Object.fromEntries(Object.keys(b).map((k) => [k, stored[k]]));
    }
    if (action === "update_project") {
      const p = asRec(
        current(owner, {
          kind: "project",
          id: String(b.projectId),
          fields: {},
        }),
      );
      return Object.fromEntries(
        Object.keys(b)
          .filter((k) => k !== "projectId")
          .map((k) => [k, p[k]]),
      );
    }
    if (action === "update_session") {
      const s = session(owner, String(b.sessionId)),
        sRec = asRec(s);
      return Object.fromEntries(
        Object.keys(b)
          .filter((k) => k !== "sessionId")
          .map((k) => [
            k,
            k === "reviewModel" ? domain.reviewModel(s) : sRec[k],
          ]),
      );
    }
    if (action === "allow_container_engine")
      return {
        allow: !!project(owner, String(b.projectId)).allowContainerEngine,
      };
    if (action === "promote_data_on_merge")
      return {
        promote: !!project(owner, String(b.projectId)).data?.promoteOnMerge,
      };
    const s = session(owner, String(b.sessionId)),
      p = project(owner, s.projectId),
      env = store.require("environments", s.id);
    return {
      sessionId: s.id,
      projectId: p.id,
      definition: env.definition,
      generation: env.generation,
      data: p.data ?? null,
    };
  }
  type ProjectDoc = { id?: string; name: string; content: string };
  interface ProjectView {
    name: string;
    instructions: string;
    documents: ProjectDoc[];
    sources: unknown[];
    definition: Record<string, unknown>;
    [key: string]: unknown;
  }
  // An update_project proposal's parts: "definition.<key>", "document:<id>",
  // "new document:<name>", or a whole field. A value read from the project
  // view `current` gives, or from the proposal's input; null when absent.
  // Several documents under a new document's name match neither its value
  // nor its absence, so the proposal is stale.
  function partValue(v: Record<string, unknown>, key: string) {
    if (key.startsWith("definition.")) {
      const def = v.definition as Record<string, unknown> | undefined;
      return def?.[key.slice(11)] ?? null;
    }
    if (!key.includes(":")) return v[key] ?? null;
    const id = key.slice(key.indexOf(":") + 1);
    const docsList = Array.isArray(v.documents)
      ? (v.documents as ProjectDoc[])
      : [];
    const ds = docsList
      .filter((x) => (key.startsWith("new ") ? x.name === id : x.id === id))
      .map((d) => ({ name: d.name, content: d.content }));
    return ds.length > 1 ? ds : (ds[0] ?? null);
  }
  const projectView = (owner: string, id: string): ProjectView =>
    current(owner, {
      kind: "project",
      id,
      fields: {},
    }) as unknown as ProjectView;
  /** What an update_project proposal changes: each part, as a key. */
  function projectParts(
    owner: string,
    raw: Record<string, unknown>,
    b: z.output<typeof projectUpdate>,
  ) {
    const p = projectView(owner, b.projectId);
    const keys = ["name", "instructions", "sources"].filter((k) => k in b);
    const rawDef =
      raw.definition && typeof raw.definition === "object"
        ? (raw.definition as Record<string, unknown>)
        : {};
    const removed = Array.isArray(raw.removeDefinitionFields)
      ? (raw.removeDefinitionFields as string[])
      : [];
    for (const k of [...Object.keys(rawDef), ...removed])
      keys.push(`definition.${k}`);
    if (b.documents) {
      const ids = b.documents.map((d) => d.id);
      ensure(
        new Set(ids).size === ids.length,
        "Document identifiers must be unique",
      );
      // A reorder, or a new document sharing a name, keeps the whole list.
      const kept = p.documents.filter((d) => ids.includes(d.id));
      const all: ProjectDoc[] = [...p.documents, ...b.documents];
      if (
        kept.map((d) => d.id).join() !==
          ids
            .filter((id): id is string => !!id && kept.some((d) => d.id === id))
            .join() ||
        b.documents.some(
          (d) =>
            !kept.some((x) => x.id === d.id) &&
            all.some((x) => x.id !== d.id && x.name === d.name),
        )
      )
        keys.push("documents");
      else {
        for (const d of b.documents) {
          const known = p.documents.find((x) => x.id === d.id);
          if (!known) keys.push(`new document:${d.name}`);
          else if (known.name !== d.name || known.content !== d.content)
            keys.push(`document:${d.id}`);
        }
        for (const d of p.documents)
          if (d.id && !ids.includes(d.id)) keys.push(`document:${d.id}`);
      }
    }
    return Object.fromEntries(keys.map((k) => [k, digest(partValue(p, k))]));
  }
  /**
   * Where a proposal's target stands: "pending" to apply, "stale" once what
   * it read changed, or "in_effect" when every part already holds its value.
   * A part changed only to its proposed value is not a conflict, but one
   * whose combined write is no longer valid is stale.
   */
  function proposalTarget(owner: string, p: Tables["proposals"]) {
    if (!p.parts)
      return digest(proposalBefore(owner, p.action, p.input)) === p.beforeHash
        ? "pending"
        : "stale";
    const v = projectView(owner, p.input.projectId as string);
    let open = false;
    for (const [key, hash] of Object.entries(p.parts)) {
      const value = digest(partValue(v, key));
      if (value === digest(partValue(p.input, key))) continue;
      if (value !== hash) return "stale";
      open = true;
    }
    if (!open) return "in_effect";
    try {
      const w = projectUpdate.parse(proposalWrite(owner, p));
      const ids = (w.documents ?? []).map((d) => d.id);
      return new Set(ids).size === ids.length ? "pending" : "stale";
    } catch (e) {
      if (e instanceof z.ZodError || e instanceof DomainError) return "stale";
      throw e;
    }
  }
  /**
   * What Apply writes: the input, or for a proposal with parts, its parts
   * over the project as it is now. Untouched definition keys and documents
   * keep their current values and places; new documents are appended.
   */
  function proposalWrite(
    owner: string,
    p: Tables["proposals"],
  ): Record<string, unknown> {
    if (!p.parts) return p.input;
    const b = p.input as z.output<typeof projectUpdate>;
    const v = projectView(owner, b.projectId);
    const out: Record<string, unknown> = { ...b };
    if (b.definition) {
      const defInput = b.definition as Record<string, unknown>;
      const definition: Record<string, unknown> = { ...v.definition };
      for (const key of Object.keys(p.parts))
        if (key.startsWith("definition.")) {
          const k = key.slice(11);
          if (k in defInput) definition[k] = defInput[k];
          else delete definition[k];
        }
      out.definition = definitionSchema.parse(definition);
    }
    if (b.documents && !p.parts.documents) {
      let documents: ProjectDoc[] = [...v.documents];
      for (const key of Object.keys(p.parts)) {
        const id = key.slice(key.indexOf(":") + 1);
        if (key.startsWith("document:")) {
          const d = b.documents.find((x) => x.id === id);
          documents = d
            ? documents.map((x) => (x.id === id ? d : x))
            : documents.filter((x) => x.id !== id);
        } else if (
          key.startsWith("new document:") &&
          !documents.some((x) => x.name === id)
        ) {
          const added = b.documents.find((x) => x.name === id);
          if (added) documents = [...documents, added];
        }
      }
      out.documents = documents;
    }
    return out;
  }
  domain.registerProposal = (a, raw) => {
    if (a.mime !== proposalMime) return;
    ensure(
      domain.inWorkspace(
        domain.session(
          a.sessionId,
          store.require("sessions", a.sessionId).ownerId,
        ),
      ),
      "Only Workspace publishes action proposals",
      403,
    );
    const body = workspaceProposalSchema.parse(JSON.parse(raw));
    const ws = store.require("sessions", a.sessionId);
    ensure(
      !store
        .all("proposals", { sessionId: ws.id })
        .some((p) => p.artifactId === a.artifactId && p.appliedAt),
      "This proposal was already applied; create a new proposal",
      409,
    );
    ensure(
      store.list("proposals", { executionId: a.executionId, limit: 500 })
        .length < 30,
      "Too many proposals in this turn",
      429,
    );
    ensure(
      !/\[redacted(?:\s[^\]]*)?\]/i.test(JSON.stringify(body.input)),
      "A proposal cannot replace configuration with redacted values; omit unchanged fields",
      400,
    );
    const b = proposalInput(ws.ownerId, body.action, body.input);
    const before = proposalBefore(ws.ownerId, body.action, b);
    store.put("proposals", {
      ...entity(a.id),
      ownerId: ws.ownerId,
      projectId: ws.projectId,
      sessionId: ws.id,
      executionId: a.executionId ?? "",
      artifactId: a.artifactId,
      action: body.action,
      input: b,
      beforeHash: digest(before),
      ...(body.action === "update_project" && {
        parts: projectParts(
          ws.ownerId,
          body.input,
          b as z.output<typeof projectUpdate>,
        ),
      }),
      before: redactDeep(before),
      after: redactDeep(b),
    });
    // Exact values stay in the private compiled proposal. Public evidence uses
    // structured redaction so secret-named fields are masked as well as text.
    return JSON.stringify(redactDeep(body));
  };
  /**
   * A snippet write that changes text already in use: a snippet created or
   * renamed under a name instructions already say, or one in use changed.
   * Those change project instructions, which are the owner's, or automation
   * instructions of any grant, so the Workspace proposes them.
   */
  function snippetInUse(owner: string, input: unknown) {
    const b = (input ?? {}) as Record<string, unknown>;
    const used = (name: unknown) =>
      typeof name === "string" &&
      !!name.trim() &&
      actions.snippets.inUse(actions.snippets.usedIn(owner, name));
    const known =
      typeof b.snippetId === "string"
        ? store.get("snippets", b.snippetId)
        : undefined;
    if (known && known.ownerId !== owner) return false;
    return used(b.name) || (!!known && used(known.name));
  }
  /**
   * Automation changes that would let runs go past build (a review, a PR or
   * a merge) are the owner's to apply: the Workspace proposes them. So is
   * every change to the Workspace's own automations, whatever their grant,
   * but turning one off or deleting one no access names: their runs are
   * Workspace sessions, which act across every project.
   */
  function needsOwner(owner: string, action: string, input: unknown) {
    if (snippetActions.has(action)) return snippetInUse(owner, input);
    if (!automationActions.has(action)) return false;
    const b = (input ?? {}) as Record<string, unknown>;
    const known =
      typeof b.automationId === "string"
        ? store.get("automations", b.automationId)
        : undefined;
    if (known && known.ownerId !== owner) return false;
    const where =
      action === "create_automation" ? b.projectId : known?.projectId;
    const own =
      typeof where === "string" &&
      store.get("projects", where)?.ownerId === owner &&
      !!store.get("projects", where)?.scope;
    if (own) {
      if (action === "enable_automation")
        return b.enabled !== false || !!known?.builtIn;
      if (action === "delete_automation")
        return !!known && grantsNaming(owner, known.id).length > 0;
      return true;
    }
    const grant: Grant =
      typeof b.grant === "string" &&
      (grants as readonly string[]).includes(b.grant)
        ? (b.grant as Grant)
        : (known?.grant ?? (action === "create_automation" ? "build" : "read"));
    if (action === "update_automation" || action === "create_automation")
      return grants.indexOf(grant) > grants.indexOf("build");
    if (action === "enable_automation")
      return !!b.enabled && grants.indexOf(grant) > grants.indexOf("build");
    if (action === "run_automation")
      return grants.indexOf(grant) > grants.indexOf("build");
    return false;
  }
  function propose(e: Execution, action: string, input: unknown) {
    const raw = z.record(z.string(), z.unknown()).parse(input);
    const { requestId, ...fields } = raw;
    return domain.publishArtifact(e.id, e.leaseToken!, {
      action: "create",
      requestId: idSchema.parse(requestId ?? randomUUID()),
      kind: "document",
      name: `Proposed ${action.replaceAll("_", " ")}`,
      mime: proposalMime,
      content: JSON.stringify({
        format: proposalFormat,
        action,
        input: fields,
      }),
    });
  }
  /** What a proposal does, in workbench wording, and what to know first. */
  function describe(owner: string, p: Tables["proposals"]) {
    const target = p.input.projectId
      ? domain.project(p.input.projectId as string, owner).name
      : undefined;
    const targetSession = p.input.sessionId
      ? domain.session(p.input.sessionId as string, owner)
      : undefined;
    const sessionLabel = targetSession
      ? `“${targetSession.title}” in ${domain.project(targetSession.projectId, owner).name}`
      : "";
    const newRepository =
      p.action === "create_project"
        ? (p.input.newRepository as
            { name: string; private: boolean } | undefined)
        : undefined;
    // An automation it names, and whether it's one of the Workspace's own.
    const automation =
      typeof p.input.automationId === "string"
        ? store.get("automations", p.input.automationId)
        : undefined;
    const automationProjectId =
      p.action === "create_automation"
        ? (p.input.projectId as string)
        : automation?.ownerId === owner
          ? automation.projectId
          : undefined;
    const ownAutomation =
      automationActions.has(p.action) &&
      !!automationProjectId &&
      isWorkspace(owner, automationProjectId);
    const title =
      p.action === "allow_container_engine"
        ? `${p.input.allow ? "Allow" : "Stop allowing"} a container engine in ${target}’s sessions`
        : p.action === "create_project"
          ? `Create project ${p.input.name}${
              newRepository
                ? ` with a new ${newRepository.private ? "private" : "public"} GitHub repository ${newRepository.name}`
                : ""
            }`
          : targetSession
            ? `${p.action.replaceAll("_", " ")} — ${sessionLabel}`
            : automation && automation.ownerId === owner
              ? `${p.action.replaceAll("_", " ")} — “${automation.name}” in ${domain.project(automation.projectId, owner).name}`
              : target
                ? `${p.action.replaceAll("_", " ")} — ${target}`
                : p.action.replaceAll("_", " ");
    const warning =
      p.action === "allow_container_engine" && p.input.allow
        ? "Locally the engine is a privileged container: code in those sessions effectively gets access to this computer."
        : p.action === "reset_session_data"
          ? "Its databases and file volumes are replaced. Code and checkpoints are kept."
          : newRepository
            ? `Applying creates the ${newRepository.private ? "private" : "public"} repository ${newRepository.name} on the connected GitHub account${newRepository.private ? "" : ", visible to everyone"}.`
            : p.action === "delete_automation" && automation
              ? `It leaves the access that names it (${
                  grantsNaming(owner, automation.id)
                    .map((g) => g.connectionName)
                    .join(", ") || "none now"
                }); undo creates it again without that access.`
              : ownAutomation &&
                  p.action !== "enable_automation" &&
                  p.action !== "delete_automation"
                ? "Its runs are Workspace sessions: within its grant they can read and propose operations on every project's connections, start and message sessions, and create automations up to build, without asking."
                : ownAutomation && p.input.enabled
                  ? "Once on, its runs are Workspace sessions that act across every project within its grant."
                  : undefined;
    return { title, warning };
  }
  /** When a proposal version stops being applicable, unapplied. */
  const proposalExpiry = (p: Tables["proposals"]) =>
    new Date(Date.parse(p.createdAt) + proposalLifetimeMs).toISOString();
  /**
   * Where a proposal artifact stands, from all its versions: applied once any
   * version was; otherwise its latest version decides, and it expires a week
   * after it was published, as batches do.
   */
  function proposalStatus(
    owner: string,
    p: Tables["proposals"],
    versions: Tables["proposals"][],
    latestId: string | undefined,
  ) {
    if (versions.some((x) => x.appliedAt)) return "applied";
    if (latestId !== p.id) return "superseded";
    if (p.discardedAt) return "discarded";
    if (proposalExpiry(p) <= now()) return "expired";
    return proposalTarget(owner, p);
  }
  function proposalView(owner: string, id: string) {
    const a = store.require("artifacts", id);
    domain.session(a.sessionId, owner);
    const p = store.get("proposals", id);
    if (!p)
      return {
        status: a.appliedAt ? "applied" : "legacy",
        message: "This proposal needs a new version before it can be applied.",
      };
    const latest = store.latestArtifactVersion(a.sessionId, a.artifactId);
    const versions = store
      .all("proposals", { sessionId: a.sessionId })
      .filter((x) => x.artifactId === a.artifactId);
    // This route is owner-authenticated. Approval must show the same complete
    // input Apply uses, including values masked in agent-readable artifacts:
    // what it writes now, what it wrote, or else what was proposed.
    const status = proposalStatus(owner, p, versions, latest?.id);
    const record =
      p.parts && typeof p.result?.actionId === "string"
        ? store.get("actions", p.result.actionId)
        : undefined;
    const after =
      status === "pending"
        ? proposalWrite(owner, p)
        : record?.applied
          ? {
              projectId: p.input.projectId,
              ...(record.applied as Applied).fields,
            }
          : p.input;
    return {
      id: a.id,
      artifactId: a.artifactId,
      action: p.action,
      ...describe(owner, p),
      before: proposalBefore(owner, p.action, after),
      after,
      status,
    };
  }
  function applyProposal(owner: string, id: string, raw: unknown) {
    const b = proposalApplySchema.parse(raw);
    return store.transaction(() => {
      const a = store.require("artifacts", id);
      domain.session(a.sessionId, owner);
      ensure(b.expectedVersionId === id, "Proposal version changed", 409);
      const p = store.get("proposals", id);
      ensure(
        p && p.ownerId === owner,
        "This proposal needs a new validated version",
        409,
      );
      ensure(
        Object.hasOwn(proposalActions, p.action),
        "This action is no longer supported",
        409,
      );
      ensure(!p.discardedAt, "This proposal was discarded", 409);
      const fingerprint = digest({ id, ...b });
      const saved = store.dedupe(`proposal-apply:${owner}`, b.requestId, () => {
        const consumed = store
          .all("proposals", { sessionId: a.sessionId })
          .find((x) => x.artifactId === a.artifactId && x.appliedAt);
        ensure(!consumed, "This proposal was already applied", 409);
        ensure(
          store.latestArtifactVersion(a.sessionId, a.artifactId)?.id === id,
          "Proposal was superseded",
          409,
        );
        ensure(
          proposalExpiry(p) > now(),
          "This proposal expired; ask Workspace for a new one",
          409,
        );
        const target = proposalTarget(owner, p);
        ensure(
          target !== "stale",
          "Target changed since the proposal; request a new proposal",
          409,
        );
        ensure(
          target !== "in_effect",
          "This proposal is already in effect",
          409,
        );
        let out: Outcome;
        if (writes[p.action])
          out = writes[p.action].run(
            owner,
            writes[p.action].schema.parse(proposalWrite(owner, p)),
            undefined,
            id,
          );
        else if (
          p.action === "allow_container_engine" ||
          p.action === "promote_data_on_merge"
        ) {
          const input = p.input as {
            projectId: string;
            allow?: boolean;
            promote?: boolean;
          };
          actions.updateProject(
            owner,
            input.projectId,
            p.action === "allow_container_engine"
              ? { allowContainerEngine: !!input.allow }
              : { data: { promoteOnMerge: !!input.promote } },
          );
          out = {
            title: `Applied ${p.action.replaceAll("_", " ")}`,
            target: { projectId: input.projectId },
            result: { projectId: input.projectId },
          };
        } else {
          const s = session(owner, p.input.sessionId as string);
          const op = domain.operations.request(
            s,
            p.action === "save_project_data" ? "save-data" : "reset-data",
          );
          out = {
            title: `Requested ${p.action.replaceAll("_", " ")}`,
            target: { projectId: s.projectId, sessionId: s.id },
            result: { operationId: op.id },
          };
        }
        const record = store.put("actions", {
          ...entity(),
          projectId: p.projectId,
          sessionId: p.sessionId,
          executionId: p.executionId,
          action: p.action,
          title: out.title,
          target: out.target ?? {},
          ...(out.undo && { undo: out.undo }),
          ...(out.applied && { applied: out.applied }),
        });
        const result = {
          status: "applied",
          actionId: record.id,
          ...out.result,
        };
        store.put("proposals", { ...p, appliedAt: now(), result });
        store.put("artifacts", { ...a, appliedAt: now() });
        store.event("artifact.applied", { id: a.id }, a.projectId, a.sessionId);
        store.event(
          "workspace.action",
          { id: record.id },
          p.projectId,
          p.sessionId,
        );
        return { fingerprint, result };
      });
      ensure(
        saved.fingerprint === fingerprint,
        "Apply requestId was already used for a different proposal",
        409,
      );
      return saved.result;
    });
  }
  // Workspace proposals in the owner's inbox: each proposal artifact once,
  // under its artifact id, as its versions together stand. Applying stays
  // Owner Apply on the latest version, in the session that published it.
  const unread = new Set([
    "projectId",
    "sessionId",
    "automationId",
    "snippetId",
  ]);
  const ownersProject = (owner: string, id: unknown) => {
    const p = typeof id === "string" ? store.get("projects", id) : undefined;
    return p?.ownerId === owner ? p.id : undefined;
  };
  function proposalApproval(
    owner: string,
    versions: Tables["proposals"][],
  ): ApprovalView | undefined {
    const { sessionId, artifactId } = versions[0];
    const latest = store.latestArtifactVersion(sessionId, artifactId);
    const applied = versions.find((x) => x.appliedAt);
    const p = applied ?? versions.find((x) => x.id === latest?.id);
    if (!p) return;
    // A target that's gone can't be applied any more, like one that changed.
    let status: string, title: string, warning: string | undefined;
    try {
      status = proposalStatus(owner, p, versions, latest?.id);
      ({ title, warning } = describe(owner, p));
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      status = applied ? "applied" : p.discardedAt ? "discarded" : "stale";
      title = p.action.replaceAll("_", " ");
    }
    const input = p.input;
    const automation =
      typeof input.automationId === "string"
        ? store.get("automations", input.automationId)
        : undefined;
    const target =
      ownersProject(owner, input.projectId) ??
      (typeof input.sessionId === "string"
        ? ownersProject(
            owner,
            store.get("sessions", input.sessionId)?.projectId,
          )
        : undefined) ??
      ownersProject(owner, automation?.projectId);
    const fields = Object.keys(input).filter((k) => !unread.has(k));
    const decidedAt =
      status === "applied"
        ? applied!.appliedAt
        : status === "discarded"
          ? p.discardedAt
          : status === "expired"
            ? proposalExpiry(p)
            : undefined;
    return {
      id: artifactId,
      provider: "workspace",
      kind: "action",
      title: title[0].toUpperCase() + title.slice(1),
      ...(target && { projectId: target }),
      proposedBy: {
        kind: "workspace",
        sessionId: p.sessionId,
        executionId: p.executionId,
      },
      status:
        status === "pending"
          ? "pending"
          : status === "applied" || status === "in_effect"
            ? "applied"
            : status === "discarded"
              ? "discarded"
              : "expired",
      needs: "apply",
      items: [
        {
          label: fields.length
            ? `Sets ${fields.join(", ")}`
            : title[0].toUpperCase() + title.slice(1),
          ...(warning && { detail: warning }),
          ...(p.action === "reset_session_data" && { destructive: true }),
        },
      ],
      opens: {
        kind: "artifact",
        sessionId: p.sessionId,
        artifactId,
        versionId: latest?.id ?? p.id,
      },
      createdAt: p.createdAt,
      ...(decidedAt && { decidedAt }),
      ...(status === "pending" && { expiresAt: proposalExpiry(p) }),
    };
  }
  const versionsOf = (owner: string, artifactId: string) =>
    store.all("proposals", { ownerId: owner, where: { artifactId } });
  const approvals: ApprovalProvider = {
    list(owner, filter = {}) {
      const byArtifact = new Map<string, Tables["proposals"][]>();
      for (const p of store.all("proposals", { ownerId: owner })) {
        const versions = byArtifact.get(p.artifactId);
        if (versions) versions.push(p);
        else byArtifact.set(p.artifactId, [p]);
      }
      // Applied ones are decided for good: the inbox's count, which every
      // state refresh reads, skips them, and history keeps only recent ones.
      const since = new Date(Date.now() - approvalHistoryMs).toISOString();
      const listed = [...byArtifact.values()].filter((versions) => {
        const applied = versions.find((x) => x.appliedAt)?.appliedAt;
        return !applied || (filter.status !== "open" && applied > since);
      });
      return approvalPage(
        listed.flatMap((versions) => proposalApproval(owner, versions) ?? []),
        filter,
      );
    },
    get(owner, id) {
      const versions = versionsOf(owner, id);
      return versions.length ? proposalApproval(owner, versions) : undefined;
    },
    discard(owner, id) {
      return store.transaction(() => {
        const a = approvals.get(owner, id);
        ensure(a, "Approval not found", 404);
        ensure(
          a.status === "pending",
          "Only a proposal not yet applied can be discarded",
          409,
        );
        const versionId = (a.opens as { versionId: string }).versionId;
        const p = store.require("proposals", versionId);
        store.put("proposals", { ...p, discardedAt: now() });
        store.event(
          "approval.discarded",
          { id: versionId },
          p.projectId,
          p.sessionId,
        );
        return approvals.get(owner, id)!;
      });
    },
  };
  domain.proposeDefinition = (e, definition) => {
    const via = workspaceVia(
      e.origin ?? store.get("messages", e.messageId)?.origin,
    );
    ensure(via, "Missing Workspace origin");
    const ws = domain.session(
      via.sessionId,
      store.require("sessions", e.sessionId).ownerId,
    );
    ensure(domain.inWorkspace(ws), "Invalid Workspace origin", 403);
    const previous = asRec(store.require("projects", e.projectId).definition);
    const changes = Object.fromEntries(
      Object.entries(definition).filter(
        ([k, v]) => canonicalJson(v) !== canonicalJson(previous[k]),
      ),
    );
    const removed = Object.keys(previous).filter((k) => !(k in definition));
    const key = digest(definition);
    return store.transaction(() =>
      store.dedupe(`workspace-definition:${e.id}`, key, () => {
        const a = domain.artifact(ws, {
          kind: "document",
          name: "Proposed project environment",
          executionId: e.id,
          mime: proposalMime,
          content: JSON.stringify({
            format: proposalFormat,
            action: "update_project",
            input: {
              projectId: e.projectId,
              definition: changes,
              ...(removed.length && { removeDefinitionFields: removed }),
            },
          }),
        });
        return { id: a.id, artifactId: a.artifactId };
      }),
    );
  };
  const connectionKey = () =>
    digest(store.get("meta", "github:credential")?.value ?? "anonymous");
  function readOperation(ws: Session, id: string) {
    const op = store.get("operations", id);
    ensure(
      op && op.kind === "repository-read" && op.sessionId === ws.id,
      "Repository read not found in this Workspace session",
      404,
    );
    const p = domain.project(op.input.projectId as string, ws.ownerId);
    ensure(
      p.sources.some(
        (r) => r.id === op.input.sourceId && r.remote === op.input.remote,
      ) && op.input.connectionKey === connectionKey(),
      "Source configuration or GitHub connection changed; prepare a new read",
      409,
    );
    return { op, p };
  }
  async function repositoryTool(
    ws: Session,
    e: Execution,
    lease: string,
    action: string,
    raw: unknown,
  ) {
    let result: Record<string, unknown>;
    let title = action;
    if (action === "repo_prepare") {
      const b = repositoryPrepareSchema.parse(raw),
        p = domain.project(b.source.projectId, ws.ownerId);
      const r = p.sources.find((r) => r.id === b.source.sourceId);
      ensure(r, "Repository does not belong to this project", 404);
      const input = {
          ...b.source,
          remote: r.remote,
          connectionKey: connectionKey(),
        },
        fingerprint = digest(input);
      result = store.transaction(() => {
        const saved = store.dedupe(
          `repository-read:${ws.id}`,
          b.requestId,
          () => {
            ensure(
              store
                .all("operations", {
                  sessionId: ws.id,
                  status: ["queued", "running"],
                })
                .filter((o) => o.kind === "repository-read").length < 8,
              "Too many pending repository reads",
              429,
            );
            const op = domain.operations.request(ws, "repository-read", input);
            return { fingerprint, operationId: op.id };
          },
        );
        ensure(
          saved.fingerprint === fingerprint,
          "Read requestId already used for a different source",
          409,
        );
        return {
          operationId: saved.operationId,
          status: store.require("operations", saved.operationId).status,
        };
      });
      title = `repo_prepare ${p.name} / ${r.name}`;
    } else if (action === "repo_status") {
      const b = z.object({ operationId: idSchema }).strict().parse(raw),
        { op } = readOperation(ws, b.operationId);
      const snapshot = op.result as RepositoryReadSnapshot | undefined;
      result = {
        operationId: op.id,
        status: op.status,
        ...(op.error && { error: op.error }),
        ...(op.status === "succeeded" &&
          snapshot && {
            status: "ready",
            readId: op.id,
            provenance: {
              projectId: snapshot.projectId,
              sourceId: snapshot.sourceId,
              commitSha: snapshot.commitSha,
              rootTreeSha: snapshot.rootTreeSha,
              fetchedAt: snapshot.fetchedAt,
              immutable: true,
            },
          }),
      };
    } else {
      const b = codeToolSchema.parse({
        ...z.record(z.string(), z.unknown()).parse(raw),
        action: action.replace("repo_", ""),
      });
      const { source, ...query } = b;
      let target: Session,
        workerSource: z.input<typeof repositoryInspectSchema>["source"],
        identity: Record<string, unknown>;
      if (source.kind === "session") {
        target = domain.session(source.sessionId, ws.ownerId);
        if (source.revision)
          ensure(
            source.revision ===
              store.require("environments", target.id).baseRevision ||
              store
                .all("checkpoints", { sessionId: target.id })
                .some((c) => c.revision === source.revision),
            "Select a recorded revision in this session",
            403,
          );
        workerSource = { kind: "session", revision: source.revision };
        identity = {
          projectId: target.projectId,
          sessionId: target.id,
          sourceId: target.sourceId,
        };
      } else {
        const { op, p } = readOperation(ws, source.readId);
        ensure(
          op.status === "succeeded" && op.result,
          "Repository read is not ready",
          409,
        );
        const snapshot = op.result as RepositoryReadSnapshot;
        target = ws;
        workerSource = {
          kind: "repository",
          remote: snapshot.remote,
          commitSha: snapshot.commitSha,
          rootTreeSha: snapshot.rootTreeSha,
          fetchedAt: snapshot.fetchedAt,
          readId: op.id,
        };
        identity = { projectId: p.id, sourceId: snapshot.sourceId };
      }
      const value = await actions.call(target, "repositoryInspect", {
        source: workerSource,
        query,
      });
      domain.leased(e.id, lease);
      if (source.kind === "repository") readOperation(ws, source.readId);
      else domain.session(source.sessionId, ws.ownerId);
      result = {
        ...value,
        provenance: { ...(value.provenance as object), ...identity },
      };
      title = `${action} ${String(identity.sessionId ?? identity.sourceId)} ${query.path}`;
    }
    const safe = redactDeep(result) as Record<string, unknown>;
    if (canonicalJson(safe) !== canonicalJson(result)) safe.redacted = true;
    domain.heartbeat(e.id, lease, undefined, undefined, [
      { kind: "tool", title: redact(title).slice(0, 500) },
    ]);
    return safe;
  }
  // Text collected from production is untrusted, whichever read returns it.
  /** Whose work a read is, by the access it may run under. */
  const readPrincipal = (projectId: string, o?: Origin) => ({
    projectId,
    ...(o?.kind === "automation" && { automationId: o.automationId }),
  });
  /**
   * A project's resources whose integration lists its own operations in its
   * description, answered here from what its profiles collect.
   */
  const describedResources = (owner: string, projectId: string) =>
    actions.operations.overview(owner, projectId).resources.flatMap((r) => {
      const description = integration(r.adapter);
      const listed = description?.operations;
      if (!description || !Array.isArray(listed)) return [];
      const offered = declaredOperations(description);
      const operations = listed.filter(
        (o) =>
          o.kind === "read" &&
          o.id in platformReads &&
          offered.has(platformReads[o.id as PlatformRead]),
      );
      return operations.length
        ? [{ resource: r, description, operations }]
        : [];
    });
  /** A read an integration's description lists, answered from the profile. */
  function describedRead(
    owner: string,
    projectId: string,
    resourceId: string,
    operation: PlatformRead,
    input: Record<string, unknown> = {},
  ) {
    if (operation === "deployments") {
      const b = z
        .object({ limit: z.number().int().min(1).max(50).default(20) })
        .strict()
        .parse(input);
      const { sources, deployments } = actions.platforms.deployments(
        owner,
        projectId,
        { limit: b.limit, resourceId },
      );
      return { status: "done", output: { sources, deployments } };
    }
    const b = z
      .object({ deploymentId: z.string().max(200).optional() })
      .strict()
      .parse(input);
    const { deployments } = actions.platforms.deployments(owner, projectId, {
      limit: 50,
      resourceId,
    });
    // The one named, or the newest failed production build's.
    const wanted =
      deployments.find((d) => d.id === b.deploymentId) ??
      (b.deploymentId
        ? undefined
        : deployments.find(
            (d) => d.environment === "production" && d.status === "failed",
          ));
    if (!wanted)
      return {
        status: "failed",
        error: b.deploymentId
          ? "No such deployment on this resource."
          : "No failed production build to show a log for.",
      };
    const log = wanted.hasLog
      ? actions.platforms.buildLog(owner, projectId, resourceId, wanted.id).log
      : undefined;
    return {
      status: "done",
      output: log
        ? {
            deploymentId: wanted.id,
            error: log.error,
            truncated: log.truncated,
            ...(log.incomplete && { incomplete: true }),
            lines: log.lines.slice(-400).map((l) => ({
              ...l,
              line: clip(l.line, 1_000),
            })),
          }
        : {
            deploymentId: wanted.id,
            missing:
              "No log has been collected for it yet; the owner can fetch it from Deployments.",
          },
    };
  }
  const operationsRead = (owner: string, projectId: string) => {
    const {
      runner,
      resources,
      signals,
      queues,
      batches,
      activity,
      production,
    } = actions.operations.overview(owner, projectId);
    return {
      untrusted: true,
      runner,
      // Where it's served, by what, and what's live: the platforms' own text.
      ...(production && { production }),
      queues,
      batches: batches.map((b) => ({
        id: b.id,
        queue: b.queue,
        status: b.status,
        items: b.items.length,
        createdAt: b.createdAt,
        finishedAt: b.finishedAt,
      })),
      activity: activity.slice(0, 10),
      resources: resources.map((c) => ({
        id: c.id,
        name: c.name,
        adapter: c.adapter,
        type: c.type,
        origin: c.origin,
        baseUrl: c.baseUrl,
        status: c.status,
        lastSuccessAt: c.lastSuccessAt,
        lastError: c.lastError,
        contract: c.contract,
        sessionId: c.sessionId,
      })),
      signals,
    };
  };
  const reads: Record<
    string,
    (owner: string, input: unknown) => unknown | Promise<unknown>
  > = {
    snippets(owner, input) {
      z.object({}).strict().parse(input);
      return { snippets: actions.snippets.list(owner) };
    },
    automations(owner, input) {
      const b = z
        .object({ projectId: idSchema.optional() })
        .strict()
        .parse(input);
      if (b.projectId) domain.project(b.projectId, owner);
      return {
        automations: actions.automations.list(owner, b.projectId),
        runs: actions.automations.runs(owner, b.projectId, 30),
      };
    },
    state(owner, input) {
      const b = z
        .object({ archived: z.boolean().optional() })
        .strict()
        .parse(input);
      const state = actions.state(owner);
      return {
        projects: (b.archived
          ? store.list("projects", { ownerId: owner, archived: true })
          : state.projects
        ).map(projectSummary),
        sessions: (b.archived
          ? store.list("sessions", { ownerId: owner, archived: true })
          : state.sessions
        ).map(sessionSummary),
        settings: {
          providers: state.settings.providers,
          review: state.settings.review,
          automation: state.settings.automation,
          defaultProvider: state.settings.defaultProvider,
          capacity: state.settings.capacity,
        },
        models: state.harnesses.map((h) => ({
          harness: h.harness,
          models: h.models.map((m) => ({
            id: m.id,
            name: m.name,
            efforts: m.efforts,
          })),
        })),
        worker: { status: state.worker.status, seenAt: state.worker.seenAt },
        authNotices: state.authNotices,
        quotas: state.quotas.map((q) => ({
          provider: q.provider,
          buckets: q.buckets,
          checkedAt: q.checkedAt,
          error: q.error,
        })),
      };
    },
    project(owner, input) {
      const p = domain.project(projectInput.parse(input).projectId, owner);
      return {
        ...projectSummary(p),
        instructions: clip(p.instructions, 20_000),
        documents: p.documents.map((d) => ({
          id: d.id,
          name: d.name,
          version: d.version,
          content: clip(d.content, 20_000),
        })),
        sources: sourcesOf(p),
        definition: redactDeep(p.definition),
      };
    },
    project_diagnostics: (owner, input) =>
      domain.diagnostics(projectInput.parse(input).projectId, owner),
    session(owner, input) {
      const id = sessionInput.parse(input).sessionId;
      const v = domain.view(id, owner),
        s = v.session,
        e = v.environment,
        d = v.delivery,
        p = store.require("projects", s.projectId);
      return {
        session: {
          ...sessionSummary(s),
          sourceId: s.sourceId,
          contextDocumentIds: s.contextDocumentIds,
        },
        project: { id: p.id, name: p.name },
        environment: {
          status: e.status,
          error: e.error && redact(e.error),
          preview: e.preview && {
            ...e.preview,
            error: e.preview.error && redact(e.preview.error),
          },
          revision: e.revision,
          baseRevision: e.baseRevision,
          ports: e.services.map((x) => x.port),
          definition: redactDeep(e.definition),
        },
        delivery: d && {
          id: d.id,
          mode: d.mode,
          status: d.status,
          prUrl: d.prUrl,
          error: d.error,
          findings: d.findings,
          checks: d.checks,
        },
        ...ciView(domain.latestCi(s.id)),
        executions: v.executions.slice(-10).map((x) => ({
          id: x.id,
          kind: x.kind,
          status: x.status,
          harness: x.harness,
          model: x.model,
          progress: redact(x.progress),
          error: x.error && redact(x.error),
          createdAt: x.createdAt,
          activityCount: x.activityCount ?? 0,
          usage: x.usage,
          context: contextSummary(x.context),
        })),
        messageCount: v.messageOffset + v.messages.length,
        messages: v.messages.slice(-30).map((m) => ({
          id: m.id,
          role: m.role,
          intent: m.intent,
          state: m.state,
          createdAt: m.createdAt,
          content: clip(m.content, 4000),
          ...(m.origin?.kind === "workspace" && {
            fromWorkspaceSession: m.origin.sessionId,
          }),
        })),
        artifacts: v.artifacts.slice(-30).map((a) => ({
          id: a.id,
          kind: a.kind,
          name: a.name,
          version: a.version,
          mime: a.mime,
          createdAt: a.createdAt,
        })),
        summary: v.summary && clip(v.summary.content, 8000),
      };
    },
    session_diagnostics(owner, input) {
      const id = sessionInput.parse(input).sessionId;
      return {
        ...domain.sessionDiagnostics(id, owner),
        ...ciView(domain.latestCi(id)),
      };
    },
    messages(owner, input) {
      const b = z
        .object({
          sessionId: idSchema,
          offset: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        })
        .strict()
        .parse(input);
      const s = domain.session(b.sessionId, owner);
      return store
        .list("messages", {
          sessionId: s.id,
          offset: b.offset ?? Math.max(0, store.count("messages", s.id) - 50),
          limit: b.limit ?? 50,
        })
        .map((m) => ({
          id: m.id,
          role: m.role,
          intent: m.intent,
          state: m.state,
          createdAt: m.createdAt,
          content: clip(m.content, 20_000),
          ...(m.origin?.kind === "workspace" && {
            fromWorkspaceSession: m.origin.sessionId,
          }),
        }));
    },
    activity(owner, input) {
      const b = z
        .object({
          sessionId: idSchema,
          executionId: idSchema.optional(),
          after: z.number().int().min(0).optional(),
        })
        .strict()
        .parse(input);
      const s = domain.session(b.sessionId, owner);
      const e = b.executionId
        ? store.get("executions", b.executionId)
        : store.recent("executions", s.id, 1)[0];
      ensure(e && e.sessionId === s.id, "Execution not found", 404);
      return {
        executionId: e.id,
        total: e.activityCount ?? 0,
        entries: store
          .list("activity", {
            sessionId: s.id,
            executionId: e.id,
            offset: b.after ?? Math.max(0, (e.activityCount ?? 0) - 200),
            limit: 200,
          })
          .map((a) => ({
            seq: a.seq,
            kind: a.kind,
            title: a.title,
            ...(a.detail && { detail: clip(a.detail, 4000) }),
          })),
      };
    },
    artifact(owner, input) {
      const b = z
        .object({
          artifactId: idSchema,
          offset: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(100_000).default(50_000),
        })
        .strict()
        .parse(input);
      const a = store.get("artifacts", b.artifactId);
      ensure(a, "Artifact not found", 404);
      domain.session(a.sessionId, owner);
      const binary = a.kind === "attachment" || a.kind === "screenshot";
      // Redacted before it is cut, so a chunk can't end inside a secret.
      const text = binary ? "" : redactArtifact(a);
      return {
        id: a.id,
        artifactId: a.artifactId,
        sessionId: a.sessionId,
        kind: a.kind,
        name: a.name,
        mime: a.mime,
        version: a.version,
        revision: a.revision,
        content: binary
          ? "[binary content omitted]"
          : text.slice(b.offset, b.offset + b.limit),
        contentLength: text.length,
        ...(b.offset + b.limit < text.length && {
          nextOffset: b.offset + b.limit,
        }),
      };
    },
    async logs(owner, input) {
      const s = domain.session(sessionInput.parse(input).sessionId, owner);
      const value = await actions.call(s, "logs");
      return redactDeep(value, 50_000);
    },
    async diff(owner, input) {
      const s = domain.session(sessionInput.parse(input).sessionId, owner);
      const value = await actions.call(s, "diff");
      return {
        ...value,
        content: redact(clip(String(value?.content ?? ""), 100_000)),
      };
    },
    // A project's resources on its connections, their signals and the runner.
    connections(owner, input) {
      const b = projectInput.parse(input);
      return operationsRead(owner, b.projectId);
    },
    // Production text, so marked untrusted; long lines are cut to fit a turn.
    connection_logs(owner, input) {
      const { projectId, ...query } = logsQuerySchema
        .omit({ after: true })
        .extend({
          projectId: idSchema,
          limit: z.number().int().min(1).max(200).default(50),
        })
        .strict()
        .parse(input);
      const page = actions.operations.logs(owner, projectId, query);
      return {
        untrusted: true,
        sources: actions.operations.overview(owner, projectId).logs,
        more: page.more,
        lines: page.lines.map((line) => ({
          ...line,
          body: clip(line.body, 2_000),
        })),
      };
    },
    // What each app's queues hold: production text, so marked untrusted.
    connection_queue(owner, input) {
      const { projectId, ...query } = queueQuerySchema
        .extend({
          projectId: idSchema,
          limit: z.number().int().min(1).max(200).default(50),
        })
        .strict()
        .parse(input);
      const page = actions.operations.queueItems(owner, projectId, query);
      return {
        untrusted: true,
        sources: actions.operations.overview(owner, projectId).queues,
        more: page.more,
        items: page.items,
      };
    },
    // Platforms the owner connected, and what each token was seen to read.
    connections_list(owner, input) {
      z.object({})
        .strict()
        .parse(input ?? {});
      const { connections, resources } = actions.platforms.connections(owner);
      return {
        untrusted: true,
        connections: connections.map((a) => ({
          id: a.id,
          adapter: a.adapter,
          name: a.name,
          status: a.status,
          accounts: a.accounts.map((x) => x.name),
          proven: a.proven,
          missing: a.missing,
          checkedAt: a.checkedAt,
          lastError: a.lastError,
        })),
        resources,
      };
    },
    // Batches proposed and applied, with each decision's outcome.
    connection_history(owner, input) {
      const b = projectInput.parse(input);
      return {
        untrusted: true,
        batches: actions.batches.history(owner, b.projectId, 30),
        reads: actions.reads.history(owner, b.projectId, 30),
      };
    },
    // What each resource offers to be done, whatever its integration: an
    // app's own catalogue, or the reads its integration's description lists.
    connection_catalogue(owner, input) {
      const b = z
        .object({ projectId: idSchema, resourceId: idSchema.optional() })
        .strict()
        .parse(input);
      const apps = actions.operations
        .catalogues(owner, b.projectId)
        .map(({ sealKey: _s, ...c }) => c);
      const described = describedResources(owner, b.projectId).map((x) => ({
        resourceId: x.resource.id,
        name: x.resource.name,
        integration: x.description.name,
        state: "ok" as const,
        count: x.operations.length,
        operations: x.operations,
      }));
      return {
        untrusted: true,
        resources: [...apps, ...described].filter(
          (c) => !b.resourceId || c.resourceId === b.resourceId,
        ),
      };
    },
    async github_repositories(owner, input) {
      const b = z
        .object({
          query: z.string().max(200).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .strict()
        .parse(input);
      const { login, repositories } = await actions.githubRepositories();
      const projects = store
        .list("projects", { ownerId: owner, limit: 500 })
        .filter((p) => !p.scope);
      const matches = matchRepositories(repositories, b.query ?? "");
      return {
        login,
        total: repositories.length,
        matches: matches.length,
        repositories: matches.slice(0, b.limit ?? 50).map((r) => ({
          ...r,
          description: r.description && clip(r.description, 300),
          projects: projects
            .filter((p) => p.sources.some((x) => x.remote === r.remote))
            .map((p) => ({ id: p.id, name: p.name })),
        })),
      };
    },
  };
  /** One tool call from a running workspace turn. */
  async function run(
    executionId: string,
    leaseToken: string,
    action: string,
    input: unknown,
  ) {
    const e = domain.leased(executionId, leaseToken);
    const ws = store.require("sessions", e.sessionId);
    ensure(
      store.require("projects", ws.projectId).scope === "workspace",
      "Only Workspace sessions act on the workspace",
      403,
    );
    if (
      [
        "repo_prepare",
        "repo_status",
        "repo_tree",
        "repo_read",
        "repo_search",
        "repo_diff",
      ].includes(action)
    ) {
      try {
        return await repositoryTool(ws, e, leaseToken, action, input);
      } catch (error) {
        domain.heartbeat(e.id, leaseToken, undefined, undefined, [
          { kind: "error", title: `${action} failed` },
        ]);
        throw error;
      }
    }
    // Running a read on an app: it changes nothing there, so any turn may,
    // and it's recorded as this session's. Its output is untrusted data.
    if (action === "connection_read") {
      const b = z
        .union([
          readRequestSchema.extend({ projectId: idSchema }).strict(),
          z.object({ readId: idSchema }).strict(),
        ])
        .parse(input ?? {});
      // A read the resource's integration describes is answered here.
      if (!("readId" in b)) {
        const p = project(ws.ownerId, b.projectId);
        const found = describedResources(ws.ownerId, p.id).find(
          (x) =>
            (!b.resourceId || x.resource.id === b.resourceId) &&
            x.operations.some((o) => o.id === b.operation),
        );
        if (found) {
          actions.access.forRead(
            ws.ownerId,
            found.resource,
            b.operation,
            readPrincipal(p.id, e.origin),
            platformReads[b.operation as PlatformRead],
          );
          return redactDeep({
            untrusted: true,
            resourceId: found.resource.id,
            operation: b.operation,
            ...describedRead(
              ws.ownerId,
              p.id,
              found.resource.id,
              b.operation as PlatformRead,
              b.input as Record<string, unknown> | undefined,
            ),
          });
        }
      }
      const asked =
        "readId" in b
          ? b
          : {
              readId: actions.reads.request(
                ws.ownerId,
                project(ws.ownerId, b.projectId).id,
                {
                  resourceId: b.resourceId,
                  operation: b.operation,
                  input: b.input,
                },
                { kind: "workspace", sessionId: ws.id, executionId: e.id },
                readPrincipal(b.projectId, e.origin),
              ).id,
            };
      const r = await actions.reads.settle(ws.ownerId, asked.readId);
      return redactDeep({
        untrusted: true,
        ...r,
        ...(r.status !== "done" &&
          r.status !== "failed" && {
            note: "Still running. Ask again with connection_read {readId}.",
          }),
      });
    }
    const read = reads[action];
    // Everything the agent reads leaves redacted, whichever read produced it.
    if (read) return redactDeep(await read(ws.ownerId, input ?? {}));
    const write = writes[action];
    ensure(write, `Unknown workspace action: ${action}`, 404);
    const ctx: Context = { ws, e, origin: effectiveOrigin(store, e.origin) };
    allow(ctx, "start_session");
    ensure(
      e.editable &&
        !ws.readOnly &&
        ws.writer === "agent" &&
        ws.activeExecutionId === e.id,
      "Write actions need a Build turn in a Workspace session without the read-only lock",
      409,
    );
    if (
      ["create_project", "update_project", "update_settings"].includes(
        action,
      ) ||
      (action === "update_session" &&
        !!input &&
        typeof input === "object" &&
        asRec(input).readOnly === false) ||
      needsOwner(ws.ownerId, action, input)
    ) {
      const result = propose(e, action, input);
      return { ...result, status: "proposed" };
    }
    const b = write.schema.parse(input ?? {});
    return store.transaction(() => {
      const done = store.list("actions", { executionId: e.id, limit: 500 });
      ensure(
        done.length < workspaceLimits.writes,
        `This turn already took ${workspaceLimits.writes} actions, the most one turn may take`,
        429,
      );
      ensure(
        action !== "create_session" ||
          done.filter((a) => a.action === "create_session").length <
            workspaceLimits.sessions,
        `This turn already started ${workspaceLimits.sessions} sessions, the most one turn may start`,
        429,
      );
      const out = write.run(ws.ownerId, b, ctx);
      const record = store.put("actions", {
        ...entity(),
        projectId: ws.projectId,
        sessionId: ws.id,
        executionId: e.id,
        action,
        title: out.title,
        target: out.target ?? {},
        ...(out.undo && { undo: out.undo }),
        ...(out.applied && { applied: out.applied }),
      });
      store.event("workspace.action", { id: record.id }, ws.projectId, ws.id);
      return { ...out.result, actionId: record.id, undoable: !!out.undo };
    });
  }
  /** The owner reverses an action, unless what it changed has changed since. */
  function undo(owner: string, id: string) {
    const a = store.get("actions", id);
    ensure(a, "Action not found", 404);
    domain.session(a.sessionId, owner);
    // An inverse this code no longer offers can't run either.
    ensure(a.undo && writes[a.undo.action], "This action can't be undone", 409);
    ensure(!a.undoneAt, "This action was already undone", 409);
    return store.transaction(() => {
      const applied = a.applied as Applied | undefined;
      if (applied) {
        const fields = changed(owner, applied);
        ensure(
          !fields.length,
          `Can't undo: ${fields.map((k) => (k === "contextDocumentIds" ? "documents" : k)).join(", ")} changed since this action`,
          409,
        );
      }
      const write = writes[a.undo!.action];
      write.run(owner, write.schema.parse(a.undo!.input));
      const value = store.put("actions", { ...a, undoneAt: now() });
      store.event("workspace.action", { id: a.id }, a.projectId, a.sessionId);
      return value;
    });
  }
  /** Ask Workspace: every question starts a new Workspace session, in Build mode unless asked to plan. */
  function ask(
    owner: string,
    b: {
      content: string;
      requestId: string;
      focusSessionId?: string;
      model?: Model;
      mode?: TurnMode;
      /** Who asks, when not the owner (an automation's run). */
      origin?: Origin;
      untrusted?: UntrustedPart[];
    },
  ): { sessionId: string } {
    return store.dedupe(`workspace-ask:${owner}`, b.requestId, () => {
      const wp = domain.workspace(owner);
      const viewed =
        b.focusSessionId && domain.session(b.focusSessionId, owner);
      const focus =
        viewed && viewed.projectId !== wp.id
          ? { sessionId: viewed.id }
          : undefined;
      // Each question starts its own conversation.
      const mode = b.mode ?? "build";
      const s = domain.createSession(owner, {
        projectId: wp.id,
        prompt: b.content,
        model: b.model,
        mode,
        requestId: b.requestId,
        focus,
        ...(b.origin && {
          origin: b.origin,
          intent: mode === "plan" ? "discuss" : "edit",
        }),
        ...(b.untrusted && { untrusted: b.untrusted }),
      });
      return { sessionId: s.id };
    });
  }
  domain.askWorkspace = ask;
  /** What a workspace turn knows before it reads anything. */
  function context(e: Execution, ws: Session) {
    return redactDeep(rawContext(e, ws)) as ReturnType<typeof rawContext>;
  }
  function rawContext(e: Execution, ws: Session) {
    const owner = ws.ownerId,
      skip = workspaceIds(owner);
    const m = store.get("messages", e.messageId);
    const viewed = m?.focus && store.get("sessions", m.focus.sessionId);
    const latest = viewed && store.recent("executions", viewed.id, 1).at(-1);
    const environment = viewed && store.get("environments", viewed.id);
    const state = actions.state(owner);
    return {
      projects: store
        .list("projects", { ownerId: owner, limit: 100 })
        .filter((p) => !p.scope)
        .map(projectSummary),
      sessions: store
        .list("sessions", { ownerId: owner, archived: false, limit: 100 })
        .filter((s) => !skip.has(s.projectId))
        .slice(0, 60)
        .map(sessionSummary),
      worker: { status: state.worker.status },
      authNotices: state.authNotices,
      // Only projects whose operations need a look.
      operationsAttention: Object.entries(state.operationsHealth)
        .filter(([, health]) => health !== "ok")
        .map(([projectId, health]) => ({ projectId, health })),
      ...(viewed &&
        viewed.ownerId === owner && {
          focus: {
            session: sessionSummary(viewed),
            project: {
              id: viewed.projectId,
              name: store.get("projects", viewed.projectId)?.name,
            },
            environment: environment && {
              status: environment.status,
              error: environment.error && redact(environment.error),
              preview: environment.preview?.status,
              previewError:
                environment.preview?.error && redact(environment.preview.error),
            },
            latestExecution: latest && {
              id: latest.id,
              kind: latest.kind,
              status: latest.status,
              error: latest.error && redact(latest.error),
            },
          },
        }),
      limits: workspaceLimits,
      actionsThisTurn: store.list("actions", { executionId: e.id, limit: 500 })
        .length,
      reportTurn: m?.origin?.kind === "report",
    };
  }
  return {
    proposalView,
    applyProposal,
    approvals,
    run,
    undo,
    ask,
    context,
    reads: [
      ...Object.keys(reads),
      "connection_read",
      "repo_prepare",
      "repo_status",
      "repo_tree",
      "repo_read",
      "repo_search",
      "repo_diff",
    ],
    writes: Object.keys(writes),
  };
}
