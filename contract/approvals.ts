// What the owner's passkey signs, and the shapes passkeys travel in. The
// browser builds a statement, the application stores the signature, and the
// runner rebuilds the statement from what it's about to do and checks it.
import type { HostOrigin } from "./records.ts";
export interface PasskeyAssertion {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}
/** How long a passkey signature may wait before the runner starts on it. */
export const approvalLifetimeMs = 10 * 60_000;
/**
 * How long the runner remembers an approval it used, past the statement's
 * expiry: an interrupted one resumes with no second prompt, and a finished
 * one only reports again. Apps keep an idempotency key at least this long, so
 * sending one of its items again stays safe.
 */
export const approvalUsedMs = 7 * 24 * 3600_000;
export const idempotencyKey = (approvalId: string, index: number) =>
  `${approvalId}:${index}`;
/**
 * JSON with every object's keys sorted and no spaces: the one form an item's
 * input is hashed in, by the browser and the runner alike, and sent in.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
/** What an approval does: decisions on a queue's items, or writes. */
export type ApprovalKind = "queue" | "write";
/** One item an approval runs: an operation of the connection, with its input. */
export interface ApprovedItem {
  index: number;
  operation: string;
  input: Record<string, unknown>;
}
/**
 * What the owner's passkey signs to approve writes, whatever the adapter:
 * which approval, what kind, on which connection and resource, at which
 * address, and each item's operation with the SHA-256 (base64url) of its
 * input in canonical JSON. The browser hashes this into the challenge, and
 * the runner rebuilds it from the job it's about to run, so any change fails.
 * Items left queued run nothing and aren't listed. `sealKey` names the key
 * secrets were sealed to.
 */
export function approveStatement(a: {
  approvalId: string;
  kind: ApprovalKind;
  connectionId: string;
  resourceId: string;
  /** Where the resource is reached, such as an app's base URL. */
  address?: string;
  items: { index: number; operation: string; hash: string }[];
  sealKey?: string;
  expiresAt: string;
}) {
  return JSON.stringify({
    format: "workbench-approve/1",
    approval: a.approvalId,
    kind: a.kind,
    connection: a.connectionId,
    resource: a.resourceId,
    ...(a.address && { address: a.address }),
    items: a.items.map((item) => [item.index, item.operation, item.hash]),
    ...(a.sealKey && { sealKey: a.sealKey }),
    expires: a.expiresAt,
  });
}
export type PasskeyPurpose = "register" | "try" | "enroll" | "remove";
/** What a passkey signs for managing passkeys, built the same way. */
export function passkeyStatement(p: {
  purpose: PasskeyPurpose;
  requestId: string;
  expiresAt: string;
  credentialId?: string;
  publicKey?: string;
}) {
  return JSON.stringify({
    format: "workbench-passkey/1",
    purpose: p.purpose,
    request: p.requestId,
    credential: p.credentialId ?? null,
    key: p.publicKey ?? null,
    expires: p.expiresAt,
  });
}
/** How a browser can reach a passkey, as WebAuthn names it ("internal", "hybrid", ...). */
export type PasskeyTransport = string;
export interface PasskeyView {
  credentialId: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
  /**
   * How the browser can reach it, as it said when the passkey was made, so
   * another device's browser offers the right way in. Older passkeys have none.
   */
  transports?: PasskeyTransport[];
}
export interface PasskeyRegistration {
  credentialId: string;
  /** SubjectPublicKeyInfo, base64url, as the browser's getPublicKey() gives it. */
  publicKey: string;
  algorithm: number;
  clientDataJSON: string;
  authenticatorData: string;
  transports?: PasskeyTransport[];
}

// The approvals inbox: everything waiting for the owner, whoever proposed it.
// Each provider keeps its own records and its own way of applying (Owner
// Apply for Workspace proposals, a passkey for connection writes); this is
// only how they're listed, opened and discarded, so the inbox reads them as
// one list without either provider knowing the other.
export type ApprovalStatus =
  | "pending"
  | "applying"
  | "applied"
  | "partial"
  | "failed"
  | "unknown"
  | "discarded"
  | "expired";
/** Still the owner's to apply, or being applied. Every other status is decided. */
export const approvalOpen = new Set<ApprovalStatus>(["pending", "applying"]);
/**
 * How long a proposal waits before it expires unapplied: a connection
 * approval from when it was proposed, a Workspace proposal from its latest
 * version.
 */
export const proposalLifetimeMs = 7 * 24 * 3600_000;
/** How long decided approvals stay in the inbox's history. */
export const approvalHistoryMs = 30 * 24 * 3600_000;
export interface ApprovalItem {
  /** Workbench wording, which may quote names an app or agent chose. */
  label: string;
  detail?: string;
  destructive?: boolean;
  external?: boolean;
}
/** Where the owner applies it: the view that exists for it today. */
export type ApprovalPlace =
  | {
      kind: "artifact";
      sessionId: string;
      artifactId: string;
      versionId: string;
    }
  | { kind: "operations"; projectId: string }
  /**
   * Settings → Connections → Access, on one connection: a request to sign
   * (prefilled with what it asks), or a grant to renew.
   */
  | {
      kind: "access";
      connectionId: string;
      requestId?: string;
      grantId?: string;
    };
export interface ApprovalView {
  id: string;
  provider: "workspace" | "connections";
  kind: "action" | "queue" | "write" | "access";
  /** Workbench wording; it may quote names. */
  title: string;
  /** The project it acts on, when it acts on one. */
  projectId?: string;
  /** The turn or run that proposed it, as the host recorded it; absent: the owner. */
  proposedBy?: HostOrigin;
  status: ApprovalStatus;
  /** The strength applying it takes. */
  needs: "apply" | "passkey";
  items: ApprovalItem[];
  opens: ApprovalPlace;
  createdAt: string;
  decidedAt?: string;
  /** A pending one that expires unapplied. */
  expiresAt?: string;
}
export interface ApprovalFilter {
  /** Open (pending or applying), or decided within the history. Both by default. */
  status?: "open" | "decided";
  projectId?: string;
  limit?: number;
  offset?: number;
}
/**
 * One source of approvals. Lists are newest first: open ones by when they were
 * proposed, decided ones by when they were decided. Applying stays each
 * provider's own call.
 */
export interface ApprovalProvider {
  list(owner: string, filter?: ApprovalFilter): ApprovalView[];
  get(owner: string, id: string): ApprovalView | undefined;
  discard(owner: string, id: string): ApprovalView;
}
/** When an approval sorts in its list: decided ones by their decision. */
export const approvalAt = (a: ApprovalView) =>
  approvalOpen.has(a.status) ? a.createdAt : (a.decidedAt ?? a.createdAt);
/** Whether an approval belongs in a list with this filter, at `now`. */
export function approvalMatches(
  a: ApprovalView,
  filter: ApprovalFilter,
  now = Date.now(),
) {
  if (filter.projectId && a.projectId !== filter.projectId) return false;
  const open = approvalOpen.has(a.status);
  if (filter.status === "open" && !open) return false;
  if (filter.status === "decided" && open) return false;
  return open || Date.parse(approvalAt(a)) > now - approvalHistoryMs;
}
/** The most approvals one provider page holds; page on for more. */
export const approvalPageMax = 200;
/** A provider's page: matching, newest first, then offset and limit. */
export function approvalPage(list: ApprovalView[], filter: ApprovalFilter) {
  const offset = filter.offset ?? 0;
  return list
    .filter((a) => approvalMatches(a, filter))
    .sort((a, b) => approvalAt(b).localeCompare(approvalAt(a)))
    .slice(offset, offset + Math.min(filter.limit ?? 50, approvalPageMax));
}
