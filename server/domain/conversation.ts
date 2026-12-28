import type { Execution, Job, Session } from "../../shared/types.ts";
import { freshReason, fullContext } from "../fresh-start.ts";
import type { SessionRetention } from "../protocol.ts";
import type { Store } from "../store.ts";
import { lastFinished, lastMerge, lastRan, turnOf } from "./helpers.ts";
import type { Sessions } from "./sessions.ts";

export function createConversation(
  store: Store,
  sessions: Pick<Sessions, "inWorkspace">,
) {
  /**
   * How a turn's native conversation starts: a retry resumes its own; a new
   * turn resumes the session's latest conversation on the same provider, with
   * the messages and artifacts that conversation was already given, unless
   * `freshReason` starts a new one. Reviews always start fresh, a repair does
   * when the conversation it would resume reached `fullContext`, and a
   * conversation once abandoned is never resumed again. A new conversation in
   * a session with earlier turns says why, so its agent knows to rebuild from
   * the session's durable state. The rules hold no state of their own, so a
   * fresh turn that dies before saving its identity decides fresh again.
   */
  function conversation(
    e: Execution,
    s: Session,
  ): Pick<Job, "continuation" | "freshStart"> {
    if (e.kind === "review" || e.kind === "test") return {};
    const self = turnOf(e);
    // Most recently run first: a resumed older turn continued its conversation.
    const history = store
      .list("executions", { sessionId: e.sessionId, newest: true, limit: 500 })
      .map((x) => ({
        execution: x,
        turn: turnOf(x),
        ranAt: lastRan(store, x),
      }))
      .sort((a, b) => b.ranAt.localeCompare(a.ranAt));
    const abandoned = new Set(
      history
        .filter(({ turn }) => turn.abandoned?.harness === e.harness)
        .map(({ turn }) => turn.abandoned!.id),
    );
    const retry = e.attempt > 1;
    const started = (x: { execution: Execution }) =>
      x.execution.id !== e.id &&
      x.execution.kind !== "review" &&
      x.execution.kind !== "test" &&
      x.execution.attempt > 0;
    // Why there is nothing to resume, when the session has run before.
    const none = (): Pick<Job, "freshStart"> => {
      if (self.freshStart) return { freshStart: self.freshStart };
      if (e.kind !== "turn" || !history.some(started)) return {};
      return {
        freshStart: {
          reason: history.some(
            (x) => started(x) && x.execution.harness !== e.harness,
          )
            ? "provider"
            : "recovered",
        },
      };
    };
    for (const [index, { execution, turn, ranAt }] of history.entries()) {
      if (retry !== (execution.id === e.id)) continue;
      if (execution.kind === "review" || turn.native?.harness !== e.harness)
        continue;
      if (abandoned.has(turn.native.id)) return none();
      const nativeId = turn.native.id;
      const size = history.find(
        (x) => x.turn.native?.id === nativeId && x.execution.usage,
      )?.execution.usage;
      const contextTokens = size?.closing ?? size?.peakContext ?? 0;
      // A repair needs the findings and the change, not the whole session:
      // above the size a fresh rebuild costs, it starts from those instead.
      if (!retry && e.kind === "repair" && contextTokens >= fullContext)
        return { freshStart: { reason: "repair" } };
      if (!retry && e.kind === "turn") {
        const merge = lastMerge(store, s.id);
        const reason = freshReason({
          harness: e.harness,
          editable: e.editable,
          workspace: sessions.inWorkspace(s),
          mergedAt: merge?.mergedAt,
          lastRunAt: ranAt,
          lastRunEditable: execution.editable,
          contextTokens,
          otherProviderSince: history
            .slice(0, index)
            .some(
              (x) =>
                started(x) &&
                !!x.turn.native &&
                x.turn.native.harness !== e.harness,
            ),
          now: Date.now(),
        });
        if (reason)
          return {
            freshStart: {
              reason,
              ...(reason === "merged" &&
                merge?.revision && { revision: merge.revision }),
            },
          };
      }
      return {
        continuation: {
          nativeId,
          // A retry rebuilds the full context; a new turn adds only what is new.
          ...(!retry && turn.context && { history: turn.context }),
        },
      };
    }
    return none();
  }

  /**
   * What the worker may release of a session's files: whether it is archived, the named executions'
   * kind, status and last change, and the native conversations a turn may
   * still resume. That is each provider's latest conversation, which a new
   * turn continues, and those of executions that may still run again: queued,
   * running or paused ones and the latest to have started, which Resume
   * retries.
   */
  function retention(
    sessionId: string,
    executionIds: string[],
  ): SessionRetention {
    const session = store.require("sessions", sessionId);
    const archived = !!(
      session.archivedAt ||
      store.require("projects", session.projectId).archivedAt
    );
    const executions = [...new Set(executionIds)].flatMap((id) => {
      const e = store.get("executions", id);
      return e?.sessionId === sessionId
        ? [{ id, kind: e.kind, status: e.status, changedAt: e.updatedAt }]
        : [];
    });
    const latest = lastFinished(store, sessionId);
    const kept = new Map<string, SessionRetention["conversations"][number]>();
    const newest = new Set<string>();
    for (const { execution: e, native } of store
      .list("executions", { sessionId, newest: true, limit: 500 })
      .filter((e) => e.kind !== "review")
      .map((e) => ({
        execution: e,
        native: turnOf(e).native,
        ranAt: lastRan(store, e),
      }))
      .sort((a, b) => b.ranAt.localeCompare(a.ranAt))) {
      if (!native) continue;
      if (
        !newest.has(native.harness) ||
        ["queued", "running", "paused"].includes(e.status) ||
        e.id === latest?.id
      )
        kept.set(`${native.harness}:${native.id}`, native);
      newest.add(native.harness);
    }
    return { archived, executions, conversations: [...kept.values()] };
  }

  return { conversation, retention };
}

export type Conversation = ReturnType<typeof createConversation>;
