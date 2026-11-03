// The Workspace agent's tools. Reads cover every project the owner has;
// writes go through the same owner actions as the UI, are recorded with their
// inverse so the owner can undo them, and never reach the Workspace itself.
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { Store, entity, now } from "./store.ts";
import { Domain, ensure, redact } from "./domain.ts";
import {
  type Actions,
  sessionPatch,
  settingsPatch,
  skillCreate,
  skillPatch,
} from "./actions.ts";
import { skillSummary } from "../shared/skills.ts";
import { definitionSchema, idSchema, modelSchema } from "./validation.ts";
import { workspaceLimits } from "../shared/workspace.ts";
import { matchRepositories } from "../shared/repositories.ts";
import { contextSummary } from "../shared/usage.ts";
import type {
  Execution,
  Model,
  Origin,
  Project,
  Session,
  TurnMode,
  WorkspaceAction,
} from "../shared/types.ts";
import { baseBranch } from "../shared/types.ts";
const clip = (value: string, max: number) =>
  value.length > max
    ? `${value.slice(0, max)}… [${value.length - max} more characters]`
    : value;
// Keys whose string values are credentials whatever they look like, such as
// DB_PASSWORD in a definition's variables or a service's environment.
const secretKey =
  /pass(?:word|wd|phrase)?$|secret|token|api_?key|access_?key|private_?key|credential|cookie/i;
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
const projectSummary = (p: Project) => ({
  id: p.id,
  name: p.name,
  ...(p.scope && { scope: p.scope }),
  archived: !!p.archivedAt,
  repositories: p.repositories.map((r) => ({ id: r.id, name: r.name })),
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
  lastInteractionAt: s.lastInteractionAt,
  archived: !!s.archivedAt,
  ...(s.origin && { startedByWorkspaceSession: s.origin.sessionId }),
});
const sessionInput = z.object({ sessionId: idSchema }).strict();
const projectInput = z.object({ projectId: idSchema }).strict();
const repositoryInput = z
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
type Context = { ws: Session; e: Execution; reportTurn: boolean };
const fieldLabel = (k: string) =>
  k === "contextDocumentIds"
    ? "documents"
    : k === "activeSkillIds"
      ? "skills"
      : k === "version"
        ? "the skill"
        : k;
type Applied = {
  kind: "project" | "session" | "settings" | "skill";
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
  function session(owner: string, id: string) {
    const s = domain.session(id, owner);
    project(owner, s.projectId);
    return s;
  }
  const docs = (p: Project) =>
    p.documents.map((d) => ({ id: d.id, name: d.name, content: d.content }));
  const repos = (p: Project) =>
    p.repositories.map((r) => ({ id: r.id, name: r.name, remote: r.remote }));
  // The values undo compares, read the same way the action recorded them.
  function current(owner: string, applied: Applied) {
    if (applied.kind === "settings")
      return store.require("settings", "settings");
    if (applied.kind === "session") {
      const s = domain.session(applied.id, owner);
      return { ...s, archived: !!s.archivedAt };
    }
    if (applied.kind === "skill") {
      const k = domain.skill(applied.id, owner);
      return { ...k, files: k.files ?? [] };
    }
    const p = domain.project(applied.id, owner);
    return {
      ...p,
      documents: docs(p),
      repositories: repos(p),
      archived: !!p.archivedAt,
    };
  }
  function changed(owner: string, applied: Applied) {
    const value = current(owner, applied) as Record<string, unknown>;
    return Object.keys(applied.fields).filter(
      (k) => JSON.stringify(value[k]) !== JSON.stringify(applied.fields[k]),
    );
  }
  function origin(ctx: Context | undefined, followUp?: boolean): Origin {
    ensure(ctx, "Only a workspace turn can start work", 409);
    ensure(
      !(followUp && ctx.reportTurn),
      "A report-back turn can't request further reports",
      409,
    );
    return {
      sessionId: ctx.ws.id,
      executionId: ctx.e.id,
      ...(followUp && { followUp: true, requestedAt: now() }),
    };
  }
  function repository(
    p: Project | undefined,
    r: z.infer<typeof repositoryInput>,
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
      p?.repositories.find((x) => x.id === r.id) ??
      p?.repositories.find((x) => x.remote === url);
    return { id: known?.id ?? r.id ?? randomUUID(), name, remote: url };
  }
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
  const projectUpdate = z
    .object({
      projectId: idSchema,
      name: z.string().trim().min(1).max(100).optional(),
      instructions: z.string().max(100_000).optional(),
      documents: z.array(documentInput).max(100).optional(),
      repositories: z.array(repositoryInput).max(30).optional(),
      definition: definitionSchema.optional(),
    })
    .strict();
  const settingsUpdate = z
    .object({
      defaultProvider: z.enum(["codex", "claude"]).optional(),
      providers: z
        .object({
          codex: modelSchema.optional(),
          claude: modelSchema.optional(),
        })
        .strict()
        .optional(),
      review: modelSchema.optional(),
      capacity: z.number().int().min(1).max(16).optional(),
      fixFailedUpdates: z.boolean().optional(),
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
    action: "open_draft_pr" | "merge_main" | "review_fix" | "retry_review",
    ctx?: Context,
  ): Outcome {
    ensure(ctx, "Only a workspace turn can start delivery", 409);
    ensure(
      !ctx.reportTurn,
      "A report-back turn can't deliver; tell the owner and let them ask for it",
      409,
    );
    const s = session(owner, id);
    const from = origin(ctx);
    const requestId = randomUUID();
    if (action === "open_draft_pr")
      domain.requestDelivery(s.id, owner, undefined, "draft_pr", from);
    else if (action === "merge_main")
      domain.requestMerge(s.id, owner, requestId, from);
    else if (action === "review_fix")
      domain.requestReviewFix(s.id, owner, requestId);
    else domain.retryDeliveryReview(s.id, owner, requestId);
    const [delivery] = store.list("deliveries", {
      sessionId: s.id,
      newest: true,
      limit: 1,
    });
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
  // Undoing a deletion recreates the skill from what it was, without its
  // history and turned off in every session.
  function deleteSkill(owner: string, id: string) {
    const k = actions.deleteSkill(owner, id);
    return {
      result: { skillId: k.id, deleted: true },
      title: `Deleted skill /${k.name}`,
      target: {},
      undo: {
        action: "create_skill",
        input: {
          name: k.name,
          content: k.content,
          ...(k.files?.length && { files: k.files }),
        },
      },
    } satisfies Outcome;
  }
  const skillInput = z.object({ skillId: idSchema }).strict();
  const writes: Record<
    string,
    {
      schema: z.ZodType<any>;
      run: (owner: string, input: any, ctx?: Context) => Outcome;
    }
  > = {
    create_project: {
      schema: z
        .object({
          name: z.string().trim().min(1).max(100),
          instructions: z.string().max(100_000).optional(),
          documents: z.array(documentInput).max(100).optional(),
          repositories: z.array(repositoryInput).max(30).optional(),
          definition: definitionSchema.optional(),
        })
        .strict(),
      run(owner, b) {
        const p = domain.createProject(owner, b.name);
        const { name: _, ...rest } = b;
        if (Object.keys(rest).length)
          actions.updateProject(owner, p.id, {
            ...rest,
            ...(b.documents && {
              documents: b.documents.map((d: any) => document(p, d)),
            }),
            ...(b.repositories && {
              repositories: b.repositories.map((r: any) => repository(p, r)),
            }),
          });
        return {
          result: { projectId: p.id },
          title: `Created project ${p.name}`,
          target: { projectId: p.id },
          undo: { action: "archive_project", input: { projectId: p.id } },
          applied: { kind: "project", id: p.id, fields: { archived: false } },
        };
      },
    },
    update_project: {
      schema: projectUpdate,
      run(owner, b) {
        const p = project(owner, b.projectId);
        const { projectId: _, ...fields } = b;
        ensure(Object.keys(fields).length, "Nothing to update");
        const patch = {
          ...fields,
          documents: fields.documents?.map((d: any) => document(p, d)),
          repositories: fields.repositories?.map((r: any) => repository(p, r)),
        };
        for (const k of Object.keys(patch))
          if ((patch as any)[k] === undefined) delete (patch as any)[k];
        const before = current(owner, { kind: "project", id: p.id, fields });
        const previous = Object.fromEntries(
          Object.keys(patch).map((k) => [k, (before as any)[k]]),
        );
        const value = actions.updateProject(owner, p.id, patch);
        const after = current(owner, { kind: "project", id: value.id, fields });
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
              Object.keys(patch).map((k) => [k, (after as any)[k]]),
            ),
          },
        };
      },
    },
    archive_project: {
      schema: projectInput,
      run: (owner, b) => archiveProject(owner, b.projectId, true),
    },
    restore_project: {
      schema: projectInput,
      run: (owner, b) => archiveProject(owner, b.projectId, false),
    },
    create_session: {
      schema: z
        .object({
          projectId: idSchema,
          repositoryId: idSchema.optional(),
          prompt: z.string().trim().min(1).max(100_000),
          mode: z.enum(["plan", "build"]).optional(),
          model: modelSchema.optional(),
          followUp: z.boolean().optional(),
        })
        .strict(),
      run(owner, b, ctx) {
        const p = project(owner, b.projectId);
        // Sessions started for the owner discuss first unless asked to build.
        const mode = b.mode ?? "plan";
        const s = domain.createSession(owner, {
          projectId: p.id,
          repositoryId: b.repositoryId,
          prompt: b.prompt,
          model: b.model,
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
    },
    send_message: {
      schema: z
        .object({
          sessionId: idSchema,
          content: z.string().trim().min(1).max(100_000),
          intent: z.enum(["discuss", "edit", "review"]),
          followUp: z.boolean().optional(),
        })
        .strict(),
      run(owner, b, ctx) {
        const s = session(owner, b.sessionId);
        // A Build reply continues a merge waiting for the owner, and any
        // message wakes a paused session's queued delivery; only the owner's
        // own request may do that, never a report of other output.
        ensure(
          !(
            ctx?.reportTurn &&
            ((b.intent === "edit" && domain.pendingMerge(s.id)) ||
              domain.deliveryHeld(s.id))
          ),
          "A report-back turn can't continue a delivery; tell the owner and let them ask for it",
          409,
        );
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
    },
    update_session: {
      schema: sessionPatch.extend({ sessionId: idSchema }).strict(),
      run(owner, b) {
        const s = session(owner, b.sessionId);
        const { sessionId: _, ...patch } = b;
        ensure(Object.keys(patch).length, "Nothing to update");
        const previous = Object.fromEntries(
          Object.keys(patch).map((k) => [k, (s as any)[k]]),
        );
        const value = actions.updateSession(owner, s.id, patch);
        return {
          result: { sessionId: s.id, updated: Object.keys(patch) },
          title: `Changed ${Object.keys(patch)
            .map(fieldLabel)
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
              Object.keys(patch).map((k) => [k, (value as any)[k]]),
            ),
          },
        };
      },
    },
    create_skill: {
      schema: skillCreate,
      run(owner, b) {
        const k = actions.createSkill(owner, b);
        return {
          result: { skillId: k.id, name: k.name },
          title: `Created skill /${k.name}`,
          target: {},
          undo: { action: "delete_skill", input: { skillId: k.id } },
          // Any later edit makes a new version: undo then refuses rather
          // than delete the owner's changes with the skill.
          applied: { kind: "skill", id: k.id, fields: { version: k.version } },
        };
      },
    },
    update_skill: {
      schema: skillPatch.extend({ skillId: idSchema }).strict(),
      run(owner, b) {
        const before = domain.skill(b.skillId, owner);
        const { skillId: _, ...patch } = b;
        const keys = Object.keys(patch).filter(
          (k) => (patch as any)[k] !== undefined,
        );
        ensure(keys.length, "Nothing to update");
        const previous = Object.fromEntries(
          keys.map((k) => [
            k,
            k === "files" ? (before.files ?? []) : (before as any)[k],
          ]),
        );
        const value = actions.updateSkill(owner, before.id, patch);
        return {
          result: { skillId: value.id, version: value.version },
          title: `Updated ${keys.join(", ")} of skill /${value.name}`,
          target: {},
          undo: {
            action: "update_skill",
            input: { skillId: value.id, ...previous },
          },
          applied: {
            kind: "skill",
            id: value.id,
            fields: Object.fromEntries(
              keys.map((k) => [
                k,
                k === "files" ? (value.files ?? []) : (value as any)[k],
              ]),
            ),
          },
        };
      },
    },
    delete_skill: {
      schema: skillInput,
      run: (owner, b) => deleteSkill(owner, b.skillId),
    },
    interrupt: {
      schema: sessionInput,
      run(owner, b) {
        const s = session(owner, b.sessionId);
        domain.interrupt(s.id, owner);
        return {
          result: { sessionId: s.id, status: "paused" },
          title: `Paused session “${s.title}”`,
          target: { projectId: s.projectId, sessionId: s.id },
          undo: { action: "resume", input: { sessionId: s.id } },
          applied: { kind: "session", id: s.id, fields: { status: "paused" } },
        };
      },
    },
    resume: {
      schema: sessionInput,
      run(owner, b, ctx) {
        const s = session(owner, b.sessionId);
        ensure(
          !(ctx?.reportTurn && domain.resumesDelivery(s.id)),
          "A report-back turn can't resume a delivery; tell the owner and let them ask for it",
          409,
        );
        const value = domain.resume(s.id, owner);
        return {
          result: { sessionId: s.id, status: value.status },
          title: `Resumed session “${s.title}”`,
          target: { projectId: s.projectId, sessionId: s.id },
          undo: { action: "interrupt", input: { sessionId: s.id } },
        };
      },
    },
    archive_session: {
      schema: sessionInput,
      run: (owner, b) => archiveSession(owner, b.sessionId, true),
    },
    restore_session: {
      schema: sessionInput,
      run: (owner, b) => archiveSession(owner, b.sessionId, false),
    },
    prepare_environment: {
      schema: sessionInput,
      run: (owner, b) => environment(owner, b.sessionId, "prepare"),
    },
    sleep_environment: {
      schema: sessionInput,
      run: (owner, b) => environment(owner, b.sessionId, "sleep"),
    },
    refresh_preview: {
      schema: sessionInput,
      run: (owner, b) => environment(owner, b.sessionId, "refresh"),
    },
    update_settings: {
      schema: settingsUpdate,
      run(_owner, b) {
        const stored = store.require("settings", "settings");
        // Absent means on, so undo restores an explicit value.
        const settings = {
          ...stored,
          fixFailedUpdates: stored.fixFailedUpdates !== false,
        };
        const next = settingsPatch.parse({
          providers: { ...settings.providers, ...b.providers },
          review: b.review ?? settings.review,
          defaultProvider: b.defaultProvider ?? settings.defaultProvider,
          capacity: b.capacity ?? settings.capacity,
          fixFailedUpdates: b.fixFailedUpdates ?? settings.fixFailedUpdates,
        });
        const keys = Object.keys(b).filter((k) => (b as any)[k] !== undefined);
        ensure(keys.length, "Nothing to update");
        const value = actions.updateSettings(next);
        return {
          result: { updated: keys },
          title: `Changed settings: ${keys.join(", ")}`,
          target: {},
          undo: {
            action: "update_settings",
            input: Object.fromEntries(
              keys.map((k) => [k, (settings as any)[k]]),
            ),
          },
          applied: {
            kind: "settings",
            id: "settings",
            fields: Object.fromEntries(keys.map((k) => [k, (value as any)[k]])),
          },
        };
      },
    },
    open_draft_pr: {
      schema: sessionInput,
      run: (owner, b, ctx) => deliver(owner, b.sessionId, "open_draft_pr", ctx),
    },
    merge_main: {
      schema: sessionInput,
      run: (owner, b, ctx) => deliver(owner, b.sessionId, "merge_main", ctx),
    },
    review_fix: {
      schema: sessionInput,
      run: (owner, b, ctx) => deliver(owner, b.sessionId, "review_fix", ctx),
    },
    retry_review: {
      schema: sessionInput,
      run: (owner, b, ctx) => deliver(owner, b.sessionId, "retry_review", ctx),
    },
  };
  const reads: Record<
    string,
    (owner: string, input: any) => unknown | Promise<unknown>
  > = {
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
        repositories: repos(p),
        definition: redactDeep(p.definition),
      };
    },
    // The owner's skill library: summaries, or one skill in full.
    skills(owner, input) {
      z.object({}).strict().parse(input);
      return store.all("skills", { ownerId: owner }).map(skillSummary);
    },
    skill(owner, input) {
      const k = domain.skill(skillInput.parse(input).skillId, owner);
      return {
        ...skillSummary(k),
        content: clip(k.content, 50_000),
        files: (k.files ?? []).map((f) => ({
          path: f.path,
          content: clip(f.content, 20_000),
        })),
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
          repositoryId: s.repositoryId,
          contextDocumentIds: s.contextDocumentIds,
          activeSkillIds: s.activeSkillIds ?? [],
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
          ...(m.origin && { fromWorkspaceSession: m.origin.sessionId }),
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
    session_diagnostics: (owner, input) =>
      domain.sessionDiagnostics(sessionInput.parse(input).sessionId, owner),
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
          ...(m.origin && { fromWorkspaceSession: m.origin.sessionId }),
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
      const id = z
        .object({ artifactId: idSchema })
        .strict()
        .parse(input).artifactId;
      const a = store.get("artifacts", id);
      ensure(a, "Artifact not found", 404);
      domain.session(a.sessionId, owner);
      const binary = a.kind === "attachment" || a.kind === "screenshot";
      return {
        id: a.id,
        artifactId: a.artifactId,
        sessionId: a.sessionId,
        kind: a.kind,
        name: a.name,
        mime: a.mime,
        version: a.version,
        revision: a.revision,
        content: binary ? "[binary content omitted]" : clip(a.content, 50_000),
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
    // The connected GitHub account's repositories, to create projects from.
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
            .filter((p) => p.repositories.some((x) => x.remote === r.remote))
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
    const read = reads[action];
    // Everything the agent reads leaves redacted, whichever read produced it.
    if (read) return redactDeep(await read(ws.ownerId, input ?? {}));
    const write = writes[action];
    ensure(write, `Unknown workspace action: ${action}`, 404);
    ensure(
      e.editable &&
        !ws.readOnly &&
        ws.writer === "agent" &&
        ws.activeExecutionId === e.id,
      "Write actions need a Build turn in a Workspace session without the read-only lock",
      409,
    );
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
      const m = store.get("messages", e.messageId);
      const out = write.run(ws.ownerId, b, {
        ws,
        e,
        reportTurn: !!m?.followUp,
      });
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
    ensure(a.undo, "This action can't be undone", 409);
    ensure(!a.undoneAt, "This action was already undone", 409);
    return store.transaction(() => {
      const applied = a.applied as Applied | undefined;
      if (applied) {
        const fields = changed(owner, applied);
        ensure(
          !fields.length,
          `Can't undo: ${fields.map(fieldLabel).join(", ")} changed since this action`,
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
      activeSkillIds?: string[];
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
      const s = domain.createSession(owner, {
        projectId: wp.id,
        prompt: b.content,
        model: b.model,
        mode: b.mode ?? "build",
        requestId: b.requestId,
        focus,
        activeSkillIds: b.activeSkillIds,
      });
      return { sessionId: s.id };
    });
  }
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
      reportTurn: !!m?.followUp,
    };
  }
  return {
    run,
    undo,
    ask,
    context,
    reads: Object.keys(reads),
    writes: Object.keys(writes),
  };
}
