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
  destinationOf,
  type ConnectionApprovalStatus,
  type ConnectionApprovalView,
} from "../../contract/operations.ts";
import type { Storage } from "./ports.ts";
import { describe } from "../../integrations/index.ts";
import type { OperationsBatches } from "./batches.ts";
import type { ConnectionAccess } from "./access.ts";
import {
  accessGrantView,
  accessRenewMs,
  accessRequestView,
  scopeWords,
  type AccessGrant,
  type AccessRequest,
} from "../../contract/access.ts";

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

/** Work asking for access: the owner signs it, as asked or changed. */
export function requestApproval(
  r: AccessRequest,
  names: (id: string) => string = (id) => id,
): ApprovalView {
  const v = accessRequestView(r);
  const status: ApprovalStatus =
    v.status === "pending"
      ? "pending"
      : v.status === "granted"
        ? "applied"
        : v.status;
  return {
    id: v.id,
    provider: "connections",
    kind: "access",
    title: `Access to ${v.connectionName}`,
    projectId: v.projectId,
    ...(v.proposedBy && { proposedBy: v.proposedBy }),
    status,
    needs: "passkey",
    items: [
      { label: v.reason },
      ...scopeWords(v.scope, names).map((label) => ({ label })),
    ],
    opens: { kind: "access", connectionId: v.connectionId, requestId: v.id },
    createdAt: v.createdAt,
    ...(v.decidedAt && { decidedAt: v.decidedAt }),
    ...(status === "pending" && { expiresAt: v.expiresAt }),
  };
}
/** The id the inbox gives a grant's offer to renew it. */
const renewalId = (grantId: string) => `renew-${grantId}`;
/**
 * A grant near its expiry, offered for renewing: one passkey signs it again.
 * It's only ever open; renewing it, or its expiry, takes it away.
 */
export function renewalApproval(
  g: AccessGrant,
  names: (id: string) => string = (id) => id,
): ApprovalView {
  return {
    id: renewalId(g.id),
    provider: "connections",
    kind: "access",
    title: `Renew access to ${g.connectionName}`,
    status: "pending",
    needs: "passkey",
    items: [
      {
        label: `Expires ${new Date(g.expiresAt).toISOString().slice(0, 10)}`,
      },
      ...scopeWords(g.scope, names).map((label) => ({ label })),
    ],
    opens: { kind: "access", connectionId: g.connectionId, grantId: g.id },
    createdAt: new Date(Date.parse(g.expiresAt) - accessRenewMs).toISOString(),
    expiresAt: g.expiresAt,
  };
}
const offered = (g: AccessGrant) =>
  !g.renewalDismissedAt && accessGrantView(g).renewable;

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
  access: Pick<ConnectionAccess, "discardRequest" | "dismissRenewal">,
): ApprovalProvider {
  const owned = (owner: string, id: string) => {
    const b = storage.get("approvals", id);
    return b && b.ownerId === owner ? b : undefined;
  };
  /** Resources by id, for a scope's words. */
  const namer = (owner: string) => {
    const resources = new Map(
      storage
        .all("resources", { ownerId: owner })
        .map((r) => [r.id, destinationOf(r, describe(r.adapter)?.resources)]),
    );
    return (id: string) => resources.get(id) ?? id;
  };
  const grantOf = (owner: string, id: string) => {
    if (!id.startsWith("renew-")) return undefined;
    const g = storage.get("accessGrants", id.slice("renew-".length));
    return g && g.ownerId === owner ? g : undefined;
  };
  const requestOf = (owner: string, id: string) => {
    const r = storage.get("accessRequests", id);
    return r && r.ownerId === owner ? r : undefined;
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
      const names = namer(owner);
      const asked = storage
        .all("accessRequests", {
          ownerId: owner,
          ...(filter.projectId && { projectId: filter.projectId }),
        })
        .map((r) => requestApproval(r, names));
      // Renewals belong to no project, and only wait.
      const renewals =
        filter.projectId || filter.status === "decided"
          ? []
          : storage
              .all("accessGrants", { ownerId: owner, status: "active" })
              .filter(offered)
              .map((g) => renewalApproval(g, names));
      return approvalPage(
        [
          ...all.map((b) => batchApproval(connectionApprovalView(b))),
          ...asked,
          ...renewals,
        ],
        filter,
      );
    },
    get(owner, id) {
      const g = grantOf(owner, id);
      if (g) return offered(g) ? renewalApproval(g, namer(owner)) : undefined;
      const r = requestOf(owner, id);
      if (r) return requestApproval(r, namer(owner));
      const b = owned(owner, id);
      return b && batchApproval(connectionApprovalView(b));
    },
    discard(owner, id) {
      const g = grantOf(owner, id);
      if (g) {
        const next = access.dismissRenewal(owner, g.id);
        return { ...renewalApproval(next), status: "discarded" };
      }
      if (requestOf(owner, id))
        return requestApproval(access.discardRequest(owner, id));
      return batchApproval(batches.discard(owner, id));
    },
  };
}
