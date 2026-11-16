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
  connectionApprovalView,
  type ConnectionApprovalStatus,
  type ConnectionApprovalView,
} from "../../contract/operations.ts";
import type { Storage } from "./ports.ts";
import type { OperationsBatches } from "./batches.ts";

const statuses: Record<ConnectionApprovalStatus, ApprovalStatus> = {
  proposed: "pending",
  approved: "applying",
  running: "applying",
  done: "applied",
  partial: "partial",
  failed: "failed",
  discarded: "discarded",
  expired: "expired",
};
const finished = new Set<ConnectionApprovalStatus>([
  "done",
  "partial",
  "failed",
]);
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** An approval as the inbox shows it. */
export function batchApproval(b: ConnectionApprovalView): ApprovalView {
  const sent = b.items.filter((item) => item.action !== "leave");
  const write = b.kind === "write";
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
    kind: b.kind,
    title: write
      ? sent.length === 1
        ? `${sent[0].title} on ${b.resourceName}`
        : `${plural(sent.length, "operation")} on ${b.resourceName}`
      : `${plural(sent.length, "decision")} on ${b.queueTitle} in ${b.resourceName}`,
    projectId: b.projectId,
    ...(b.proposedBy && { proposedBy: b.proposedBy }),
    status,
    needs: "passkey",
    items: sent.map((item) => ({
      label: write
        ? item.title
        : `${item.actionLabel ?? item.action}: ${item.title}`,
      ...(item.reason && { detail: item.reason }),
      ...(item.destructive && { destructive: true }),
      ...(item.external && { external: true }),
    })),
    opens: { kind: "operations", projectId: b.projectId },
    createdAt: b.createdAt,
    ...(decidedAt && { decidedAt }),
    ...(status === "pending" && { expiresAt: b.expiresAt }),
  };
}

const open: ConnectionApprovalStatus[] = ["proposed", "approved", "running"];
const decided: ConnectionApprovalStatus[] = [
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
    const b = storage.get("approvals", id);
    return b && b.ownerId === owner ? b : undefined;
  };
  return {
    list(owner, filter: ApprovalFilter = {}) {
      const all = storage.all("approvals", {
        ownerId: owner,
        ...(filter.projectId && { projectId: filter.projectId }),
        ...(filter.status && {
          status: filter.status === "open" ? open : decided,
        }),
      });
      return approvalPage(
        all.map((b) => batchApproval(connectionApprovalView(b))),
        filter,
      );
    },
    get(owner, id) {
      const b = owned(owner, id);
      return b && batchApproval(connectionApprovalView(b));
    },
    discard: (owner, id) => batchApproval(batches.discard(owner, id)),
  };
}
