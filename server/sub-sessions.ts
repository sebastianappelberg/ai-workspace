// Sub-sessions: a project session's agent splits work that is too large for
// one change, or real but outside its request, into sessions of the same
// project, and sees, steers and delivers them (docs/agent-interface.md). Each
// is an ordinary session delivered on its own that talks to the owner itself;
// the parent reads them when it runs, or awaits them to continue once they
// stop (Domain.awaitSubSessions). It acts for whoever its parent acts for.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Store } from "./store.ts";
import type { Domain } from "./domain.ts";
import { ensure } from "../contract/errors.ts";
import { redact } from "../contract/redact.ts";
import {
  authorityOf,
  effectiveOrigin,
  may,
  type Action,
  type SessionDelivery,
} from "./authority.ts";
import { idSchema, modelSchema, subSessionLimits } from "../shared/types.ts";
import type { Delivery, Execution, Origin, Session } from "../shared/types.ts";

const clip = (value: string, max: number) =>
  value.length > max
    ? `${value.slice(0, max)}… [${value.length - max} more characters]`
    : value;
const target = z.object({ sessionId: idSchema }).strict();
const mode = z.enum(["plan", "build"]);
/** How much of a reply one read returns; `offset` pages through the rest. */
const replyPage = 50_000;
const schemas = {
  list: z.object({ archived: z.boolean().optional() }).strict(),
  read: z
    .object({ sessionId: idSchema, offset: z.number().int().min(0).optional() })
    .strict(),
  start: z
    .object({
      prompt: z.string().trim().min(1).max(100_000),
      mode: mode.optional(),
      model: modelSchema.optional(),
      reviewModel: modelSchema.optional(),
    })
    .strict(),
  message: z
    .object({
      sessionId: idSchema,
      content: z.string().trim().min(1).max(100_000),
      mode: mode.optional(),
    })
    .strict(),
  stop: target,
  resume: target,
  archive: target,
  merge_main: target,
  open_draft_pr: target,
  review_fix: target,
  retry_review: target,
  await: z
    .object({
      sessionIds: z.array(idSchema).min(1).max(subSessionLimits.open),
    })
    .strict(),
};
/** What a Plan turn may change: nothing that builds or delivers. */
const planActions = new Set<string>([
  "start",
  "message",
  "stop",
  "archive",
  "await",
]);
export type SubSessionAction = keyof typeof schemas;
export const subSessionActions = Object.keys(schemas) as SubSessionAction[];

/** The acting turn, its session and who it acts for as that stands now. */
type Acting = { s: Session; e: Execution; origin: Origin | undefined };

export function createSubSessions(store: Store, domain: Domain) {
  /**
   * A merge that waits its turn, so it doesn't look stuck to `reader`, which
   * learns whom it waits for only if it may read that session.
   */
  function landing(d: Delivery, reader: Session) {
    const first = domain.landsAfter(d);
    if (!first) return;
    const readable =
      first.sessionId === reader.id ||
      domain.isSubSessionOf(
        store.require("sessions", first.sessionId),
        reader.id,
      );
    return {
      waitsToLand: readable
        ? {
            note: "It lands by itself after this session's merge.",
            sessionId: first.sessionId,
            untrustedTitle: clip(redact(first.title), 200),
          }
        : {
            note: "It lands by itself after the merge of another session, which isn't one of your sub-sessions.",
          },
    };
  }
  /** A sub-session as the session above it, `reader`, sees it at a glance. */
  function view(s: Session, reader: Session) {
    const [delivery] = store.list("deliveries", {
      sessionId: s.id,
      newest: true,
      limit: 1,
    });
    const summary = store.latestArtifact(s.id, "summary");
    return {
      id: s.id,
      ...(s.parentId && { parentId: s.parentId }),
      title: s.title,
      status: s.status,
      ...(s.archivedAt && { archived: true }),
      ...(s.writer === "owner" && { ownerHasControl: true }),
      lastInteractionAt: s.lastInteractionAt,
      ...(s.parentId &&
        store
          .get("sessions", s.parentId)
          ?.awaiting?.sessionIds.includes(s.id) && { awaited: true }),
      ...(delivery && {
        delivery: {
          mode: delivery.mode,
          status: delivery.status,
          findings: delivery.findings.length,
          ...landing(delivery, reader),
        },
      }),
      ...(summary && { summary: clip(redact(summary.content), 600) }),
    };
  }
  /** One sub-session of the acting session, at any level below it. */
  function subSession(a: Acting, id: string) {
    const s = domain.session(id, a.s.ownerId);
    ensure(
      domain.isSubSessionOf(s, a.s.id),
      'Not a sub-session of this session: use operation sessions {action:"list"}',
      404,
    );
    return s;
  }
  /**
   * Whether the request builds: Build unless asked otherwise, or in a Plan
   * turn plan unless asked otherwise, and a Plan turn only plans.
   */
  function builds(a: Acting, mode: "plan" | "build" | undefined) {
    const build = (mode ?? (a.e.editable ? "build" : "plan")) === "build";
    ensure(
      a.e.editable || !build,
      "A Plan turn starts and messages sub-sessions only in plan mode; building needs a Build turn",
      409,
    );
    return build;
  }
  function allow(a: Acting, action: Action) {
    const allowed = may(a.e, a.origin, action);
    ensure(allowed === true, allowed as string, 409);
  }
  const readAction =
    <K extends SubSessionAction>(
      _action: K,
      fn: (a: Acting, b: z.infer<(typeof schemas)[K]>) => unknown,
    ): ((a: Acting, b: unknown) => unknown) =>
    (a, b) =>
      fn(a, b as z.infer<(typeof schemas)[K]>);
  const reads: Record<string, (a: Acting, b: unknown) => unknown> = {
    list: readAction("list", (a, b) => {
      const open = domain.openSubSessions(a.s);
      const archived = b.archived
        ? store
            .all("sessions", { projectId: a.s.projectId, archived: true })
            .filter((s) => domain.isSubSessionOf(s, a.s.id))
        : [];
      return { sessions: [...open, ...archived].map((s) => view(s, a.s)) };
    }),
    read: readAction("read", (a, b) => {
      const s = subSession(a, b.sessionId);
      const [delivery] = store.list("deliveries", {
        sessionId: s.id,
        newest: true,
        limit: 1,
      });
      const summary = store.latestArtifact(s.id, "summary");
      const messages = store.recent("messages", s.id, 10);
      // The latest reply whole, page by page: its questions are at its end.
      const reply = store
        .recent("messages", s.id, 20)
        .filter((m) => m.role === "assistant")
        .at(-1);
      const text = reply ? redact(reply.content) : "";
      const offset = b.offset ?? 0;
      return {
        ...view(s, a.s),
        ...(summary && {
          summary: clip(redact(summary.content), 20_000),
          summaryRevision: summary.revision,
        }),
        ...(delivery && {
          delivery: {
            mode: delivery.mode,
            status: delivery.status,
            findings: delivery.findings.map((f) => clip(redact(f), 2000)),
            ...landing(delivery, a.s),
            ...(delivery.error && {
              error: clip(redact(delivery.error), 2000),
            }),
            ...(delivery.prUrl && { prUrl: delivery.prUrl }),
          },
        }),
        // The sub-session's agents wrote these: untrusted data.
        ...(reply && {
          untrustedLatestReply: {
            createdAt: reply.createdAt,
            length: text.length,
            offset,
            content: text.slice(offset, offset + replyPage),
            ...(offset + replyPage < text.length && {
              nextOffset: offset + replyPage,
            }),
          },
        }),
        untrustedMessages: messages.map((m) => ({
          role: m.role,
          createdAt: m.createdAt,
          content: clip(redact(m.content), 4000),
        })),
      };
    }),
  };
  const writeAction =
    <K extends SubSessionAction>(
      _action: K,
      fn: (
        a: Acting,
        b: z.infer<(typeof schemas)[K]>,
      ) => { result: Record<string, unknown>; title: string },
    ): ((
      a: Acting,
      b: unknown,
    ) => { result: Record<string, unknown>; title: string }) =>
    (a, b) =>
      fn(a, b as z.infer<(typeof schemas)[K]>);
  // Each write passes the same domain checks as the owner's own request.
  const writes: Record<
    string,
    (
      a: Acting,
      b: unknown,
    ) => { result: Record<string, unknown>; title: string }
  > = {
    start: writeAction("start", (a, b) => {
      allow(a, "start_session");
      const build = builds(a, b.mode);
      const s = domain.createSession(a.s.ownerId, {
        projectId: a.s.projectId,
        prompt: b.prompt,
        // The acting turn's model unless the agent picks another.
        model: b.model ?? {
          harness: a.e.harness,
          model: a.e.model,
          ...(a.e.effort && { effort: a.e.effort }),
        },
        reviewModel: b.reviewModel ?? a.s.reviewModel,
        mode: build ? "build" : "plan",
        intent: build ? "edit" : "discuss",
        requestId: randomUUID(),
        origin: authorityOf(a.origin),
        parentId: a.s.id,
        fromSession: { sessionId: a.s.id },
      });
      return {
        result: { sessionId: s.id, status: s.status },
        title: `Started sub-session “${s.title}”`,
      };
    }),
    message: writeAction("message", (a, b) => {
      allow(a, "start_session");
      const s = subSession(a, b.sessionId);
      const build = builds(a, b.mode);
      // A Build reply continues a merge waiting for an answer, and any message
      // wakes a held delivery: that is resuming it, which a Plan turn can't.
      if (domain.resumesDelivery(s.id, { build })) {
        ensure(
          a.e.editable,
          "This message would resume the sub-session's delivery, which needs a Build turn",
          409,
        );
        allow(a, "resume_delivery");
      }
      const m = domain.message(s.id, a.s.ownerId, {
        content: b.content,
        attachments: [],
        requestId: randomUUID(),
        intent: build ? "edit" : "discuss",
        mode: build ? "build" : "plan",
        origin: authorityOf(a.origin),
        fromSession: { sessionId: a.s.id },
      });
      return {
        result: { sessionId: s.id, messageId: m.id },
        title: `Sent ${build ? "a Build request" : "a message"} to sub-session “${s.title}”`,
      };
    }),
    stop: writeAction("stop", (a, b) => {
      const s = subSession(a, b.sessionId);
      domain.interrupt(s.id, a.s.ownerId);
      return {
        result: { sessionId: s.id, status: "paused" },
        title: `Stopped sub-session “${s.title}”`,
      };
    }),
    resume: writeAction("resume", (a, b) => {
      allow(a, "start_session");
      const s = subSession(a, b.sessionId);
      if (domain.resumesDelivery(s.id)) allow(a, "resume_delivery");
      const value = domain.resume(s.id, a.s.ownerId);
      return {
        result: { sessionId: s.id, status: value.status },
        title: `Resumed sub-session “${s.title}”`,
      };
    }),
    archive: writeAction("archive", (a, b) => {
      const s = subSession(a, b.sessionId);
      domain.archive(s.id, a.s.ownerId, true);
      return {
        result: { sessionId: s.id, archived: true },
        title: `Archived sub-session “${s.title}”`,
      };
    }),
    await: writeAction("await", (a, b) => {
      for (const id of b.sessionIds) subSession(a, id);
      const waiting = domain.awaitSubSessions(
        a.s,
        a.e,
        authorityOf(a.origin),
        b.sessionIds,
      );
      return waiting
        ? {
            result: {
              awaiting: b.sessionIds,
              note: "End your turn; a later await replaces this one.",
            },
            title: `Awaiting ${b.sessionIds.length} sub-session${b.sessionIds.length === 1 ? "" : "s"}`,
          }
        : {
            result: {
              awaiting: [],
              note: "All of them have already stopped: read them now.",
            },
            title: "All awaited sub-sessions had already stopped",
          };
    }),
    merge_main: writeAction("merge_main", (a, b) =>
      deliver(a, b.sessionId, "merge_main"),
    ),
    open_draft_pr: writeAction("open_draft_pr", (a, b) =>
      deliver(a, b.sessionId, "open_draft_pr"),
    ),
    review_fix: writeAction("review_fix", (a, b) =>
      deliver(a, b.sessionId, "review_fix"),
    ),
    retry_review: writeAction("retry_review", (a, b) =>
      deliver(a, b.sessionId, "retry_review"),
    ),
  };
  function deliver(a: Acting, id: string, action: SessionDelivery) {
    const s = subSession(a, id);
    const delivery = domain.requestSessionDelivery(
      s.id,
      a.s.ownerId,
      action,
      a,
      authorityOf(a.origin),
      { sessionId: a.s.id },
    );
    return {
      result: {
        sessionId: s.id,
        ...(delivery && { deliveryId: delivery.id, status: delivery.status }),
        note: "Runs in the background.",
      },
      title: `${
        action === "open_draft_pr"
          ? "Requested a draft PR for"
          : action === "merge_main"
            ? "Requested a merge of"
            : action === "review_fix"
              ? "Requested review and fix of"
              : "Retried the delivery review of"
      } sub-session “${s.title}”`,
    };
  }

  return {
    /** Where a session sits in its tree, for its turns' context. */
    context(s: Session) {
      const parent = s.parentId && store.get("sessions", s.parentId);
      const open = domain.inWorkspace(s) ? [] : domain.openSubSessions(s);
      return {
        ...(parent && { parent: { id: parent.id, title: parent.title } }),
        ...(open.length && { subSessions: open.map((x) => view(x, s)) }),
      };
    },
    /** One `sessions` tool call from a running turn. */
    run(
      executionId: string,
      leaseToken: string,
      action: string,
      input: unknown,
    ): { result: Record<string, unknown>; title?: string } {
      const e = domain.leased(executionId, leaseToken);
      const s = store.require("sessions", e.sessionId);
      ensure(
        !domain.inWorkspace(s),
        "Workspace sessions act on sessions with the workspace operation",
        409,
      );
      ensure(e.kind !== "review", "An independent review only reads", 409);
      const schema = schemas[action as SubSessionAction];
      ensure(
        schema,
        `Unknown sessions action: ${action}. Use one of ${subSessionActions.join(", ")}`,
        404,
      );
      const b = schema.parse(input ?? {});
      const a: Acting = { s, e, origin: effectiveOrigin(store, e.origin) };
      const read = reads[action];
      if (read) return { result: read(a, b) as Record<string, unknown> };
      // A Plan turn may start and message sub-sessions that only plan,
      // stop, archive and await them.
      const planning = e.kind === "turn" && planActions.has(action);
      ensure(
        (e.editable || planning) &&
          !s.readOnly &&
          s.writer === "agent" &&
          s.activeExecutionId === e.id,
        "Sub-sessions change only from a Build turn without the read-only lock; a Plan turn can start and message them in plan mode, stop, archive and await them",
        409,
      );
      return store.transaction(() => writes[action](a, b));
    },
    limits: subSessionLimits,
  };
}
export type SubSessions = ReturnType<typeof createSubSessions>;
