// What the owner's passkey signs, and the shapes passkeys travel in. The
// browser builds a statement, the application stores the signature, and the
// runner rebuilds the statement from what it's about to do and checks it.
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
