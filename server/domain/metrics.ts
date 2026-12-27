import { roundBlockers } from "../../shared/review.ts";
import type { Execution, Session, TokenUsage } from "../../shared/types.ts";
import { addUsage } from "../../shared/usage.ts";
import type { Store } from "../store.ts";
import { lastRan } from "./helpers.ts";

export interface MetricsQuery {
  projectId?: string;
  /** Sessions created at or after this time. */
  since?: string;
  offset?: number;
  limit?: number;
}
/** Runs of one kind on one model, for one delivery or outside any. */
interface Step {
  kind: Execution["kind"];
  harness: string;
  model: string;
  effort?: string;
  deliveryId?: string;
  editable: boolean;
  runs: number;
  /** Runs that ended in each status. */
  status: Partial<Record<Execution["status"], number>>;
  attempts: number;
  /** Runs `waitMinutes` and `runMinutes` cover: finished in one attempt. */
  timed: number;
  waitMinutes: number;
  runMinutes: number;
  /** Runs whose tokens the harness reported. */
  measured: number;
  usage?: TokenUsage;
}

const minutes = (from: string, to: string) =>
  Math.max(0, Date.parse(to) - Date.parse(from)) / 60_000;
const rounded = (n: number) => Math.round(n * 10) / 10;

/**
 * What work cost and how it ended, one row per session, archived ones
 * included: figures, statuses, models and ids, never titles or other text, so
 * a reader can compare projects without quoting them.
 */
export function createMetrics(store: Store) {
  function steps(sessionId: string) {
    const groups = new Map<string, Step>();
    for (const e of store.all("executions", { sessionId })) {
      const model = e.actualModel ?? e.model;
      const key = JSON.stringify([
        e.kind,
        e.harness,
        model,
        e.effort,
        e.deliveryId,
        e.editable,
      ]);
      const step = groups.get(key) ?? {
        kind: e.kind,
        harness: e.harness,
        model,
        ...(e.effort && { effort: e.effort }),
        ...(e.deliveryId && { deliveryId: e.deliveryId }),
        editable: e.editable,
        runs: 0,
        status: {},
        attempts: 0,
        timed: 0,
        waitMinutes: 0,
        runMinutes: 0,
        measured: 0,
      };
      groups.set(key, step);
      step.runs++;
      step.status[e.status] = (step.status[e.status] ?? 0) + 1;
      step.attempts += e.attempt;
      if (e.usage) step.measured++;
      step.usage = addUsage(step.usage, e.usage);
      // Between attempts a run may wait hours for its quota, and only the
      // last attempt's end is kept, so a retried run has no usable duration.
      const [first] = store.list("activity", { executionId: e.id, limit: 1 });
      if (
        e.attempt === 1 &&
        first &&
        !["queued", "running"].includes(e.status)
      ) {
        step.timed++;
        step.waitMinutes += minutes(e.createdAt, first.createdAt);
        step.runMinutes += minutes(first.createdAt, lastRan(store, e));
      }
    }
    return [...groups.values()].map(({ usage, ...s }) => ({
      ...s,
      waitMinutes: rounded(s.waitMinutes),
      runMinutes: rounded(s.runMinutes),
      ...(usage && {
        usage: {
          input: usage.input,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          output: usage.output,
          ...(usage.calls !== undefined && { calls: usage.calls }),
          ...(usage.peakContext !== undefined && {
            peakContext: usage.peakContext,
          }),
        },
      }),
    }));
  }
  /** The owner's own messages and requests by intent, not those anything else sent. */
  function ownerMessages(sessionId: string) {
    return Object.fromEntries(
      store.db
        .prepare(
          "SELECT json_extract(data,'$.intent') intent, COUNT(*) n FROM records WHERE kind='messages' AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.role')='user' AND json_extract(data,'$.origin') IS NULL AND json_extract(data,'$.fromSession') IS NULL AND json_extract(data,'$.report') IS NULL AND json_extract(data,'$.automatic') IS NULL GROUP BY 1",
        )
        .all(sessionId)
        .map((r) => [String(r.intent), Number(r.n)]),
    );
  }
  const deliveries = (sessionId: string) =>
    store.all("deliveries", { sessionId }).map((d) => ({
      id: d.id,
      mode: d.mode ?? "draft_pr",
      status: d.status,
      createdAt: d.createdAt,
      ...(d.mergedAt && { mergedAt: d.mergedAt }),
      ...(d.status === "merged" && {
        commit: d.squash?.revision ?? d.revision,
      }),
      ...(d.unreviewed && { unreviewed: true }),
      // Blockers each kept review round found, oldest first.
      ...(d.rounds?.length && {
        blockersByRound: d.rounds.map((r) => roundBlockers(r).length),
      }),
      // The last integration kept a review instead of asking for another.
      ...(d.reviewReused && {
        reviewKept: d.reviewCarried ? "newer_main" : "same_code",
      }),
      ...(d.ci && { ci: d.ci.status }),
    }));
  const row = (s: Session) => ({
    sessionId: s.id,
    projectId: s.projectId,
    createdAt: s.createdAt,
    status: s.status,
    archived: !!s.archivedAt,
    ...(s.parentId && { parentId: s.parentId }),
    // A sub-session acts for whoever its parent does, so its origin (none for
    // the owner) doesn't say that the parent's agent started it.
    startedBy: s.parentId ? "session" : (s.origin?.kind ?? "owner"),
    ownerMessages: ownerMessages(s.id),
    steps: steps(s.id),
    deliveries: deliveries(s.id),
  });

  /** Newest sessions first; `nextOffset` when more remain. */
  return (ownerId: string, q: MetricsQuery = {}) => {
    const offset = q.offset ?? 0;
    const sessions = store
      .all("sessions", {
        ownerId,
        ...(q.projectId && { projectId: q.projectId }),
        ...(q.since && { createdSince: q.since }),
      })
      // By creation, which later activity in a session doesn't change.
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
      );
    const end = offset + (q.limit ?? 50);
    return {
      total: sessions.length,
      sessions: sessions.slice(offset, end).map(row),
      ...(end < sessions.length && { nextOffset: end }),
    };
  };
}
