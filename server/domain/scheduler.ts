import { turnNotification } from "../../shared/notifications.ts";
import type { Execution, Job, Provider, Session } from "../../shared/types.ts";
import { effectiveOrigin, may } from "../authority.ts";
import {
  awaitsStep,
  filesChangedAfterReview,
  landingLost,
  stepSuperseded,
} from "../delivery-machine.ts";
import { grantLease, leaseExpired, releasedLease } from "../leases.ts";
import type { Operations } from "../operations.ts";
import { turnStateSchema, type Work } from "../protocol.ts";
import type { createRepositoryOperations } from "../repository-operations.ts";
import { causeOf, signals } from "../signals.ts";
import { fill as withSnippets } from "../snippets.ts";
import { now, type Store } from "../store.ts";
import type { Conversation } from "./conversation.ts";
import type { Deliveries } from "./deliveries.ts";
import type { EnvironmentDomain } from "./environment.ts";
import {
  lastFinished,
  lastMerge,
  limitWait,
  nextRun,
  putDelivery,
  summaryMerged,
  latestCi,
  openDelivery,
  openDeliveryStatuses,
  ownerControls,
  pendingDelivery,
  publicExecution,
  startsTurns,
  turnOf,
} from "./helpers.ts";
import type { Landing } from "./landing.ts";
import type { Models } from "./models.ts";
import type { Reports } from "./reports.ts";
import type { Turns } from "./turns.ts";

export interface SchedulerDeps {
  models: Pick<
    Models,
    "resolveModel" | "runModel" | "reviewModel" | "persistResolvedReviewModel"
  >;
  environment: Pick<EnvironmentDomain, "followFor">;
  reports: Pick<Reports, "turnMarks" | "wakeParent">;
  conversation: Pick<Conversation, "conversation">;
  deliveries: Pick<
    Deliveries,
    | "reconcileDeliveries"
    | "interruptedDelivery"
    | "stopUnauthorized"
    | "invalidate"
  >;
  landing: Pick<Landing, "mayIntegrate">;
  turns: Pick<Turns, "requeue">;
  operations: Pick<Operations, "open" | "isConfiguring" | "claim" | "recover">;
  repositoryCreations: Pick<
    ReturnType<typeof createRepositoryOperations>,
    "claim" | "recover"
  >;
}

export function createScheduler(store: Store, deps: SchedulerDeps) {
  /**
   * The next work for the worker: an owner's environment operation first, then
   * the next turn within capacity, spread across projects.
   */
  function claimWork(): Work | null {
    return store.transaction(() => {
      recover();
      const repository = deps.repositoryCreations.claim();
      if (repository) return { kind: "repository" as const, job: repository };
      const operation = deps.operations.claim();
      if (operation) return { kind: "operation" as const, job: operation };
      const job = claim();
      return job ? { kind: "turn" as const, job } : null;
    });
  }

  /** The next turn within capacity, spread across projects. */
  function claim(): Job | null {
    return store.transaction(() => {
      recover();
      resumeLimited();
      return claimTurn();
    });
  }

  /**
   * Whether a queued turn will start in the session by itself. Its status
   * doesn't say: a message sent during a review waits in a "review" session.
   */
  function awaitingTurn(s: Session) {
    return (
      startsTurns(store, s) &&
      store.list("executions", {
        sessionId: s.id,
        status: "queued",
        limit: 1,
      }).length > 0
    );
  }

  function claimTurn(): Job | null {
    const running = store.list("executions", {
      status: "running",
      limit: 500,
    });
    if (running.length >= store.require("settings", "settings").capacity)
      return null;
    const load = new Map<string, number>();
    for (const e of running)
      load.set(e.projectId, (load.get(e.projectId) || 0) + 1);
    const queue = store
      .all("executions", { status: "queued" })
      .sort(
        (a, b) =>
          (load.get(a.projectId) || 0) - (load.get(b.projectId) || 0) ||
          a.createdAt.localeCompare(b.createdAt),
      );
    // Sessions whose next turn has no model yet keep their order until
    // the worker's catalog or Settings supplies one.
    const awaitingModel = new Set<string>();
    for (let e of queue) {
      let s = store.require("sessions", e.sessionId);
      const resolved = deps.models.resolveModel(
        e.kind === "review" && !e.model.trim() ? deps.models.reviewModel(s) : e,
        e.kind,
      );
      if (awaitingModel.has(s.id) || !resolved.model.trim()) {
        awaitingModel.add(s.id);
        continue;
      }
      if (
        s.writer ||
        s.activeExecutionId ||
        // A turn starts once the owner's environment operation has finished.
        deps.operations.open(s.id) ||
        deps.operations.isConfiguring(s.id) ||
        !startsTurns(store, s)
      )
        continue;
      // A step starts only while its delivery waits for it. Pre-merge tests
      // queued behind a turn that changed the code since its review have
      // nothing left to test: that turn stopped their delivery. Those of a
      // main merge that lost its turn to land, such as one resumed after
      // another took it, wait for the next one: the delivery is ready again.
      const target = e.deliveryId
        ? store.require("deliveries", e.deliveryId)
        : undefined;
      const superseded = !!target && !awaitsStep(target, e.kind);
      const lostTurn =
        !superseded &&
        e.kind === "test" &&
        target?.mode === "merge_main" &&
        !target.landing;
      if (superseded || lostTurn) {
        store.put("executions", {
          ...e,
          status: "failed",
          error: lostTurn
            ? landingLost
            : e.kind === "test"
              ? filesChangedAfterReview
              : stepSuperseded,
        });
        if (target && lostTurn) {
          const value = store.put("deliveries", { ...target, status: "ready" });
          store.event("delivery.updated", value, s.projectId, s.id);
        }
        store.put("messages", {
          ...store.require("messages", e.messageId),
          state: "complete",
        });
        if (!queue.some((x) => x.id !== e.id && x.sessionId === s.id)) {
          if (s.status === "queued")
            store.put("sessions", { ...s, status: "idle" });
          else deps.reports.wakeParent(s.id);
        }
        store.event(
          "execution.completed",
          { id: e.id, status: "failed" },
          s.projectId,
          s.id,
        );
        continue;
      }
      // A queued edit starts only while whoever asked may still edit: the
      // read-only lock, or an automation lowered or disabled since it queued.
      const orchestrating = e.kind === "turn" && e.mode === "orchestrate";
      const held =
        !e.editable && !orchestrating
          ? undefined
          : s.readOnly
            ? orchestrating
              ? "Read-only lock prevents this queued orchestration turn"
              : "Read-only lock prevents this queued edit"
            : may(
                e,
                effectiveOrigin(store, e.origin),
                orchestrating ? "start_session" : "edit",
              );
      if (held && held !== true) {
        store.put("executions", { ...e, status: "paused", error: held });
        const was = s.status;
        const askedMessage = store.get("messages", e.messageId);
        const paused = store.put("sessions", {
          ...s,
          status: "paused",
          ...deps.reports.turnMarks(s, e, askedMessage),
        });
        store.event("execution.paused", { id: e.id }, s.projectId, s.id);
        // A delivery step that never ran ends its cycle here.
        const asked = e.deliveryId
          ? store.get("deliveries", e.deliveryId)
          : undefined;
        if (asked) deps.deliveries.stopUnauthorized(asked, true);
        // When a queued turn waited behind an idle, review or question session,
        // sessionSignals won't derive a busy→paused transition on its own.
        if (was !== "queued" && was !== "working") {
          const summary = turnNotification("queued", paused);
          const cause = causeOf(e.origin);
          signals(store).emit({
            kind: "turn.needs_owner",
            ownerId: paused.ownerId,
            projectId: paused.projectId,
            sessionId: paused.id,
            dedupeKey: `turn:${e.id}:paused`,
            ...(summary && { summary }),
            facts: { status: "paused", was },
            ...(cause && { cause }),
          });
        }
        continue;
      }
      if (
        e.kind === "integration" &&
        e.deliveryId &&
        !deps.landing.mayIntegrate(e.deliveryId)
      )
        continue;
      if (e.editable) deps.deliveries.invalidate(s);
      const { harness, model, effort } = deps.models.runModel(resolved);
      if (e.kind === "review" && !e.model.trim())
        s = deps.models.persistResolvedReviewModel(s, resolved);
      e = {
        ...e,
        harness,
        model,
        effort,
        status: "running",
        attempt: e.attempt + 1,
        ...grantLease(),
        ranAt: now(),
        runOrder: nextRun(store, s.id),
        progress: "Preparing session",
      };
      store.put("executions", e);
      const asked = store.get("messages", e.messageId);
      // The job carries the claimed session so delivery checks see the agent writer.
      s = store.put("sessions", {
        ...s,
        status: "working",
        writer: "agent",
        activeExecutionId: e.id,
        ...deps.reports.turnMarks(s, e, asked),
      });
      store.event("execution.started", publicExecution(e), s.projectId, s.id);
      const p = store.require("projects", s.projectId);
      const conv = deps.conversation.conversation(e, s);
      // A retry that starts over still knows why this turn began anew.
      if (conv.freshStart && !turnOf(e).freshStart)
        e = store.put("executions", {
          ...e,
          turn: turnStateSchema.parse({
            ...turnOf(e),
            freshStart: conv.freshStart,
          }),
        });
      const messages = store.transcript(s.id, e.messageId);
      const olderMessages = messages.length
        ? store.messagesBefore(s.id, messages[0].id)
        : 0;
      const summary = store.latestArtifact(s.id, "summary");
      const ci = latestCi(store, s.id);
      return {
        // The agent is told what it may do as that stands now.
        execution: { ...e, origin: effectiveOrigin(store, e.origin) },
        session: s,
        // Project instructions are used every turn, with snippets as they are now.
        project: {
          ...p,
          instructions: withSnippets(store, p.ownerId, p.instructions),
        },
        environment: store.require("environments", s.id),
        messages,
        ...(olderMessages && { olderMessages }),
        artifacts: store.claimArtifacts(s.id, 100, 20_000, s.projectId),
        plans: store.artifactHeads(s.id, "plan", 0, 21),
        summary,
        ...(summary &&
          summaryMerged(summary, lastMerge(store, s.id)) && {
            summaryMerged: true,
          }),
        delivery: e.deliveryId
          ? store.require("deliveries", e.deliveryId)
          : undefined,
        ...(!e.deliveryId && pendingDelivery(openDelivery(store, s.id))),
        follow: deps.environment.followFor(s, "turn", e),
        ...(ci && { ci }),
        ...conv,
      };
    }
    return null;
  }

  /** The runs a provider limit paused in this session that are still its work. */
  function limitedRuns(s: Session): Execution[] {
    if (
      s.status !== "paused" ||
      ownerControls(s) ||
      s.activeExecutionId ||
      s.archivedAt ||
      store.require("projects", s.projectId).archivedAt
    )
      return [];
    // Later work supersedes a run, unless it is the delivery's current step.
    const step = deps.deliveries.interruptedDelivery(s.id);
    const last = lastFinished(store, s.id);
    return [step, last?.deliveryId ? undefined : last].filter(
      (e): e is Execution => e?.status === "paused" && !!e.retryAt,
    );
  }

  /**
   * Those that resume by themselves once their retryAt passes. Automations
   * keep a run's place for as long as this names one, so nothing else may
   * decide it.
   */
  const awaitingLimit = (s: Session) =>
    limitedRuns(s).filter(
      (e) =>
        !e.resumeHeld &&
        !(s.readOnly && (e.editable || e.mode === "orchestrate")),
    );

  /**
   * Whether what last paused this session is a provider limit it resumes from
   * by itself, so the provider's one notice tells the owner, not the pause.
   */
  const limitPaused = (s: Session) =>
    !!s.limitedRun && awaitingLimit(s).some((e) => e.id === s.limitedRun);
  /** Whether that pause is a provider limit too, but it waits for Resume. */
  const limitHeld = (s: Session) =>
    !limitPaused(s) && limitedRuns(s).some((e) => e.id === s.limitedRun);

  /**
   * The owner refilled a provider's limits: runs waiting on them are due, the
   * time they no longer wait doesn't count, and what the owner was told of the
   * limit is over, so the next one is news.
   */
  function limitReset(provider: Provider) {
    const at = now();
    for (const e of store.all("executions", {
      status: "paused",
      where: { harness: provider },
    }))
      if (e.retryAt && e.retryAt > at)
        store.put("executions", {
          ...e,
          retryAt: at,
          resetKnown: true,
          limitWaitMs: Math.max(
            0,
            limitWait(store, e) - (Date.parse(e.retryAt) - Date.parse(at)),
          ),
        });
    for (const n of store.all("limitNotices"))
      if (n.provider === provider) store.remove("limitNotices", n.id);
  }

  /**
   * Resumes runs a provider limit paused once their retryAt passes, as the
   * owner's Resume would, while their session is still paused on them.
   */
  function resumeLimited() {
    // Every due run, unbounded: a cap could fill with runs that never resume
    // and starve the others. Those held or archived are left out up front.
    const due = store.db
      .prepare(
        "SELECT data FROM records WHERE kind='executions' AND json_extract(data,'$.status')='paused' AND json_extract(data,'$.retryAt')<=? AND json_extract(data,'$.resumeHeld') IS NOT 1 AND json_extract(data,'$.sessionId') IN (SELECT id FROM records WHERE kind='sessions' AND json_extract(data,'$.status')='paused' AND json_extract(data,'$.archivedAt') IS NULL)",
      )
      .all(new Date().toISOString())
      .map((r) => JSON.parse(String(r.data)) as Execution);
    for (const e of due) {
      const s = store.require("sessions", e.sessionId);
      if (s.writer || !awaitingLimit(s).some((x) => x.id === e.id)) continue;
      deps.deliveries.reconcileDeliveries(s.id);
      if (!deps.turns.requeue(e, true)) continue;
      store.put("sessions", {
        ...store.require("sessions", s.id),
        status: "queued",
      });
      store.event(
        "session.resumed",
        { id: s.id, automatic: true },
        s.projectId,
        s.id,
      );
    }
  }

  /**
   * Work whose worker stopped renewing its lease: operations fail, a
   * publication blocks its delivery for the owner to check GitHub, and a turn
   * pauses, or, when its model already finished, resumes once by itself.
   */
  function recover() {
    deps.operations.recover();
    deps.repositoryCreations.recover();
    // A publication keeps its lease and the session writer until it reports
    // or its lease expires, even when the delivery stopped meanwhile (an
    // automation revoked mid-publication blocks it at once), so every
    // leased delivery is examined, not only ready ones.
    for (const d of store.all("deliveries", {
      status: [...openDeliveryStatuses, "blocked"],
    }))
      if (leaseExpired(d)) {
        const s = store.require("sessions", d.sessionId);
        store.put("sessions", {
          ...s,
          writer: s.writer === "delivery" ? null : s.writer,
        });
        const interrupted =
          "Delivery was interrupted; review remote state before retrying";
        if (d.status !== "ready") {
          // Already stopped: keep why, and say a push may have landed.
          const value = store.put("deliveries", {
            ...d,
            ...releasedLease,
            ...(d.status === "blocked" && {
              error: d.error ? `${d.error} ${interrupted}.` : interrupted,
            }),
          });
          store.event("delivery.updated", value, s.projectId, s.id);
          continue;
        }
        putDelivery(store, {
          ...d,
          ...releasedLease,
          status: "blocked",
          error: interrupted,
        });
        store.event("delivery.blocked", { id: d.id }, s.projectId, s.id);
      }
    for (const e of store.all("executions", { status: "running" }))
      if (leaseExpired(e)) {
        const s = store.require("sessions", e.sessionId);
        if (autoResumable(e, s)) {
          store.put("executions", {
            ...e,
            ...releasedLease,
            status: "queued",
            autoResumes: (e.autoResumes ?? 0) + 1,
            progress: "Resuming automatically after the worker stopped",
          });
          store.put("sessions", {
            ...s,
            status: "queued",
            writer: null,
            activeExecutionId: undefined,
          });
          store.event(
            "session.resumed",
            { id: s.id, automatic: true, execution: e.id },
            s.projectId,
            s.id,
          );
          continue;
        }
        store.put("executions", {
          ...e,
          ...releasedLease,
          status: "paused",
          error: "Worker lease expired; resume to reconcile saved results",
        });
        store.put("sessions", {
          ...s,
          status: "paused",
          writer: s.writer === "handoff" ? "handoff" : null,
          activeExecutionId: undefined,
        });
        // A lost worker cannot finish its streamed message. Keep its text,
        // but remove the typing/queued indicators together with its writer.
        for (const id of [e.messageId, `reply-${e.id}`]) {
          const message = store.get("messages", id);
          if (message && message.state !== "complete")
            store.put("messages", { ...message, state: "complete" });
        }
        store.event(
          "execution.paused",
          { id: e.id, reason: "Worker lease expired" },
          s.projectId,
          s.id,
        );
      }
    // Blocks the deliveries those steps belonged to, and any other delivery
    // left waiting on a step that is no longer queued or running.
    deps.deliveries.reconcileDeliveries();
    // A limited sub-session its parent awaits may no longer resume by itself
    // without any signal saying so, such as under the read-only lock. One in
    // an archived project waits with its parent until that is restored.
    for (const s of store.all("sessions", {
      status: "paused",
      projectArchived: false,
    }))
      if (s.parentId) deps.reports.wakeParent(s.id);
  }

  /**
   * A turn whose model already finished loses nothing by running again: the
   * worker continues with its saved model run or reports its saved result,
   * without asking the model. Pre-merge tests have no model run to lose: the
   * next worker stops what is left of them and runs them again, or reuses
   * their pass. It resumes once; a stop the owner asked for,
   * or one that repeats, waits.
   */
  function autoResumable(e: Execution, s: Session) {
    const turn = turnOf(e);
    return (
      (e.kind === "test" || !!(turn.provider || turn.result)) &&
      !e.interruptRequested &&
      (e.autoResumes ?? 0) < 1 &&
      s.writer !== "handoff" &&
      !(s.readOnly && (e.editable || e.mode === "orchestrate")) &&
      !s.archivedAt &&
      !store.require("projects", s.projectId).archivedAt
    );
  }

  return {
    claimWork,
    claim,
    claimTurn,
    awaitingTurn,
    awaitingLimit,
    limitReset,
    limitPaused,
    limitHeld,
    resumeLimited,
    recover,
    autoResumable,
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
