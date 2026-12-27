// The Workspace agent's tools. Reads cover every project the owner has;
// writes go through the same owner actions as the UI, are recorded with their
// inverse so the owner can undo them, and never reach the Workspace itself.
import { workspaceLimits } from "../shared/workspace.ts";
import { entity, now, type Store } from "./store.ts";
import { ensure, redact, type Domain } from "./domain.ts";
import type { Actions } from "./actions.ts";
import { effectiveOrigin } from "./authority.ts";
import type { UntrustedPart } from "../shared/signals.ts";
import type {
  Execution,
  Model,
  Origin,
  Session,
  TurnMode,
} from "../shared/types.ts";
import {
  allow,
  asRec,
  createWorkspaceHelpers,
  projectSummary,
  redactDeep,
  sessionSummary,
  type Applied,
  type Context,
} from "./workspace/shared.ts";
import { createWorkspaceWrites } from "./workspace/writes.ts";
import { createWorkspaceProposals } from "./workspace/proposals.ts";
import {
  createWorkspaceRepository,
  repositoryActions,
} from "./workspace/repository.ts";
import { createWorkspaceReads } from "./workspace/reads.ts";

export function createWorkspace(
  store: Store,
  domain: Domain,
  actions: Actions,
) {
  const helpers = createWorkspaceHelpers(store, domain, actions);
  const writes = createWorkspaceWrites(helpers);
  const proposals = createWorkspaceProposals(helpers, writes);
  const repository = createWorkspaceRepository(helpers);
  const reads = createWorkspaceReads(helpers);

  domain.registerProposal = proposals.registerProposal;
  domain.proposeDefinition = proposals.proposeDefinition;

  const workspaceIds = (owner: string) =>
    new Set(
      store
        .all("projects", { ownerId: owner })
        .filter((p) => p.scope)
        .map((p) => p.id),
    );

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
    if ((repositoryActions as readonly string[]).includes(action)) {
      try {
        return await repository.repositoryTool(
          ws,
          e,
          leaseToken,
          action,
          input,
        );
      } catch (error) {
        domain.heartbeat(e.id, leaseToken, undefined, undefined, [
          { kind: "error", title: `${action} failed` },
        ]);
        throw error;
      }
    }
    if (action === "connection_read") return reads.connectionRead(ws, e, input);
    const read = reads.reads[action];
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
      proposals.needsOwner(ws.ownerId, action, input)
    ) {
      const result = proposals.propose(e, action, input);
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
        const fields = helpers.changed(owner, applied);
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
      // Schedules that aren't running, and why.
      automationsAttention: state.automationsAttention,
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
    proposalView: proposals.proposalView,
    applyProposal: proposals.applyProposal,
    approvals: proposals.approvals,
    run,
    projectRead: reads.projectRead,
    undo,
    ask,
    context,
    reads: [
      ...Object.keys(reads.reads),
      "connection_read",
      ...repositoryActions,
    ],
    writes: Object.keys(writes),
  };
}
