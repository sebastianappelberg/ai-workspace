import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { limitResetAt } from "../../shared/quotas.ts";
import { settleVerdict } from "../../shared/review.ts";
import {
  baseBranch,
  type Delivery,
  type Execution,
  type Message,
  type Session,
} from "../../shared/types.ts";
import { addUsage } from "../../shared/usage.ts";
import { effectiveOrigin, may } from "../authority.ts";
import {
  afterReviewFixStep,
  afterStep,
  automaticRetry,
  stepStatus,
} from "../delivery-machine.ts";
import { releasedLease, renewLease } from "../leases.ts";
import { turnStateSchema, type TurnState } from "../protocol.ts";
import { entity, now, type Store } from "../store.ts";
import type { Artifacts } from "./artifacts.ts";
import type { Deliveries } from "./deliveries.ts";
import type { EnvironmentDomain } from "./environment.ts";
import {
  ACTIVITY_LIMIT,
  holdLimited,
  lastFinished,
  lastStep,
  leased,
  limitWait,
  pauseRetryAt,
  publicExecution,
  putDelivery,
  redactParts,
  redactReview,
  replyGeneration,
  replyLimit,
  retryIntent,
  systemMessage,
  turnOf,
} from "./helpers.ts";
import type { Landing } from "./landing.ts";
import type { Models } from "./models.ts";
import type { Reports } from "./reports.ts";
import type { Sessions } from "./sessions.ts";
import type { ActivityInput, CompleteResult } from "./types.ts";
import type { WorkerStatus } from "./worker-status.ts";

export interface TurnsDeps {
  worker: Pick<WorkerStatus, "announceWorker">;
  models: Pick<
    Models,
    "supported" | "resolveModel" | "reviewModel" | "persistResolvedReviewModel"
  >;
  artifacts: Pick<Artifacts, "systemArtifact">;
  environment: Pick<EnvironmentDomain, "markDefinition">;
  sessions: Pick<
    Sessions,
    "session" | "ensureContinuable" | "touch" | "archive" | "archiveSelfBlocker"
  >;
  reports: Pick<Reports, "awaitedTurn" | "turnMarks" | "wakeParent">;
  landing: Pick<Landing, "land" | "behind" | "catchUp">;
  deliveries: Pick<
    Deliveries,
    | "reconcileDeliveries"
    | "interruptedDelivery"
    | "authorized"
    | "stopUnauthorized"
    | "reusableReview"
    | "mayRetryByItself"
    | "resumable"
    | "preMergeTests"
    | "mergeAutomatically"
  >;
}

export interface TurnsHost {
  recover(): void;
}

export function createTurns(store: Store, deps: TurnsDeps, host: TurnsHost) {
  function enqueue(
    s: Session,
    m: Message,
    kind: Execution["kind"],
    delivery?: Delivery,
    parent?: Execution,
    reviewAndFix = false,
  ) {
    const model = deps.models.resolveModel(
      kind === "review" ? deps.models.reviewModel(s) : s.model,
      kind,
    );
    if (kind === "review") s = deps.models.persistResolvedReviewModel(s, model);
    const editable =
      !s.readOnly &&
      !s.orchestrate &&
      (kind === "repair" || kind === "integration" || m.intent === "edit");
    const mode =
      kind !== "turn"
        ? undefined
        : editable
          ? "build"
          : s.orchestrate && m.mode === "orchestrate"
            ? "orchestrate"
            : "plan";
    const execution = store.put("executions", {
      ...entity(),
      projectId: s.projectId,
      sessionId: s.id,
      messageId: m.id,
      ...model,
      status: "queued",
      kind,
      editable,
      ...(mode && { mode }),
      deliveryId: delivery?.id,
      parentExecutionId: parent?.id,
      limitWaitMs: parent?.limitWaitMs,
      origin:
        m.origin ??
        (m.role === "system"
          ? (parent?.origin ?? delivery?.origin)
          : undefined),
      reviewAndFix,
      attempt: 0,
      progress: "Waiting to start",
    });
    if (
      !s.activeExecutionId &&
      s.writer !== "owner" &&
      s.writer !== "handoff"
    ) {
      // The first queued turn runs next; later ones wait behind it.
      if (s.status !== "queued")
        Object.assign(s, deps.reports.turnMarks(s, execution, m));
      s.status = "queued";
      store.put("sessions", s);
    }
    store.event(
      "execution.queued",
      publicExecution(execution),
      s.projectId,
      s.id,
    );
    return execution;
  }

  /** `automatic` when nobody asked: the waits for its limits keep adding up. */
  function requeue(e: Execution, automatic = false) {
    const d = e.deliveryId
      ? store.require("deliveries", e.deliveryId)
      : undefined;
    // A delivery that has since been retried, published, merged or closed must
    // not replay this older execution, nor may a step its retry superseded.
    if (
      d &&
      (d.status !== "blocked" ||
        lastStep(store, d)?.id !== e.id ||
        !deps.deliveries.resumable(d, e))
    )
      return false;
    // A run paused by a provider limit follows the session's model configured
    // since, so switching models in the session moves it off that provider.
    const session = store.require("sessions", e.sessionId);
    const configured =
      e.status === "paused" && e.retryAt
        ? deps.models.resolveModel(
            e.kind === "review"
              ? deps.models.reviewModel(session)
              : session.model,
            e.kind,
          )
        : undefined;
    if (e.kind === "review" && configured)
      deps.models.persistResolvedReviewModel(session, configured);
    const switched =
      configured &&
      (configured.model.trim()
        ? configured.harness !== e.harness || configured.model !== e.model
        : e.kind === "review" && configured.harness !== e.harness)
        ? configured
        : undefined;
    store.put("executions", {
      ...e,
      ...(switched && {
        harness: switched.harness,
        model: switched.model,
        effort: switched.effort,
        actualModel: undefined,
      }),
      status: "queued",
      interruptRequested: false,
      error: undefined,
      retryAt: undefined,
      resetKnown: undefined,
      resumeHeld: undefined,
      limitWaitMs: automatic ? limitWait(store, e) : undefined,
      leaseToken: undefined,
      leaseExpiresAt: undefined,
    });
    if (d) {
      const value = store.put("deliveries", {
        ...d,
        status: stepStatus[e.kind === "turn" ? "repair" : e.kind],
        error: undefined,
      });
      store.event("delivery.updated", value, d.projectId, d.sessionId);
    }
    return true;
  }

  /** Saves what a running turn has done so far, merged into what it saved before. */
  function saveTurn(id: string, token: string, turn: TurnState) {
    return store.transaction(() => {
      const e = leased(store, id, token);
      // A saved result's verdict is stored as `complete` stores it: redacted.
      if (turn.result?.review)
        turn = {
          ...turn,
          // Within the bounds the saved state is checked against.
          result: {
            ...turn.result,
            review: redactReview(turn.result.review, true),
          },
        };
      const merged: TurnState = { ...turnOf(e), ...turn };
      if (merged.archiveSelf === false) delete merged.archiveSelf;
      store.put("executions", {
        ...e,
        turn: turnStateSchema.parse(merged),
      });
      // An agent's definition attempt tunes the session unless it is the project's.
      const last = turn.attempts?.at(-1);
      if (last && e.editable)
        deps.environment.markDefinition(
          store.require("sessions", e.sessionId),
          last.definition,
          "agent",
        );
      return { ok: true as const };
    });
  }

  /** Schedules or cancels self-archiving for an execution's turn state. */
  function setArchiveSelf(executionId: string, archiveSelf: boolean) {
    const e = store.require("executions", executionId);
    const current = turnOf(e);
    const next = archiveSelf || undefined;
    if (current.archiveSelf === next) return;
    store.put("executions", {
      ...e,
      turn: turnStateSchema.parse({ ...current, archiveSelf: next }),
    });
  }

  function heartbeat(
    id: string,
    token: string,
    progress?: string,
    reply?: string,
    activity: ActivityInput[] = [],
  ) {
    // Renewing the worker's liveness may revive one clients saw offline.
    return deps.worker.announceWorker(() => {
      const e = { ...leased(store, id, token), ...renewLease(), ranAt: now() };
      if (progress) e.progress = redact(progress).slice(-2000);
      // Entries are numbered from zero so readers can page with the count they hold.
      for (const a of activity) {
        const seq = e.activityCount ?? 0;
        if (seq >= ACTIVITY_LIMIT) break;
        store.put("activity", {
          ...entity(),
          projectId: e.projectId,
          sessionId: e.sessionId,
          executionId: e.id,
          seq,
          attempt: e.attempt,
          kind: a.kind,
          title: redact(a.title).slice(0, 500),
          ...(a.detail ? { detail: redact(a.detail).slice(0, 50_000) } : {}),
        });
        e.activityCount = seq + 1;
      }
      store.put("executions", e);
      const worker = store.get("meta", "worker:status");
      if (worker) {
        const value = JSON.parse(worker.value);
        store.put("meta", {
          ...worker,
          value: JSON.stringify({ ...value, seenAt: now() }),
        });
      }
      let replyLength: number | undefined;
      if (reply !== undefined) {
        const mid = `reply-${e.id}`;
        const old = store.get("messages", mid);
        const content = redact(reply).slice(-replyLimit);
        replyLength = content.length;
        store.put("messages", {
          ...(old ?? entity(mid)),
          projectId: e.projectId,
          sessionId: e.sessionId,
          role: "assistant",
          content,
          replyGeneration: replyGeneration(old, content),
          attachments: [],
          executionId: e.id,
          state: "streaming",
          intent: "discuss",
        });
      }
      if (progress || reply !== undefined || activity.length)
        store.event(
          "execution.progress",
          { id: e.id, progress: e.progress, replyLength },
          e.projectId,
          e.sessionId,
        );
      return { interrupt: !!e.interruptRequested };
    });
  }

  function complete(id: string, token: string, result: CompleteResult) {
    return store.transaction(() => {
      const e = leased(store, id, token),
        s = store.require("sessions", e.sessionId);
      // The owner's stop wins over a test result that was on its way: a pass
      // would publish. The worker keeps the pass, so Resume can reuse it.
      if (e.kind === "test" && e.interruptRequested)
        result = {
          status: "paused",
          output: "",
          error: "Pre-merge checks were stopped",
        };
      // Every text in the verdict is redacted; its shape stays as it was.
      if (result.review) result.review = redactReview(result.review);
      // Only a review has a verdict, and the application derives its result
      // again, a delivery's against its earlier rounds: one without rated
      // items, or a re-review that doesn't account for the last round's
      // blockers, is incomplete, records no round and stops without a repair.
      const settled =
        result.review && e.kind === "review"
          ? settleVerdict(
              result.review,
              e.deliveryId
                ? store.require("deliveries", e.deliveryId).rounds
                : [],
            )
          : undefined;
      const incomplete =
        settled && "incomplete" in settled ? settled.incomplete : undefined;
      const verdict =
        settled && !("incomplete" in settled) ? settled : undefined;
      // The base a review judged: a main merge's is the main it integrated.
      const delivery = e.deliveryId
        ? store.get("deliveries", e.deliveryId)
        : undefined;
      const judgedBase =
        delivery?.mode === "merge_main"
          ? delivery.mainRevision
          : store.require("environments", s.id).baseRevision;
      const limited = result.status === "paused" && !!result.retryAt;
      const quotaReset =
        limited && limitResetAt(store.get("quotas", e.harness), e);
      const retryAt = limited
        ? pauseRetryAt(
            { retryAt: result.retryAt!, resetAt: result.resetAt },
            quotaReset || undefined,
          )
        : undefined;
      store.put("executions", {
        ...e,
        status: result.status,
        ranAt: now(),
        actualModel: result.actualModel,
        usage: addUsage(e.usage, result.usage),
        context: result.context
          ? {
              ...result.context,
              sections:
                result.context.sections && redactParts(result.context.sections),
              largest:
                result.context.largest && redactParts(result.context.largest),
              conversation: result.context.conversation && {
                ...result.context.conversation,
                largest: redactParts(result.context.conversation.largest),
              },
            }
          : e.context,
        error: redact(result.error || "").slice(-5000) || undefined,
        question: result.question || undefined,
        ...releasedLease,
        retryAt,
        resetKnown:
          (limited && (retryAt === result.resetAt || retryAt === quotaReset)) ||
          undefined,
        ...(retryAt && {
          limitWaitMs:
            (e.limitWaitMs ?? 0) +
            Math.max(0, Date.parse(retryAt) - Date.now()),
          // Stopped while the limit was on its way; manual control only waits.
          ...(e.interruptRequested &&
            s.writer !== "handoff" && { resumeHeld: true }),
        }),
      });
      const prior = store.get("messages", `reply-${id}`);
      const content = redact(
        result.status !== "succeeded" &&
          (!result.output.trim() || result.output === result.error)
          ? prior?.content ||
              result.output ||
              result.error ||
              "Agent stopped before completing its response"
          : result.output,
      ).slice(-replyLimit);
      const m = store.put("messages", {
        ...(prior ?? entity(`reply-${id}`)),
        projectId: s.projectId,
        sessionId: s.id,
        role: "assistant",
        content,
        replyGeneration: replyGeneration(prior, content),
        attachments: [],
        state: "complete",
        executionId: id,
        intent: "discuss",
      });
      store.put("messages", {
        ...store.require("messages", e.messageId),
        state: "complete",
      });
      s.activeExecutionId = undefined;
      s.writer = s.writer === "handoff" ? "handoff" : null;
      s.limitedRun = limited ? id : undefined;
      // The parent may have started awaiting this turn while it ran.
      s.toParent = deps.reports.awaitedTurn(
        s,
        e,
        store.get("messages", e.messageId),
      );
      s.status =
        result.status === "succeeded"
          ? result.question
            ? "question"
            : "idle"
          : result.status === "paused"
            ? "paused"
            : // Validation the agent could not fix in its turn asks the owner.
              result.question
              ? "question"
              : "blocked";
      if (result.revision) {
        const env = store.require("environments", s.id);
        store.put("environments", {
          ...env,
          revision: result.revision,
          lastUsedAt: now(),
        });
      }
      const reviewArtifact =
        e.kind === "review" && result.status === "succeeded"
          ? deps.artifacts.systemArtifact(s, "review", {
              kind: "review",
              name: "Independent review",
              // The verdict the host accepted: an incomplete one is
              // kept for the owner but never reads back as passing, so it
              // can't be reused (`reusableReview`).
              content: JSON.stringify(
                incomplete
                  ? {
                      passed: false,
                      findings: [`Incomplete review: ${incomplete}`],
                      rejected: result.review,
                    }
                  : (verdict ?? {
                      passed: false,
                      findings: [
                        "Reviewer did not return a structured verdict",
                      ],
                    }),
              ),
              mime: "application/json",
              revision: result.revision,
              ...(judgedBase && { baseRevision: judgedBase }),
              executionId: id,
            })
          : undefined;
      if (reviewArtifact) s.status = "review";
      store.put("sessions", s);
      const step = {
        executionId: id,
        kind: e.kind,
        status: result.status,
        error: result.error,
        question: result.question,
        revision: result.revision,
        review: verdict,
        ...(incomplete && { incomplete }),
        ...(reviewArtifact && { artifactVersion: reviewArtifact.id }),
        baseRevision: judgedBase,
        ...(result.tests && {
          tests: {
            ...result.tests,
            failure: result.tests.failure && redact(result.tests.failure),
          },
        }),
        mainRevision: result.mainRevision,
        conflictPaths: result.conflictPaths,
        reusableReview: deps.deliveries.reusableReview(
          s,
          result.reusedReviewId,
          delivery,
          result.reviewCarried,
        ),
        ...(e.kind === "repair" &&
          store.require("environments", s.id).upstream?.status ===
            "conflicted" && {
            updateConflicts: store.require("environments", s.id).upstream
              ?.conflictPaths ?? ["(unknown)"],
          }),
      };
      const asked = e.deliveryId
        ? store.require("deliveries", e.deliveryId)
        : undefined;
      if (asked && !deps.deliveries.authorized(asked, s))
        // Whoever asked may no longer deliver: the cycle stops here.
        deps.deliveries.stopUnauthorized(asked, true);
      else if (asked) {
        const behind =
          e.kind === "integration" &&
          deps.landing.behind(asked, step.mainRevision);
        const after = afterStep(
          // Without its turn, it can't go on to tests.
          behind ? { ...asked, landing: undefined } : asked,
          step,
          s.title,
          deps.deliveries.preMergeTests(s.id),
        );
        const again = behind && deps.landing.catchUp(after.delivery);
        const t = again ? { delivery: again } : after;
        if (after.question) store.put("sessions", { ...s, status: "question" });
        if (t.next)
          enqueue(
            s,
            systemMessage(store, s, t.next.content, t.next.intent),
            t.next.kind,
            t.delivery,
            e,
          );
        const retry = deps.deliveries.mayRetryByItself(s, e, t.delivery)
          ? automaticRetry(
              t.delivery,
              step,
              baseBranch(store.require("projects", s.projectId), s, t.delivery),
            )
          : undefined;
        if (retry)
          // Queueing moves a session a failed step blocked back to queued,
          // in the transaction whose outcome would have alerted the owner.
          enqueue(
            s,
            systemMessage(store, s, retry.content, retryIntent[retry.kind]),
            retry.kind,
            retry.delivery,
            e,
          );
        const delivery = retry?.delivery ?? t.delivery;
        putDelivery(store, delivery);
        store.event("delivery.updated", delivery, s.projectId, s.id);
        // With nobody ahead it goes on now, not at the worker's next pass.
        if (delivery.status === "ready" && delivery.mode === "merge_main")
          deps.landing.land(delivery.id);
      } else if (e.reviewAndFix) {
        const next = afterReviewFixStep(step);
        // Repairs continue only while whoever asked may still review and fix.
        if (
          next &&
          !s.orchestrate &&
          may(undefined, effectiveOrigin(store, e.origin), {
            deliver: "review_fix",
          }) === true
        )
          enqueue(
            s,
            systemMessage(store, s, next.content, next.intent),
            next.kind,
            undefined,
            e,
            next.kind === "repair",
          );
      }
      if (result.status === "succeeded" && !result.question)
        deps.deliveries.mergeAutomatically(s, e, !!result.differs);
      store.event("message.completed", m, s.projectId, s.id);
      store.event(
        "execution.completed",
        { id, status: result.status },
        s.projectId,
        s.id,
      );
      if (
        result.status === "succeeded" &&
        !result.question &&
        !e.interruptRequested &&
        e.kind === "turn" &&
        e.mode === "orchestrate" &&
        turnOf(e).archiveSelf
      ) {
        store.settle();
        const current = store.require("sessions", s.id);
        if (
          current.orchestrate &&
          current.status === "idle" &&
          !current.readOnly &&
          !current.archivedAt &&
          !current.activeExecutionId &&
          !current.writer &&
          may(undefined, effectiveOrigin(store, e.origin), "start_session") ===
            true &&
          !deps.sessions.archiveSelfBlocker(current)
        )
          deps.sessions.archive(current.id, current.ownerId, true);
      }
      return { ok: true };
    });
  }

  function interrupt(id: string, owner: string, handoff = false) {
    return store.transaction(() => {
      const s = deps.sessions.session(id, owner);
      ensure(
        s.writer !== "delivery",
        "Delivery holds the session writer; wait for publication to finish",
        409,
      );
      if (s.activeExecutionId) {
        const e = store.require("executions", s.activeExecutionId);
        store.put("executions", { ...e, interruptRequested: true });
      }
      s.status = "paused";
      s.stopped = true;
      // Stopping a session also stops the reports and the await it asked
      // for: its sub-sessions then speak for themselves.
      s.followUpsCancelledAt = now();
      s.awaiting = undefined;
      if (handoff) {
        const latest = store.recent("executions", s.id, 1).at(-1);
        s.handoffExecutionId ??=
          s.activeExecutionId ??
          (latest?.status === "paused" ? latest.id : undefined);
        s.writer = "handoff";
      } else holdLimited(store, s.id);
      deps.sessions.touch(s);
      deps.reports.wakeParent(s.id);
      store.event("session.pausing", { id, handoff }, s.projectId, id);
      return s;
    });
  }

  /** `models` replaces the session's saved ones, which a limited run follows. */
  function resume(
    id: string,
    owner: string,
    models: Partial<Pick<Session, "model" | "reviewModel">> = {},
  ) {
    return store.transaction(() => {
      // Authenticate before recovery, then reload the session whose expired
      // execution may have been paused. Resume also works before the next tick.
      deps.sessions.session(id, owner);
      host.recover();
      const s = deps.sessions.session(id, owner);
      deps.sessions.ensureContinuable(s);
      ensure(
        !s.activeExecutionId && !s.writer,
        "Release manual control before resuming",
        409,
      );
      if (models.model || models.reviewModel)
        store.put("sessions", {
          ...s,
          ...(models.model && { model: deps.models.supported(models.model) }),
          ...(models.reviewModel && {
            reviewModel: deps.models.supported(models.reviewModel),
          }),
        });
      deps.deliveries.reconcileDeliveries(id);
      // Only the most recently finished execution may resume; later successful work supersedes older failures.
      const latest = lastFinished(store, id);
      if (latest && (latest.status === "paused" || latest.status === "failed"))
        requeue(latest);
      // An interrupted delivery step is still requested work: ordinary turns
      // since then don't supersede it, so Resume continues the delivery.
      const interrupted = deps.deliveries.interruptedDelivery(id);
      if (interrupted) requeue(interrupted);
      const current = store.require("sessions", id);
      current.status = store.list("executions", {
        sessionId: id,
        status: "queued",
        limit: 1,
      }).length
        ? "queued"
        : "idle";
      deps.sessions.touch(current);
      store.event("session.resumed", { id }, current.projectId, id);
      return current;
    });
  }

  function releaseControl(id: string, owner: string) {
    return store.transaction(() => {
      const s = deps.sessions.session(id, owner);
      ensure(
        (s.writer === "owner" || s.writer === "handoff") &&
          !s.activeExecutionId,
        "Wait for the agent to stop before releasing control",
        409,
      );
      const interrupted =
        s.handoffExecutionId && store.get("executions", s.handoffExecutionId);
      let superseded = false;
      if (
        interrupted &&
        interrupted.sessionId === id &&
        interrupted.status === "paused" &&
        !(s.readOnly && interrupted.editable) &&
        !(interrupted.retryAt && Date.parse(interrupted.retryAt) > Date.now())
      )
        superseded = !requeue(interrupted);
      const queued = store.list("executions", {
        sessionId: id,
        status: "queued",
        limit: 1,
      }).length;
      const current = store.require("sessions", id);
      const value = store.put("sessions", {
        ...current,
        writer: null,
        handoffExecutionId: undefined,
        status: queued
          ? "queued"
          : interrupted && interrupted.status === "paused" && !superseded
            ? "paused"
            : "idle",
      });
      deps.sessions.touch(value);
      store.event("control.released", { id }, s.projectId, id);
      return value;
    });
  }

  return {
    enqueue,
    requeue,
    saveTurn,
    setArchiveSelf,
    heartbeat,
    complete,
    interrupt,
    resume,
    releaseControl,
  };
}

export type Turns = ReturnType<typeof createTurns>;
