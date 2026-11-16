// The module's approvals: batches waiting for the owner's passkey, and those
// decided, as the inbox lists them. Applying stays the batch's own passkey
// flow; this only lists, finds and discards them.
import {
  approvalPage,
  type ApprovalFilter,
  type ApprovalProvider,
  type ApprovalStatus,
  type ApprovalView,
} from "../../contract/approvals.ts";
import {
  batchView,
  type BatchStatus,
  type OpsBatchView,
} from "../../contract/operations.ts";
import type { Storage } from "./ports.ts";
import type { OperationsBatches } from "./batches.ts";

const statuses: Record<BatchStatus, ApprovalStatus> = {
  proposed: "pending",
  approved: "applying",
  running: "applying",
  done: "applied",
  partial: "partial",
  failed: "failed",
  discarded: "discarded",
  expired: "expired",
};
const finished = new Set<BatchStatus>(["done", "partial", "failed"]);
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** A batch as the inbox shows it. */
export function batchApproval(b: OpsBatchView): ApprovalView {
  const sent = b.items.filter((item) => item.action !== "leave");
  const write = b.kind === "operations";
  // A write whose outcome nobody knows is the owner's to resolve, however the
  // batch ended: a recovered batch can fail after one was sent.
  const status =
    finished.has(b.status) && b.items.some((item) => item.status === "unknown")
      ? "unknown"
      : statuses[b.status];
  const decidedAt =
    status === "pending"
      ? undefined
      : status === "expired"
        ? b.expiresAt
        : status === "discarded"
          ? b.updatedAt
          : (b.finishedAt ?? b.approvedAt ?? b.updatedAt);
  return {
    id: b.id,
    provider: "connections",
    kind: write ? "write" : "queue",
    title: write
      ? sent.length === 1
        ? `${sent[0].title} on ${b.resourceName}`
        : `${plural(sent.length, "operation")} on ${b.resourceName}`
      : `${plural(sent.length, "decision")} on ${b.queueTitle} in ${b.resourceName}`,
    projectId: b.projectId,
    ...(b.proposedBy.kind !== "owner" && { proposedBy: b.proposedBy }),
    status,
    needs: "passkey",
    items: sent.map((item) => ({
      label: write
        ? item.title
        : `${item.actionLabel ?? item.action}: ${item.title}`,
      ...(item.reason && { detail: item.reason }),
      ...(item.destructive && { destructive: true }),
    })),
    opens: { kind: "operations", projectId: b.projectId },
    createdAt: b.createdAt,
    ...(decidedAt && { decidedAt }),
    ...(status === "pending" && { expiresAt: b.expiresAt }),
  };
}

const open: BatchStatus[] = ["proposed", "approved", "running"];
const decided: BatchStatus[] = [
  "proposed", // past its expiry, which only reading it records
  "done",
  "partial",
  "failed",
  "discarded",
  "expired",
];

export function createConnectionApprovals(
  storage: Storage,
  batches: Pick<OperationsBatches, "discard">,
): ApprovalProvider {
  const owned = (owner: string, id: string) => {
    const b = storage.get("opsBatches", id);
    return b && b.ownerId === owner ? b : undefined;
  };
  return {
    list(owner, filter: ApprovalFilter = {}) {
      const all = storage.all("opsBatches", {
        ownerId: owner,
        ...(filter.projectId && { projectId: filter.projectId }),
        ...(filter.status && {
          status: filter.status === "open" ? open : decided,
        }),
      });
      return approvalPage(
        all.map((b) => batchApproval(batchView(b))),
        filter,
      );
    },
    get(owner, id) {
      const b = owned(owner, id);
      return b && batchApproval(batchView(b));
    },
    discard: (owner, id) => batchApproval(batches.discard(owner, id)),
  };
}
