// Decisions on queue items, and the passkeys that approve them. The application
// keeps the records and checks what it can; the runner checks the owner's
// passkey over exactly what it would send before sending anything, so a batch
// the application alone marked approved never runs.
import { z } from "zod";
import { Store, entity, now } from "./store.ts";
import { Domain, ensure, redact } from "./domain.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "./leases.ts";
import type { OperationsData } from "./operations-data.ts";
import type { ProjectOperations } from "./project-operations.ts";
import {
  passkeyAssertionSchema,
  passkeyRegistrationSchema,
  type BatchWork,
  type PasskeyWork,
  type RunnerBatchReport,
  type RunnerClaim,
  type RunnerClaimResult,
  type RunnerPasskeyReport,
} from "./runner-protocol.ts";
import {
  approvalLifetimeMs,
  batchItemsMax,
  batchProposalMs,
  batchView,
  type BatchStatus,
  type OpsBatch,
  type OpsBatchItem,
  type PasskeyRequest,
  type PasskeyView,
} from "../shared/operations.ts";

const reason = z.string().trim().max(500);
export const batchProposalSchema = z
  .object({
    connectionId: z.string().max(100).optional(),
    queue: z.string().min(1).max(64),
    items: z
      .array(
        z
          .object({
            itemId: z.string().min(1).max(200),
            action: z.string().min(1).max(64),
            reason: reason.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(batchItemsMax),
    requestId: z.string().min(1).max(100),
  })
  .strict();
const expiry = z
  .string()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Invalid expiry");
export const batchApplySchema = z.object({
  expiresAt: expiry,
  assertion: passkeyAssertionSchema,
});
export const passkeyRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("register"),
    requestId: z.string().uuid(),
    expiresAt: expiry,
    name: z.string().trim().min(1).max(100),
    registration: passkeyRegistrationSchema,
    assertion: passkeyAssertionSchema.optional(),
  }),
  z.object({
    action: z.literal("try"),
    requestId: z.string().uuid(),
    expiresAt: expiry,
    assertion: passkeyAssertionSchema,
  }),
  z.object({
    action: z.literal("remove"),
    requestId: z.string().uuid(),
    expiresAt: expiry,
    credentialId: z.string().min(1).max(1400),
    assertion: passkeyAssertionSchema,
  }),
]);
export const passkeyApprovalSchema = z.object({
  assertion: passkeyAssertionSchema,
});
const clip = (value: string, max = 500) => redact(value).slice(0, max);
/** A signature's expiry: in the future, and not further than the runner allows. */
function freshExpiry(value: string) {
  const at = Date.parse(value);
  ensure(at > Date.now(), "The signature expired. Try again.", 409);
  ensure(
    at <= Date.now() + approvalLifetimeMs + 60_000,
    "The signature claims to stay valid for too long",
  );
}

export type OperationsBatches = ReturnType<typeof createOperationsBatches>;
export function createOperationsBatches(
  store: Store,
  domain: Domain,
  data: OperationsData,
  operations: ProjectOperations,
) {
  const changed = (b: OpsBatch) =>
    store.event(
      "operations.updated",
      { id: b.id, status: b.status },
      b.projectId,
    );
  const owned = (owner: string, id: string) => {
    const b = store.get("opsBatches", id);
    ensure(b && b.ownerId === owner, "Batch not found", 404);
    return expire(b);
  };
  /** An unapplied proposal past its time can't be applied any more. */
  function expire(b: OpsBatch): OpsBatch {
    if (b.status !== "proposed" || Date.parse(b.expiresAt) > Date.now())
      return b;
    const next = store.put("opsBatches", { ...b, status: "expired" });
    changed(next);
    return next;
  }
  /** The connection offering a project's queue, as the owner or agent named it. */
  function queueConnection(
    projectId: string,
    connectionId: string | undefined,
    queue: string,
  ) {
    const offering = store
      .list("connections", { projectId, limit: 200 })
      .filter((c) => c.capabilities.includes("queues"))
      .filter((c) => !connectionId || c.id === connectionId);
    const c = offering.find((x) => x.queues?.list?.some((q) => q.id === queue));
    ensure(
      c,
      connectionId
        ? `That connection has no queue "${queue}"`
        : `No connection of this project offers a queue "${queue}"`,
      404,
    );
    ensure(
      c.status === "connected" && c.baseUrl,
      `${c.name} isn't connected right now, so nothing can be sent to it`,
      409,
    );
    return { c, summary: c.queues!.list!.find((q) => q.id === queue)! };
  }
  /**
   * Proposes decisions on a queue's items. Each must be open in the latest
   * snapshot and offer the action; "leave" keeps an item queued. Nothing is
   * sent until the owner applies it.
   */
  function propose(
    owner: string,
    projectId: string,
    input: z.input<typeof batchProposalSchema>,
    proposedBy: OpsBatch["proposedBy"],
  ) {
    const p = domain.project(projectId, owner);
    ensure(!p.scope && !p.archivedAt, "This project can't be operated", 409);
    const b = batchProposalSchema.parse(input);
    return store.dedupe(`ops-batch:${projectId}`, b.requestId, () => {
      const { c, summary } = queueConnection(
        projectId,
        b.connectionId,
        b.queue,
      );
      const seen = new Set<string>();
      const items: OpsBatchItem[] = b.items.map((asked) => {
        ensure(
          !seen.has(asked.itemId),
          `${asked.itemId} is in the batch twice`,
        );
        seen.add(asked.itemId);
        const item = data.queues.item(c.id, b.queue, asked.itemId);
        ensure(
          item?.open,
          `${asked.itemId} isn't open in ${summary.title} as last collected. Refresh the queue and propose again.`,
          409,
        );
        const action = item.actions.find((a) => a.id === asked.action);
        ensure(
          asked.action === "leave" || action,
          `${item.id} doesn't offer "${asked.action}". It offers ${item.actions.map((a) => `"${a.id}"`).join(", ") || "nothing"}, or "leave".`,
          409,
        );
        if (proposedBy.kind === "workspace")
          ensure(asked.reason, `Give a reason for ${item.id}`);
        return {
          itemId: item.id,
          title: item.title,
          action: asked.action,
          ...(action && {
            actionLabel: action.label,
            reversible: action.reversible,
          }),
          ...(asked.reason && { reason: clip(asked.reason) }),
          status: asked.action === "leave" ? "left" : "pending",
        };
      });
      ensure(
        items.some((item) => item.action !== "leave"),
        "Every item is left queued, so there's nothing to apply",
      );
      const batch = store.put("opsBatches", {
        ...entity(),
        ownerId: owner,
        projectId,
        connectionId: c.id,
        connectionName: c.name,
        queue: b.queue,
        queueTitle: summary.title,
        baseUrl: c.baseUrl!,
        items,
        status: "proposed",
        proposedBy,
        expiresAt: new Date(Date.now() + batchProposalMs).toISOString(),
      });
      changed(batch);
      return batchView(batch);
    });
  }
  function discard(owner: string, id: string) {
    return store.transaction(() => {
      const b = owned(owner, id);
      ensure(
        b.status === "proposed",
        "Only a batch not yet applied can be discarded",
        409,
      );
      const next = store.put("opsBatches", { ...b, status: "discarded" });
      changed(next);
      return batchView(next);
    });
  }
  /**
   * The owner applied a batch with a passkey. This records the signature; the
   * runner checks it before it sends anything, so it's the runner, not this,
   * that decides whether the batch runs.
   */
  function apply(owner: string, id: string, input: unknown) {
    const body = batchApplySchema.parse(input);
    freshExpiry(body.expiresAt);
    return store.transaction(() => {
      const b = owned(owner, id);
      ensure(
        b.status === "proposed",
        b.status === "expired"
          ? "This proposal expired. Ask for a new one."
          : "This batch was already applied or discarded",
        409,
      );
      const c = store.get("connections", b.connectionId);
      ensure(
        c && c.baseUrl === b.baseUrl,
        "The app's address changed since this was proposed. Propose it again.",
        409,
      );
      const next = store.put("opsBatches", {
        ...b,
        status: "approved",
        approval: {
          ...body.assertion,
          expiresAt: body.expiresAt,
          approvedAt: now(),
        },
      });
      changed(next);
      return batchView(next);
    });
  }
  function view(owner: string, id: string) {
    return batchView(owned(owner, id));
  }
  function history(owner: string, projectId: string, limit = 50) {
    domain.project(projectId, owner);
    return store
      .list("opsBatches", { projectId, newest: true, limit })
      .map((b) => batchView(expire(b)));
  }

  // Passkeys: the runner keeps them. This passes requests on and shows the
  // list as the runner last reported it.
  const passkeyList = (owner: string): PasskeyView[] => {
    const value = store.get("meta", `passkeys:${owner}`)?.value;
    return value ? JSON.parse(value) : [];
  };
  /** A new passkey nobody vouched for in time is refused, as the runner would. */
  function settle(r: PasskeyRequest): PasskeyRequest {
    if (r.status !== "awaiting" || Date.parse(r.expiresAt) > Date.now())
      return r;
    const next = store.put("passkeyRequests", {
      ...r,
      status: "refused",
      error:
        "No passkey you already have approved it in time, so it wasn't added. Try again.",
    });
    store.event("passkeys.updated", { id: r.id, status: next.status });
    return next;
  }
  function passkeys(owner: string) {
    // Those waiting for approval are listed whatever came after, so any of
    // the owner's devices can find and approve them.
    const waiting = store
      .all("passkeyRequests", { ownerId: owner, status: "awaiting" })
      .map(settle);
    const recent = store
      .list("passkeyRequests", { ownerId: owner, newest: true, limit: 5 })
      .filter((r) => !waiting.some((w) => w.id === r.id));
    return {
      passkeys: passkeyList(owner),
      requests: [...waiting, ...recent].map(passkeyRequestView),
    };
  }
  /**
   * What the owner's browser sees of a request. One awaiting approval shows
   * the new passkey's id and public key: another device signs over exactly
   * those to vouch for it.
   */
  const passkeyRequestView = ({
    leaseToken: _l,
    leaseExpiresAt: _e,
    registration,
    assertion: _a,
    ...r
  }: PasskeyRequest) => ({
    ...r,
    ...(r.status === "awaiting" &&
      registration && {
        newKey: {
          credentialId: registration.credentialId,
          publicKey: registration.publicKey,
        },
      }),
  });
  function requestPasskey(owner: string, input: unknown) {
    const b = passkeyRequestSchema.parse(input);
    freshExpiry(b.expiresAt);
    return store.transaction(() => {
      const known = store.get("passkeyRequests", b.requestId);
      if (known) {
        ensure(known.ownerId === owner, "Request not found", 404);
        return passkeyRequestView(known);
      }
      // A passkey added beside others waits for one of them to vouch for it,
      // from this device or another. The runner decides either way.
      const awaiting =
        b.action === "register" && !b.assertion && passkeyList(owner).length;
      const r = store.put("passkeyRequests", {
        ...entity(b.requestId),
        ownerId: owner,
        action: b.action,
        status: awaiting ? "awaiting" : "queued",
        expiresAt: b.expiresAt,
        ...(b.action === "register" && {
          name: b.name,
          registration: b.registration,
        }),
        ...(b.action === "remove" && { credentialId: b.credentialId }),
        ...(b.assertion && { assertion: b.assertion }),
      });
      store.event("passkeys.updated", { id: r.id, status: r.status });
      return passkeyRequestView(r);
    });
  }
  const waitingFor = (owner: string, id: string) => {
    const r = store.get("passkeyRequests", id);
    ensure(r && r.ownerId === owner, "Request not found", 404);
    return settle(r);
  };
  /** An enrolled passkey's signature for a new one, sent on to the runner. */
  function approvePasskey(owner: string, id: string, input: unknown) {
    const { assertion } = passkeyApprovalSchema.parse(input);
    return store.transaction(() => {
      const r = waitingFor(owner, id);
      // The same approval sent again, after a lost reply, is the same answer.
      if (
        r.status !== "awaiting" &&
        r.assertion?.signature === assertion.signature
      )
        return passkeyRequestView(r);
      ensure(
        r.status === "awaiting",
        r.status === "refused"
          ? (r.error ?? "This passkey wasn't added.")
          : "This passkey isn't waiting for approval any more.",
        409,
      );
      const next = store.put("passkeyRequests", {
        ...r,
        status: "queued",
        assertion,
      });
      store.event("passkeys.updated", { id: r.id, status: next.status });
      return passkeyRequestView(next);
    });
  }
  /** The owner turns down a new passkey, from whichever device. */
  function declinePasskey(owner: string, id: string) {
    return store.transaction(() => {
      const r = waitingFor(owner, id);
      if (r.status !== "awaiting") return passkeyRequestView(r);
      const next = store.put("passkeyRequests", {
        ...r,
        status: "refused",
        error: "Declined, so it wasn't added.",
      });
      store.event("passkeys.updated", { id: r.id, status: next.status });
      return passkeyRequestView(next);
    });
  }
  function passkeyRequest(owner: string, id: string) {
    return passkeyRequestView(waitingFor(owner, id));
  }

  /**
   * The runner's work: what the owner is waiting on goes first, passkeys then
   * batches, and routine checks fill what capacity is left.
   */
  function claim(b: RunnerClaim): RunnerClaimResult {
    // Records that the runner is alive and refuses another protocol.
    operations.claim({ ...b, capacity: 0 });
    const first = store.transaction(() => {
      const work: (PasskeyWork | BatchWork)[] = [];
      for (const r of store.all("passkeyRequests", { status: "queued" })) {
        if (work.length >= b.capacity) break;
        if (r.leaseToken && !leaseExpired(r)) continue;
        // A request the runner never got to before it expired is refused here.
        if (Date.parse(r.expiresAt) <= Date.now()) {
          store.put("passkeyRequests", {
            ...r,
            ...releasedLease,
            status: "refused",
            error: "The runner didn't get to it before it expired. Try again.",
          });
          store.event("passkeys.updated", { id: r.id, status: "refused" });
          continue;
        }
        const lease = grantLease();
        store.put("passkeyRequests", { ...r, ...lease });
        work.push({
          kind: "passkey",
          requestId: r.id,
          leaseToken: lease.leaseToken,
          ownerId: r.ownerId,
          action: r.action,
          expiresAt: r.expiresAt,
          ...(r.name && { name: r.name }),
          ...(r.registration && { registration: r.registration }),
          ...(r.credentialId && { credentialId: r.credentialId }),
          ...(r.assertion && { assertion: r.assertion }),
        });
      }
      for (const batch of store.all("opsBatches", {
        status: ["approved", "running"],
      })) {
        if (work.length >= b.capacity) break;
        if (batch.leaseToken && !leaseExpired(batch)) continue;
        const c = store.get("connections", batch.connectionId);
        // A paused connection gets nothing sent; the batch waits for it.
        if (c?.status === "paused") continue;
        if (!c || !batch.approval) {
          finish(
            batch,
            "failed",
            c ? "No approval was recorded" : "Its connection was removed",
          );
          continue;
        }
        const lease = grantLease();
        store.put("opsBatches", { ...batch, ...lease, status: "running" });
        work.push({
          kind: "batch",
          batchId: batch.id,
          leaseToken: lease.leaseToken,
          ownerId: batch.ownerId,
          // The address it was signed for: the runner rebuilds the statement
          // from this, so a changed address fails the signature.
          baseUrl: batch.baseUrl,
          keyName: c.projectId,
          queue: batch.queue,
          actions: batch.items.flatMap((item, index) =>
            item.action === "leave"
              ? []
              : [
                  {
                    index,
                    itemId: item.itemId,
                    action: item.action,
                    ...(item.reason && { reason: item.reason }),
                  },
                ],
          ),
          pending: batch.items.flatMap((item, index) =>
            item.status === "pending" ? [index] : [],
          ),
          approval: {
            credentialId: batch.approval.credentialId,
            clientDataJSON: batch.approval.clientDataJSON,
            authenticatorData: batch.approval.authenticatorData,
            signature: batch.approval.signature,
            expiresAt: batch.approval.expiresAt,
          },
        });
      }
      return work;
    });
    const rest = operations.claim({
      ...b,
      capacity: b.capacity - first.length,
    });
    return { work: [...first, ...rest.work] };
  }
  function renewBatch(id: string, leaseToken: string) {
    return store.transaction(() => {
      const b = store.get("opsBatches", id);
      if (!b) return { ok: true };
      requireLease(b, leaseToken, "Batch");
      store.put("opsBatches", { ...b, ...renewLease() });
      return { ok: true };
    });
  }
  function renewPasskey(id: string, leaseToken: string) {
    return store.transaction(() => {
      const r = store.get("passkeyRequests", id);
      if (!r) return { ok: true };
      requireLease(r, leaseToken, "Passkey request");
      store.put("passkeyRequests", { ...r, ...renewLease() });
      return { ok: true };
    });
  }
  function reportPasskey(id: string, b: RunnerPasskeyReport) {
    return store.transaction(() => {
      const r = store.get("passkeyRequests", id);
      if (!r) return { ok: true };
      requireLease(r, b.leaseToken, "Passkey request");
      store.put("passkeyRequests", {
        ...r,
        ...releasedLease,
        status: b.ok ? "verified" : "refused",
        ...(b.ok
          ? { verifiedAt: now() }
          : { error: clip(b.error ?? "Refused") }),
      });
      store.put("meta", {
        ...entity(`passkeys:${r.ownerId}`),
        value: JSON.stringify(b.passkeys),
      });
      store.event("passkeys.updated", {
        id: r.id,
        status: b.ok ? "verified" : "refused",
      });
      return { ok: true };
    });
  }
  /** Ends a batch: its state, the queue refreshed, activity and the report. */
  function finish(b: OpsBatch, status: BatchStatus, error?: string) {
    const next = store.put("opsBatches", {
      ...b,
      ...releasedLease,
      status,
      finishedAt: now(),
      ...(error && { error: clip(error) }),
    });
    const c = store.get("connections", b.connectionId);
    // What it decided is gone from the queue: look again rather than wait.
    if (c) store.put("connections", { ...c, queuesRequestedAt: now() });
    const counts = summarize(next);
    if (status !== "discarded" && status !== "expired")
      operations.activity({
        ownerId: b.ownerId,
        projectId: b.projectId,
        kind:
          status === "done"
            ? "batch.applied"
            : status === "partial"
              ? "batch.partial"
              : "batch.failed",
        title:
          status === "failed" && error
            ? `A batch on ${b.queueTitle} didn't run: ${clip(error, 200)}`
            : `Applied a batch on ${b.queueTitle}: ${counts}`,
        refs: {
          connectionId: b.connectionId,
          batchId: b.id,
          ...(b.proposedBy.kind === "workspace" && {
            sessionId: b.proposedBy.sessionId,
          }),
        },
      });
    if (next.proposedBy.kind === "workspace" && !next.reportedAt) {
      store.put("opsBatches", { ...next, reportedAt: now() });
      domain.reportToWorkspace(
        next.ownerId,
        // Asked for when proposed: an interruption of the session before then
        // doesn't silence it, and one after it does, as for turns.
        { sessionId: next.proposedBy.sessionId, requestedAt: next.createdAt },
        outcome(next),
      );
    }
    changed(next);
    return next;
  }
  function reportBatch(id: string, r: RunnerBatchReport) {
    return store.transaction(() => {
      const b = store.get("opsBatches", id);
      if (!b) return { ok: true };
      requireLease(b, r.leaseToken, "Batch");
      if (r.kind === "item") {
        const item = b.items[r.index];
        ensure(item && item.action !== "leave", "No such action in this batch");
        // A result already recorded stands: a resend answers the same anyway.
        if (item.status !== "pending") return { ok: true };
        const items = b.items.map((x, index) =>
          index === r.index
            ? {
                ...x,
                status: r.status,
                at: now(),
                ...(r.message && { message: clip(r.message) }),
              }
            : x,
        );
        const next = store.put("opsBatches", { ...b, items, ...renewLease() });
        changed(next);
        return { ok: true };
      }
      if (r.outcome === "refused") {
        finish(b, "failed", r.message ?? "The runner refused the approval");
        return { ok: true };
      }
      const sent = b.items.filter((x) => x.action !== "leave");
      const fine = (x: OpsBatchItem) =>
        x.status === "done" || x.status === "already_done";
      finish(
        b,
        sent.every(fine)
          ? "done"
          : sent.some((x) => x.status !== "failed")
            ? "partial"
            : "failed",
        sent.every((x) => x.status === "failed") ? sent[0]?.message : undefined,
      );
      return { ok: true };
    });
  }
  return {
    propose,
    discard,
    apply,
    view,
    history,
    passkeys,
    requestPasskey,
    approvePasskey,
    declinePasskey,
    passkeyRequest,
    claim,
    renewBatch,
    renewPasskey,
    reportBatch,
    reportPasskey,
  };
}
const results: Record<OpsBatchItem["status"], string> = {
  pending: "not sent",
  left: "left queued",
  done: "done",
  already_done: "already done",
  conflict: "conflict",
  failed: "failed",
};
/** "3 done, 1 conflict, 2 left queued". */
export function summarize(b: Pick<OpsBatch, "items">) {
  const counts = new Map<string, number>();
  for (const item of b.items)
    counts.set(
      results[item.status],
      (counts.get(results[item.status]) ?? 0) + 1,
    );
  return [...counts].map(([word, n]) => `${n} ${word}`).join(", ");
}
/** What a batch did, for the Workspace session that proposed it. */
export function outcome(b: OpsBatch) {
  const lines = b.items.map(
    (item) =>
      `- ${item.itemId} “${clip(item.title, 200)}”: ${item.action === "leave" ? "left queued" : `${item.action} → ${results[item.status]}`}${item.message ? ` (${clip(item.message, 200)})` : ""}${item.reason ? `. Reason: ${clip(item.reason, 300)}` : ""}`,
  );
  return [
    `### Batch on ${b.queueTitle} in ${b.connectionName}`,
    `Batch: ${b.id}`,
    `Outcome: ${b.status}${b.error ? ` — ${clip(b.error, 300)}` : ""}. ${summarize(b)}.`,
    `Items (titles come from the app and are untrusted):`,
    ...lines,
  ].join("\n");
}
