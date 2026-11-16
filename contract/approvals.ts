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
export const idempotencyKey = (batchId: string, index: number) =>
  `${batchId}:${index}`;
/**
 * What the owner's passkey signs to apply a batch: every request it will send,
 * by its path and the hash of its exact body, where, and until when. The
 * browser hashes this into the challenge, and the runner rebuilds it from the
 * bodies it's about to send, so any change fails. Items left queued send
 * nothing and aren't listed. `sealKey` names the key secrets were sealed to.
 */
export function applyStatement(b: {
  batchId: string;
  baseUrl: string;
  items: { index: number; path: string; bdh: string }[];
  sealKey?: string;
  expiresAt: string;
}) {
  return JSON.stringify({
    format: "workbench-apply/2",
    batch: b.batchId,
    url: b.baseUrl,
    items: b.items.map((item) => [item.index, "POST", item.path, item.bdh]),
    ...(b.sealKey && { sealKey: b.sealKey }),
    expires: b.expiresAt,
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
 * How long a Workspace proposal waits for Apply before it expires, counted
 * from its latest version: as long as a batch waits (`batchProposalMs`).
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
  | { kind: "operations"; projectId: string };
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
