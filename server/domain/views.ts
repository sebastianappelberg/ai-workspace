import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import type {
  Environment,
  Execution,
  SessionLive,
  SessionView,
} from "../../shared/types.ts";
import { contextSummary } from "../../shared/usage.ts";
import type { Store } from "../store.ts";
import { publicDelivery, publicExecution } from "./helpers.ts";
import type { Landing } from "./landing.ts";
import type { Sessions } from "./sessions.ts";
import type { WorkerStatus } from "./worker-status.ts";

export function createViews(
  store: Store,
  sessions: Pick<Sessions, "project" | "session" | "inWorkspace">,
  worker: Pick<WorkerStatus, "workerStatus">,
  host: Pick<Landing, "landsAfter">,
) {
  function view(id: string, owner: string): SessionView {
    const s = sessions.session(id, owner);
    const [delivery] = store.list("deliveries", {
      sessionId: id,
      newest: true,
      limit: 1,
    });
    const landsAfter = host.landsAfter(delivery);
    return {
      session: s,
      environment: store.require("environments", id),
      messages: store.recent("messages", id, 100),
      messageOffset: Math.max(0, store.count("messages", id) - 100),
      artifacts: store.viewArtifacts(id, 100),
      artifactIndex: store.artifactIndex(id),
      // The latest 500, oldest first, so the newest is always last.
      checkpoints: store
        .list("checkpoints", { sessionId: id, newest: true, limit: 500 })
        .reverse(),
      // The latest 500, oldest first, so recovery controls see current steps.
      executions: store
        .list("executions", { sessionId: id, newest: true, limit: 500 })
        .reverse()
        .map((e) => publicExecution(e)),
      delivery: publicDelivery(delivery),
      ...(landsAfter && { landsAfter }),
      summary: store.latestArtifact(id, "summary"),
      ...(sessions.inWorkspace(s) && {
        actions: store.list("actions", { sessionId: id, limit: 500 }),
      }),
      cursor: store.cursor(),
    };
  }

  /**
   * A running execution's progress and its streaming reply after `from`, so
   * readers follow a turn without reloading the whole view. A reader holding
   * another generation of the reply, whose text was since replaced (including
   * by the length limit dropping its start), gets the whole reply.
   */
  function live(
    id: string,
    owner: string,
    executionId: string,
    from: number,
    generation?: number,
  ): SessionLive {
    const s = sessions.session(id, owner),
      cursor = store.cursor(),
      e = store.get("executions", executionId);
    ensure(e && e.sessionId === s.id, "Execution not found", 404);
    const m = store.get("messages", `reply-${e.id}`);
    if (!m) return { execution: publicExecution(e), cursor };
    const reset =
      from === 0 ||
      from > m.content.length ||
      generation !== (m.replyGeneration ?? 0);
    return {
      execution: publicExecution(e),
      reply: {
        message: reset ? m : { ...m, content: m.content.slice(from) },
        reset,
      },
      cursor,
    };
  }

  /**
   * Tokens a project's sessions used, per session, execution kind and model.
   * Title runs appear with kind "title".
   */
  function usage(projectId: string, sessionId?: string) {
    const sum = (field: string) =>
      `COALESCE(SUM(json_extract(data,'$.usage.${field}')),0) ${field}`;
    const executionScope = sessionId
      ? "json_extract(data,'$.sessionId')=?"
      : "json_extract(data,'$.projectId')=?";
    const titleScope = sessionId
      ? "id=?"
      : "json_extract(data,'$.projectId')=?";
    const scopeValue = sessionId ?? projectId;
    const rows = store.db
      .prepare(
        `SELECT json_extract(data,'$.sessionId') sessionId, json_extract(data,'$.kind') executionKind, COALESCE(json_extract(data,'$.actualModel'),json_extract(data,'$.model')) model, COUNT(*) executions, ${["input", "cacheRead", "cacheWrite", "output", "reasoning", "calls"].map(sum).join(",")}, MAX(json_extract(data,'$.usage.peakContext')) peakContext, SUM(json_extract(data,'$.context.resumed')=0) freshConversations FROM records WHERE kind='executions' AND ${executionScope} AND json_extract(data,'$.usage') IS NOT NULL GROUP BY 1,2,3 ORDER BY MIN(rowid) LIMIT 500`,
      )
      .all(scopeValue) as Record<string, string | number | null>[];
    const titles = store.db
      .prepare(
        `SELECT id, json_extract(data,'$.titleUsage') usage FROM records WHERE kind='sessions' AND ${titleScope} AND json_extract(data,'$.titleUsage') IS NOT NULL ORDER BY rowid LIMIT 500`,
      )
      .all(scopeValue) as { id: string; usage: string }[];
    return [
      ...rows.map(({ peakContext, ...r }) => ({
        ...r,
        sessionId: String(r.sessionId),
        ...(peakContext === null ? {} : { peakContext }),
      })),
      ...titles.map((t) => ({
        sessionId: t.id,
        executionKind: "title",
        ...JSON.parse(t.usage),
      })),
    ];
  }

  const diagnosticProject = (p: ReturnType<typeof sessions.project>) => ({
    id: p.id,
    name: p.name,
    tuned: p.tuned,
    ...(p.repositoryCreation && {
      repositoryCreation: {
        id: p.repositoryCreation.id,
        status: p.repositoryCreation.status,
        step: p.repositoryCreation.step,
        repository: p.repositoryCreation.repository,
        error: p.repositoryCreation.error && redact(p.repositoryCreation.error),
      },
    }),
  });
  const diagnosticSession = (s: {
    id: string;
    status: string;
    writer: string | null;
  }) => ({
    id: s.id,
    status: s.status,
    writer: s.writer,
  });
  const diagnosticEnvironment = (e: Environment) => ({
    id: e.id,
    status: e.status,
    error: e.error && redact(e.error),
    revision: e.revision,
    preview: e.preview && {
      ...e.preview,
      error: e.preview.error && redact(e.preview.error),
    },
    startup: e.startup,
    services: e.services.map((x) => ({ port: x.port })),
  });
  const diagnosticExecution = (e: Execution) => ({
    id: e.id,
    sessionId: e.sessionId,
    status: e.status,
    harness: e.harness,
    model: e.model,
    actualModel: e.actualModel,
    attempt: e.attempt,
    progress: redact(e.progress),
    error: e.error && redact(e.error),
    retryAt: e.resumeHeld ? undefined : e.retryAt,
    usage: e.usage,
    // The full breakdown stays in the session view; diagnostics stay small.
    context: contextSummary(e.context),
  });
  const diagnosticEvidenceList = (
    scope: { projectId: string } | { sessionId: string },
  ) =>
    // Read a margin past 3,000 chars so secrets straddling the cut still redact cleanly.
    store.diagnosticEvidence(scope, 12, 4000).map((a) => ({
      id: a.id,
      sessionId: a.sessionId,
      kind: a.kind,
      content: redact(a.content).slice(-3000),
    }));

  // Diagnostics describe current work: each list holds the newest records.
  function diagnostics(id: string, owner: string) {
    const p = sessions.project(id, owner);
    const list = store.list("sessions", { projectId: id, limit: 500 });
    const w = worker.workerStatus();
    // Host figures are shared; session rows stay within the project.
    const own = new Set(list.map((s) => s.id));
    if (Array.isArray(w.resources?.sessions))
      w.resources = {
        ...w.resources,
        sessions: w.resources.sessions.filter((r: { sessionId?: string }) =>
          own.has(String(r.sessionId)),
        ),
      };
    return {
      project: diagnosticProject(p),
      worker: w,
      sessions: list.map(diagnosticSession),
      environments: store
        .list("environments", { projectId: id, limit: 50, newest: true })
        .reverse()
        .map(diagnosticEnvironment),
      executions: store
        .list("executions", { projectId: id, limit: 30, newest: true })
        .reverse()
        .map(diagnosticExecution),
      usage: usage(id),
      evidence: diagnosticEvidenceList({ projectId: id }),
    };
  }

  function sessionDiagnostics(id: string, owner: string) {
    const s = sessions.session(id, owner);
    const p = sessions.project(s.projectId, owner);
    const w = worker.workerStatus();
    if (Array.isArray(w.resources?.sessions))
      w.resources = {
        ...w.resources,
        sessions: w.resources.sessions.filter(
          (r: { sessionId?: string }) => String(r.sessionId) === id,
        ),
      };
    const environment = store.get("environments", id);
    return {
      project: diagnosticProject(p),
      worker: w,
      sessions: [diagnosticSession(s)],
      environments: environment ? [diagnosticEnvironment(environment)] : [],
      executions: store
        .list("executions", { sessionId: id, limit: 30, newest: true })
        .reverse()
        .map(diagnosticExecution),
      usage: usage(s.projectId, id),
      evidence: diagnosticEvidenceList({ sessionId: id }),
    };
  }

  return { view, live, usage, diagnostics, sessionDiagnostics };
}

export type Views = ReturnType<typeof createViews>;
