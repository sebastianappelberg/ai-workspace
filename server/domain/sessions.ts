import { ensure } from "../../contract/errors.ts";
import {
  defaultDefinition,
  subSessionLimits,
  type Delivery,
  type Execution,
  type Message,
  type Operation,
  type Project,
  type Session,
  type TokenUsage,
} from "../../shared/types.ts";
import { definitionHash } from "../follow-machine.ts";
import { ensureFits, fill as withSnippets, filledLimits } from "../snippets.ts";
import { entity, now, type Store } from "../store.ts";
import { fencedParts } from "../untrusted.ts";
import { ensureWorkspace } from "../workspace-project.ts";
import type { Artifacts } from "./artifacts.ts";
import {
  inferIntent,
  openDelivery,
  openDeliveryStatuses,
  ownerControls,
} from "./helpers.ts";
import type { Models } from "./models.ts";
import type { CreateSessionInput, MessageInput } from "./types.ts";

export interface SessionsHost {
  wakeParent(sessionId: string): void;
  pendingMerge(sessionId: string): Delivery | undefined;
  openOperation(sessionId: string): Operation | undefined;
  configuringEnvironment(sessionId: string): boolean;
  requestDelivery(
    id: string,
    owner: string,
    messageId: string,
    mode: "draft_pr" | "merge_main",
  ): Delivery;
  enqueue(
    s: Session,
    m: Message,
    kind: Execution["kind"],
    delivery?: Delivery,
    parent?: Execution,
    reviewAndFix?: boolean,
  ): Execution;
}

export function createSessions(
  store: Store,
  models: Models,
  artifacts: Artifacts,
  host: SessionsHost,
) {
  // Turns that have not started never block archiving, so a session stuck in
  // the queue can always be put away; see held().
  function ensureSettled(s: Session) {
    ensure(
      !s.activeExecutionId && !s.writer,
      "Stop the running turn and release control before archiving",
      409,
    );
  }

  /**
   * An archived session keeps its queued turns paused until the owner resumes
   * it, whatever its status: a message sent during a review waits in a
   * "review" session.
   */
  function held(s: Session): Session {
    if (s.status === "paused" || s.status === "blocked") return s;
    return s.status === "queued" ||
      store.list("executions", {
        sessionId: s.id,
        status: "queued",
        limit: 1,
      }).length
      ? { ...s, status: "paused" }
      : s;
  }

  /**
   * Archived sessions, and every session of an archived project, accept no new
   * work. The owner's own message may restore its archived session on the way.
   */
  function ensureContinuable(s: Session, restoring = false) {
    ensure(
      restoring || !s.archivedAt,
      "Restore this session to continue it",
      409,
    );
    ensure(
      !store.require("projects", s.projectId).archivedAt,
      "Restore this project to continue its sessions",
      409,
    );
  }

  function project(id: string, owner: string): Project {
    const p = store.get("projects", id);
    ensure(p && p.ownerId === owner, "Project not found", 404);
    return p;
  }

  function session(id: string, owner: string): Session {
    const s = store.get("sessions", id);
    ensure(s && s.ownerId === owner, "Session not found", 404);
    project(s.projectId, owner);
    return s;
  }

  function createProject(owner: string, name: string): Project {
    return store.transaction(() => {
      const p = store.put("projects", {
        ...entity(),
        ownerId: owner,
        name,
        instructions: "",
        documents: [],
        sources: [],
        definition: defaultDefinition(),
        lastInteractionAt: now(),
      });
      store.event("project.created", p, p.id);
      return p;
    });
  }

  /**
   * The owner's built-in Workspace project, created on first use. Its sessions
   * have no repository or preview and act on the other projects.
   */
  function workspace(owner: string): Project {
    return ensureWorkspace(store, owner);
  }

  /** Whether a session belongs to its owner's Workspace. */
  function inWorkspace(s: Session) {
    return store.get("projects", s.projectId)?.scope === "workspace";
  }

  /** A session's open sub-sessions, at every level below it. */
  function openSubSessions(s: Session): Session[] {
    const children = store.all("sessions", {
      projectId: s.projectId,
      where: { parentId: s.id },
      archived: false,
    });
    return children.flatMap((c) => [c, ...openSubSessions(c)]);
  }

  /**
   * Why an orchestration session cannot schedule or complete `archive_self`
   * right now, or `undefined` when all work under it has settled.
   */
  function archiveSelfBlocker(s: Session): string | undefined {
    if (s.awaiting)
      return "Cannot archive this session while awaiting sub-sessions";
    if (
      store.list("executions", {
        sessionId: s.id,
        status: "queued",
        limit: 1,
      }).length > 0
    )
      return "Cannot archive this session while follow-up work is queued";
    for (const sub of openSubSessions(s)) {
      if (sub.activeExecutionId || sub.writer)
        return `Cannot archive while sub-session “${sub.title}” is still active`;
      if (sub.awaiting)
        return `Cannot archive while sub-session “${sub.title}” is awaiting its own sub-sessions`;
      if (host.openOperation(sub.id) || host.configuringEnvironment(sub.id))
        return `Cannot archive while sub-session “${sub.title}” has an environment operation in progress`;
      if (
        store.list("executions", {
          sessionId: sub.id,
          status: "queued",
          limit: 1,
        }).length > 0
      )
        return `Cannot archive while sub-session “${sub.title}” has queued work`;
      const d = openDelivery(store, sub.id);
      if (d && (openDeliveryStatuses as readonly string[]).includes(d.status))
        return `Cannot archive while sub-session “${sub.title}” has a delivery in progress`;
    }
    return undefined;
  }

  /** Whether `s` is a sub-session of `ancestorId`, at any level. */
  function isSubSessionOf(s: Session, ancestorId: string) {
    let at: Session | undefined = s;
    for (
      let level = 0;
      at?.parentId && level <= subSessionLimits.depth;
      level++
    ) {
      if (at.parentId === ancestorId) return true;
      at = store.get("sessions", at.parentId);
    }
    return false;
  }

  /** Levels above a session: 0 for a top-level one. */
  function levels(s: Session) {
    let level = 0;
    for (
      let at: Session | undefined = s;
      at?.parentId && level <= subSessionLimits.depth;
      level++
    )
      at = store.get("sessions", at.parentId);
    return level;
  }

  function ensureSubSessionAllowed(parent: Session, p: Project) {
    ensure(
      parent.projectId === p.id && !p.scope,
      "A sub-session belongs to its parent's project; Workspace sessions start sessions with their own tools",
      409,
    );
    ensure(!parent.archivedAt, "Restore this session to continue it", 409);
    ensure(
      levels(parent) < subSessionLimits.depth,
      `Sub-sessions go at most ${subSessionLimits.depth} levels deep; do this work in this session or ask its parent`,
      409,
    );
    ensure(
      store.all("sessions", {
        projectId: p.id,
        where: { parentId: parent.id },
        archived: false,
      }).length < subSessionLimits.open,
      `A session has at most ${subSessionLimits.open} open sub-sessions; archive finished ones first`,
      409,
    );
  }

  // Archiving only hides a session; its history and environment are kept.
  // Its open sub-sessions go with it; restoring brings back only the session.
  function archive(id: string, owner: string, archived: boolean): Session {
    const s = session(id, owner);
    return store.transaction(() => {
      const subSessions = archived ? openSubSessions(s) : [];
      if (archived) {
        ensureSettled(s);
        for (const sub of subSessions)
          ensure(
            !sub.activeExecutionId && !sub.writer,
            `Stop its sub-session “${sub.title}” and release control before archiving`,
            409,
          );
      }
      let value = s;
      for (const x of [s, ...subSessions]) {
        const put = store.put("sessions", {
          ...(archived ? held(x) : x),
          archivedAt: archived ? (x.archivedAt ?? now()) : undefined,
          ...(!archived && x.archivedAt && { restoredAt: now() }),
          // Reports and awaits the session asked for stop when it is put away.
          ...(archived && { followUpsCancelledAt: now(), awaiting: undefined }),
        });
        if (x === s) value = put;
        store.event(
          archived ? "session.archived" : "session.restored",
          { id: x.id },
          x.projectId,
          x.id,
        );
      }
      // An archived sub-session has stopped, as its parent may await.
      if (archived) host.wakeParent(s.id);
      return value;
    });
  }

  // Archiving a project hides it with all of its sessions. Each session keeps its
  // own archive state, so restoring the project brings back exactly what was visible.
  function archiveProject(
    id: string,
    owner: string,
    archived: boolean,
  ): Project {
    const p = project(id, owner);
    ensure(!p.scope, "The Workspace can't be archived", 409);
    return store.transaction(() => {
      if (archived) {
        const sessions = store.list("sessions", {
          projectId: p.id,
          limit: 500,
        });
        for (const s of sessions) ensureSettled(s);
        for (const s of sessions)
          if (s.status === "queued") {
            store.put("sessions", held(s));
            // A view of the session open elsewhere must learn it is paused.
            store.event("session.updated", { id: s.id }, p.id, s.id);
          }
      }
      const value = store.put("projects", {
        ...p,
        archivedAt: archived ? (p.archivedAt ?? now()) : undefined,
        ...(!archived && p.archivedAt && { restoredAt: now() }),
      });
      store.event(
        archived ? "project.archived" : "project.restored",
        { id: p.id },
        p.id,
      );
      return value;
    });
  }

  function touch(s: Session) {
    s.lastInteractionAt = now();
    store.put("sessions", s);
    const p = store.require("projects", s.projectId);
    store.put("projects", {
      ...p,
      lastInteractionAt: s.lastInteractionAt,
    });
  }

  function createSession(owner: string, input: CreateSessionInput): Session {
    const p = project(input.projectId, owner);
    const parent = input.parentId ? session(input.parentId, owner) : undefined;
    if (parent) ensureSubSessionAllowed(parent, p);
    ensure(
      (!input.origin && !input.fromSession) || input.intent,
      "Work the owner didn't type needs an explicit intent",
    );
    ensure(!p.archivedAt, "Restore this project to start sessions in it", 409);
    ensure(
      !p.scope || !input.reviewModel,
      "Workspace sessions do not run independent reviews",
    );
    ensure(
      !(p.scope && input.mode === "orchestrate"),
      "Workspace sessions use Plan or Build mode",
      409,
    );
    ensure(
      !p.repositoryCreation || p.repositoryCreation.status === "succeeded",
      "Finish repository setup in Project setup before starting a session",
      409,
    );
    const sourceId =
      input.sourceId ??
      parent?.sourceId ??
      (p.sources.length === 1 ? p.sources[0].id : undefined);
    ensure(
      !sourceId || p.sources.some((r) => r.id === sourceId),
      "Repository does not belong to this project",
    );
    ensure(p.sources.length < 2 || !!sourceId, "Select a repository");
    return store.dedupe(`new-session:${owner}`, input.requestId, () => {
      const s = store.put("sessions", {
        ...entity(),
        ownerId: owner,
        projectId: p.id,
        sourceId,
        title: withSnippets(store, owner, input.prompt).slice(0, 90),
        titlePending: true,
        status: "idle",
        model: models.supported(input.model ?? models.defaultModel()),
        ...(!p.scope && {
          reviewModel: models.supported(
            input.reviewModel ?? models.defaultReviewModel(),
          ),
        }),
        readOnly: input.readOnly ?? false,
        writer: null,
        lastInteractionAt: now(),
        panelRevision: 0,
        contextDocumentIds: p.documents.map((d) => d.id),
        ...(input.mode === "orchestrate" && { orchestrate: true as const }),
        ...(input.origin && { origin: input.origin }),
        ...(parent && { parentId: parent.id }),
      });
      store.put("environments", {
        ...entity(s.id),
        projectId: p.id,
        sessionId: s.id,
        status: "new",
        definition: p.definition,
        definitionBasis: definitionHash(p.definition),
        branch: `workbench/${s.id}`,
        services: [],
        lastUsedAt: now(),
        generation: 0,
      });
      store.event("session.created", s, p.id, s.id);
      message(s.id, owner, {
        content: input.prompt,
        attachments: (input.attachments ?? []).map(
          (a) => artifacts.artifact(s, { ...a, kind: "attachment" }).id,
        ),
        requestId: input.requestId,
        mode: input.mode,
        intent: input.intent,
        origin: input.origin,
        focus: input.focus,
        fromSession: input.fromSession,
        untrusted: input.untrusted,
        typed: input.typed,
      });
      return store.require("sessions", s.id);
    });
  }

  function message(id: string, owner: string, input: MessageInput): Message {
    let s = session(id, owner);
    ensureContinuable(s, input.restore);
    for (const a of input.attachments) {
      const artifact = store.get("artifacts", a);
      ensure(
        artifact?.sessionId === id && artifact.kind === "attachment",
        "Invalid attachment",
      );
    }
    // Only text the owner typed is read for a request: work the workbench or
    // an agent starts says what it is, so no wording becomes a delivery.
    ensure(
      (!input.origin && !input.fromSession) || input.intent,
      "Work the owner didn't type needs an explicit intent",
    );
    // A Workspace session has no code of its own to review or deliver: wording
    // like "merge X to main" is a request its agent carries out on X.
    const workspaceSession = inWorkspace(s);
    ensure(
      !(workspaceSession && input.mode === "orchestrate"),
      "Workspace sessions use Plan or Build mode",
      409,
    );
    if (!s.orchestrate && input.mode === "orchestrate") {
      ensure(!s.readOnly, "Disable the read-only lock to orchestrate", 409);
      ensure(
        !ownerControls(s),
        "Release manual control before switching to Orchestrate mode",
        409,
      );
      ensure(
        !openDelivery(store, id),
        "A session with an open delivery can't become an orchestration session",
        409,
      );
      ensure(
        !store
          .all("executions", { sessionId: id })
          .some((e) => e.editable || e.kind !== "turn" || e.reviewAndFix),
        "Only a session without Build turns or reviews can become an orchestration session",
        409,
      );
      const environment = store.get("environments", id);
      ensure(
        !host.openOperation(id) &&
          !host.configuringEnvironment(id) &&
          environment?.status !== "ready" &&
          environment?.status !== "preparing" &&
          !environment?.services.length,
        "A session with a prepared environment or pending environment operation can't become an orchestration session",
        409,
      );
      const hasCodeChanges =
        (!!environment?.revision &&
          environment.revision !== environment.baseRevision) ||
        store
          .all("checkpoints", { sessionId: id })
          .some((cp) =>
            cp.baseRevision
              ? cp.revision !== cp.baseRevision
              : cp.revision !== environment?.baseRevision,
          );
      ensure(
        !hasCodeChanges,
        "Only a session without code changes can become an orchestration session",
        409,
      );
      ensure(
        !input.intent || input.intent === "discuss",
        "Orchestration sessions make code changes through sub-sessions; use Orchestrate or Plan mode",
        409,
      );
    }
    const orchestrating = !!s.orchestrate || input.mode === "orchestrate";
    const effectiveMode = orchestrating
      ? (input.mode ?? "orchestrate")
      : input.mode;
    if (orchestrating) {
      ensure(
        effectiveMode !== "build" &&
          (!input.intent || input.intent === "discuss"),
        "Orchestration sessions make code changes through sub-sessions; use Orchestrate or Plan mode",
        409,
      );
      ensure(
        !(effectiveMode === "orchestrate" && s.readOnly),
        "Disable the read-only lock to orchestrate",
        409,
      );
    }
    const intent: Message["intent"] = workspaceSession
      ? input.intent === "discuss" || input.mode === "plan" || s.readOnly
        ? "discuss"
        : "edit"
      : orchestrating
        ? "discuss"
        : (input.intent ?? inferIntent(input.content, effectiveMode));
    ensure(
      !(
        effectiveMode === "plan" &&
        ["edit", "deliver", "merge", "review_fix"].includes(intent)
      ),
      "Switch to Build mode to edit or deliver",
      409,
    );
    ensure(
      !(
        s.readOnly &&
        ["edit", "deliver", "merge", "review_fix"].includes(intent)
      ),
      "Disable the read-only lock to edit or deliver",
      409,
    );
    // Snippets are filled in when a message is sent: it keeps the text it
    // was sent with, whatever the snippet says later.
    const content = ensureFits(
      store,
      s.ownerId,
      input.content,
      filledLimits.message,
      "This message",
    );
    return store.dedupe(`message:${id}`, input.requestId, () => {
      if (input.restore && s.archivedAt) s = archive(id, owner, false);
      if (!s.orchestrate && input.mode === "orchestrate") {
        s = store.put("sessions", { ...s, orchestrate: true });
        store.event("session.updated", { id: s.id }, s.projectId, s.id);
      }
      const m = store.put("messages", {
        ...entity(),
        projectId: s.projectId,
        sessionId: id,
        role: "user",
        content,
        attachments: input.attachments,
        requestId: input.requestId,
        state: "queued",
        intent,
        mode: effectiveMode,
        ...(input.origin && { origin: input.origin }),
        ...(input.typed &&
          !input.origin &&
          !input.fromSession && { typed: true as const }),
        ...(input.focus && { focus: input.focus }),
        ...(input.fromSession && { fromSession: input.fromSession }),
        ...(input.untrusted?.length && {
          untrusted: fencedParts(input.untrusted),
        }),
      });
      touch(s);
      store.event("message.created", m, s.projectId, id);
      // A merge stopped mid-resolution owns the checkout until it completes, so a
      // Build reply continues it instead of starting a turn that cannot checkpoint.
      const pending = host.pendingMerge(id);
      if (intent === "deliver" || intent === "merge")
        host.requestDelivery(
          id,
          owner,
          m.id,
          intent === "merge" ? "merge_main" : "draft_pr",
        );
      else if (pending && intent === "edit") {
        const kind = pending.awaitingStep || "integration";
        const delivery = store.put("deliveries", {
          ...pending,
          status: kind === "integration" ? "integrating" : "repairing",
          origin: input.origin,
          fromSession: input.fromSession,
          error: undefined,
        });
        const execution = host.enqueue(s, m, kind, delivery);
        if (kind === "integration")
          store.put("executions", {
            ...execution,
            integrationReply: true,
          });
        store.event("delivery.updated", delivery, s.projectId, s.id);
      } else
        host.enqueue(
          s,
          m,
          intent === "review" || intent === "review_fix" ? "review" : "turn",
          undefined,
          undefined,
          intent === "review_fix",
        );
      return m;
    });
  }

  /** Sessions still named after their prompt, with the opening request. */
  function pendingTitles(limit = 5): { sessionId: string; prompt: string }[] {
    return store.db
      .prepare(
        "SELECT data FROM records WHERE kind='sessions' AND json_extract(data,'$.titlePending')=1 AND json_extract(data,'$.archivedAt') IS NULL ORDER BY rowid LIMIT ?",
      )
      .all(limit)
      .flatMap((r) => {
        const s = JSON.parse(String(r.data)) as Session;
        const [first] = store.list("messages", {
          sessionId: s.id,
          limit: 1,
        });
        return first ? [{ sessionId: s.id, prompt: first.content }] : [];
      });
  }

  /** A generated title never replaces one the owner chose meanwhile. */
  function generatedTitle(id: string, title?: string, usage?: TokenUsage) {
    return store.transaction(() => {
      const s = store.get("sessions", id);
      if (!s?.titlePending) return;
      const { titlePending: _, ...rest } = s;
      store.put("sessions", {
        ...rest,
        ...(title && { title }),
        ...(usage && { titleUsage: usage }),
      });
      store.event("session.updated", { id }, s.projectId, id);
    });
  }

  return {
    held,
    ensureContinuable,
    archive,
    archiveProject,
    project,
    session,
    createProject,
    workspace,
    inWorkspace,
    openSubSessions,
    archiveSelfBlocker,
    isSubSessionOf,
    createSession,
    touch,
    message,
    pendingTitles,
    generatedTitle,
  };
}

export type Sessions = ReturnType<typeof createSessions>;
