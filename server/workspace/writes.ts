import { z } from "zod";
import { randomUUID } from "node:crypto";
import { ensure } from "../domain.ts";
import { sessionPatch, settingsPatch, type Actions } from "../actions.ts";
import {
  accessRequestSchema,
  batchProposalSchema,
  operationsProposalSchema,
} from "../connections/index.ts";
import { may, type SessionDelivery } from "../authority.ts";
import { causeOf } from "../signals.ts";
import {
  automationCreateSchema,
  automationPatchSchema,
} from "../automations.ts";
import { snippetCreateSchema, snippetPatchSchema } from "../snippets.ts";
import {
  idSchema,
  modelSchema,
  baseBranch,
  grants,
  type Project,
} from "../../shared/types.ts";
import {
  allow,
  asRec,
  automationFields,
  delegatedModel,
  document,
  gitSource,
  projectCreate,
  projectInput,
  projectUpdate,
  sessionInput,
  settingsUpdate,
  snippetFields,
  type Context,
  type Outcome,
  type WorkspaceHelpers,
} from "./shared.ts";

export type WriteEntry = {
  schema: z.ZodType;
  run: (owner: string, input: unknown, ctx?: Context, key?: string) => Outcome;
};

export type WorkspaceWrites = Record<string, WriteEntry>;

export function createWorkspaceWrites(
  helpers: WorkspaceHelpers,
): WorkspaceWrites {
  const {
    store,
    domain,
    actions,
    project,
    isWorkspace,
    automationProject,
    grantsNaming,
    session,
    current,
    origin,
  } = helpers;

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

  return {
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
          mode: z.enum(["plan", "build", "orchestrate"]).optional(),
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
          intent: mode === "build" ? "edit" : "discuss",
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
          mode: z.enum(["plan", "build", "orchestrate"]).optional(),
          followUp: z.boolean().optional(),
        })
        .strict(),
      (owner, b, ctx) => {
        const s = session(owner, b.sessionId);
        const mode =
          b.mode ??
          (b.intent === "discuss"
            ? "plan"
            : b.intent === "edit"
              ? s.orchestrate
                ? "orchestrate"
                : "build"
              : undefined);
        const intent =
          mode === "orchestrate" && b.intent === "edit" ? "discuss" : b.intent;
        // A Build reply continues a merge waiting for the owner, and any
        // message wakes a paused session's queued delivery; only the owner's
        // own request may do that, never a report of other output.
        if (ctx && domain.resumesDelivery(s.id, { build: intent === "edit" }))
          allow(ctx, "resume_delivery");
        const m = domain.message(s.id, owner, {
          content: b.content,
          attachments: [],
          requestId: randomUUID(),
          intent,
          mode,
          origin: origin(ctx, b.followUp),
        });
        return {
          result: {
            sessionId: s.id,
            messageId: m.id,
            reportsBack: !!b.followUp,
          },
          title: `Sent ${mode === "orchestrate" ? "an Orchestrate request" : intent === "edit" ? "a Build request" : intent === "review" ? "a review request" : "a message"} to “${s.title}”`,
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
            k === "reviewModel" ? (s.reviewModel ?? null) : sRec[k],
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
            // A removed field is recorded as null: JSON would drop it, and
            // undo would no longer see that it changed since.
            fields: Object.fromEntries(
              Object.keys(patch).map((k) => [k, vRec[k] ?? null]),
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
        balanceProviders: !!stored.balanceProviders,
      };
      const next = settingsPatch.parse({
        providers: { ...settings.providers, ...b.providers },
        review: b.review ?? settings.review,
        automation: b.automation ?? settings.automation,
        defaultProvider: b.defaultProvider ?? settings.defaultProvider,
        balanceProviders: b.balanceProviders ?? settings.balanceProviders,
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
        const keys = [
          ...new Set([
            ...Object.keys(patch),
            ...(before.action.mode !== a.action.mode ? ["action"] : []),
          ]),
        ];
        const previous: Record<string, unknown> = Object.fromEntries(
          keys.map((k) => [k, beforeFields[k] ?? null]),
        );
        // Action patches merge: omission cannot undo adding an override or a
        // grant change that normalized action.mode.
        if (keys.includes("action"))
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
              keys.map((k) => [k, afterFields[k] ?? null]),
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
}
