import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { harnessIds, perHarness } from "../../shared/harnesses.ts";
import { now, type Store } from "../store.ts";
import { ensure, redact, type Domain } from "../domain.ts";
import { secretKey } from "../../contract/redact.ts";
import type { Actions } from "../actions.ts";
import { definitionSchema } from "../validation.ts";
import { canonicalJson } from "../../contract/approvals.ts";
import { newRepositorySchema } from "../protocol.ts";
import { may, type Action } from "../authority.ts";
import {
  idSchema,
  modelSchema,
  workspaceVia,
  type Automation,
  type Execution,
  type Model,
  type Origin,
  type Project,
  type ProjectSource,
  type Session,
  type Snippet,
  type WorkspaceAction,
} from "../../shared/types.ts";

export const automationActions = new Set([
  "create_automation",
  "update_automation",
  "enable_automation",
  "run_automation",
  "delete_automation",
]);

/** Snippet writes: the owner applies those that change text in use. */
export const snippetActions = new Set(["create_snippet", "update_snippet"]);

/** The fields of a snippet an undo compares. */
export const snippetFields = (s: Snippet) => ({ name: s.name, text: s.text });

/** The fields of an automation an undo compares. */
export const automationFields = (a: Automation) => ({
  name: a.name,
  enabled: a.enabled,
  trigger: a.trigger,
  schedule: a.schedule ? { cron: a.schedule.cron, tz: a.schedule.tz } : null,
  action: a.action,
  grant: a.grant,
  limits: a.limits,
});

export const clip = (value: string, max: number) =>
  value.length > max
    ? `${value.slice(0, max)}… [${value.length - max} more characters]`
    : value;

/**
 * Redacts, and optionally clips, every string in a JSON value. A string under
 * a key that names a credential is withheld entirely.
 */
export function redactDeep(value: unknown, max = Infinity, key = ""): unknown {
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

export const digest = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

export const asRec = (value: unknown) => value as Record<string, unknown>;

export const projectSummary = (p: Project) => ({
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

export const sessionSummary = (s: Session) => ({
  id: s.id,
  projectId: s.projectId,
  title: s.title,
  status: s.status,
  writer: s.writer,
  readOnly: s.readOnly,
  ...(s.orchestrate && { orchestrate: true }),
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

export const sessionInput = z.object({ sessionId: idSchema }).strict();
export const projectInput = z.object({ projectId: idSchema }).strict();

/** A Git source: a GitHub repository by URL or owner/name. */
export const sourceInput = z
  .object({
    id: idSchema.optional(),
    remote: z.string().trim().min(1).max(300),
    name: z.string().max(100).optional(),
  })
  .strict();

export const documentInput = z
  .object({
    id: idSchema.optional(),
    name: z.string().max(100),
    content: z.string().max(100_000),
  })
  .strict();

export const projectUpdate = z
  .object({
    projectId: idSchema,
    name: z.string().trim().min(1).max(100).optional(),
    instructions: z.string().max(100_000).optional(),
    documents: z.array(documentInput).max(100).optional(),
    sources: z.array(sourceInput).max(30).optional(),
    definition: definitionSchema.optional(),
  })
  .strict();

export const projectCreate = z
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

export const settingsUpdate = z
  .object({
    defaultProvider: z.enum(harnessIds).optional(),
    balanceProviders: z.boolean().optional(),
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

/**
 * The acting Workspace turn, and who it acts for as that stands now: an
 * automation's run is held to the automation's current grant.
 */
export type Context = { ws: Session; e: Execution; origin: Origin | undefined };

/** New delegated work inherits the running automation's resolved selection. */
export function delegatedModel(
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
export function allow(ctx: Context, action: Action) {
  const allowed = may(ctx.e, ctx.origin, action);
  ensure(allowed === true, allowed as string, 409);
}

export type Applied = {
  kind: "project" | "session" | "settings" | "automation" | "snippet";
  id: string;
  fields: Record<string, unknown>;
};

export type Outcome = {
  result: Record<string, unknown>;
  title: string;
  target?: WorkspaceAction["target"];
  undo?: WorkspaceAction["undo"];
  applied?: Applied;
};

export const docs = (p: Project) =>
  p.documents.map((d) => ({ id: d.id, name: d.name, content: d.content }));

export const sourcesOf = (p: Project) =>
  p.sources.map((r) => ({ id: r.id, name: r.name, remote: r.remote }));

/** A source as the tools take it, matched to the project's by id or remote. */
export function sourceFields(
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

export const gitSource = (
  p: Project | undefined,
  r: z.infer<typeof sourceInput>,
): ProjectSource => ({ ...sourceFields(p, r), profile: "git_source" });

export function document(p: Project, d: z.infer<typeof documentInput>) {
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

export function createWorkspaceHelpers(
  store: Store,
  domain: Domain,
  actions: Actions,
) {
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
      (k) =>
        JSON.stringify(value[k] ?? null) !==
        JSON.stringify(applied.fields[k] ?? null),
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

  return {
    store,
    domain,
    actions,
    project,
    isWorkspace,
    automationProject,
    grantsNaming,
    session,
    current,
    changed,
    origin,
  };
}

export type WorkspaceHelpers = ReturnType<typeof createWorkspaceHelpers>;
