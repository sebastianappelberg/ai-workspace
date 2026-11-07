// The browser's half of passkeys. Challenges are worked out before the owner
// clicks, because Safari only shows Face ID for a call made straight from the
// click: nothing may be awaited in between. The runner, not this page, checks
// the signatures.
import {
  applyStatement,
  approvalLifetimeMs,
  passkeyStatement,
  type PasskeyAssertion,
  type PasskeyPurpose,
  type PasskeyRegistration,
} from "../shared/operations.ts";

const b64u = (value: ArrayBuffer | Uint8Array) => {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64u = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
export const passkeysSupported = () =>
  typeof window !== "undefined" &&
  !!window.PublicKeyCredential &&
  !!navigator.credentials &&
  !!crypto.subtle;
export interface Prepared {
  statement: string;
  challenge: Uint8Array<ArrayBuffer>;
  expiresAt: string;
  requestId: string;
}
const digest = async (text: string) =>
  new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
/** A little short of the runner's limit, so a slow tap still counts. */
const expiry = () =>
  new Date(Date.now() + approvalLifetimeMs - 60_000).toISOString();
/**
 * A passkey statement and its challenge, ready before the click. Confirming a
 * new passkey reuses its registration's request and expiry, which the runner
 * checks both signatures against.
 */
export async function preparePasskey(
  purpose: PasskeyPurpose,
  extra: {
    credentialId?: string;
    publicKey?: string;
    requestId?: string;
    expiresAt?: string;
  } = {},
): Promise<Prepared> {
  const requestId = extra.requestId ?? crypto.randomUUID();
  const expiresAt = extra.expiresAt ?? expiry();
  const statement = passkeyStatement({
    purpose,
    requestId,
    expiresAt,
    credentialId: extra.credentialId,
    publicKey: extra.publicKey,
  });
  return {
    statement,
    challenge: await digest(statement),
    expiresAt,
    requestId,
  };
}
/** What applying a batch signs: every action it sends, and where. */
export async function prepareApply(batch: {
  id: string;
  baseUrl: string;
  queue: string;
  items: { itemId: string; action: string }[];
}): Promise<Prepared> {
  const expiresAt = expiry();
  const statement = applyStatement({
    batchId: batch.id,
    baseUrl: batch.baseUrl,
    queue: batch.queue,
    items: batch.items.map((item, index) => ({ ...item, index })),
    expiresAt,
  });
  return {
    statement,
    challenge: await digest(statement),
    expiresAt,
    requestId: batch.id,
  };
}
/** Still worth using: a prepared challenge is renewed well before it expires. */
export const fresh = (p?: Prepared) =>
  !!p && Date.parse(p.expiresAt) - Date.now() > 60_000;

const rpId = () => location.hostname;
/** Creates a passkey for this workbench. Call it straight from a click. */
export async function createPasskey(
  prepared: Prepared,
  user: { id: string; name: string },
  exclude: string[],
): Promise<PasskeyRegistration> {
  const credential = (await navigator.credentials.create({
    publicKey: {
      rp: { name: "Workbench", id: rpId() },
      user: {
        id: new TextEncoder().encode(user.id).slice(0, 64),
        name: user.name,
        displayName: user.name,
      },
      challenge: prepared.challenge,
      pubKeyCredParams: [
        { type: "public-key", alg: -8 },
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
      attestation: "none",
      timeout: 120_000,
      excludeCredentials: exclude.map((id) => ({
        type: "public-key",
        id: fromB64u(id),
      })),
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was created");
  const response = credential.response as AuthenticatorAttestationResponse;
  const publicKey = response.getPublicKey?.();
  if (!publicKey)
    throw new Error(
      "This browser didn't share the passkey's public key, so the workbench can't use it. Try another browser or device.",
    );
  return {
    credentialId: b64u(credential.rawId),
    publicKey: b64u(publicKey),
    algorithm: response.getPublicKeyAlgorithm(),
    clientDataJSON: b64u(response.clientDataJSON),
    authenticatorData: b64u(response.getAuthenticatorData()),
  };
}
/** Signs a prepared challenge with one of the given passkeys. Call it straight from a click. */
export async function signWithPasskey(
  prepared: Prepared,
  allow: string[],
): Promise<PasskeyAssertion> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: prepared.challenge,
      rpId: rpId(),
      allowCredentials: allow.map((id) => ({
        type: "public-key",
        id: fromB64u(id),
      })),
      userVerification: "required",
      timeout: 120_000,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was used");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    credentialId: b64u(credential.rawId),
    clientDataJSON: b64u(response.clientDataJSON),
    authenticatorData: b64u(response.authenticatorData),
    signature: b64u(response.signature),
  };
}
/** Words for what went wrong, including the owner simply cancelling. */
export function passkeyError(error: unknown) {
  const e = error as DOMException;
  if (e?.name === "NotAllowedError")
    return "The passkey wasn't used. It was cancelled or timed out, so nothing happened.";
  if (e?.name === "InvalidStateError")
    return "This device already has a passkey for this workbench.";
  if (e?.name === "SecurityError")
    return "This address can't use passkeys. Open the workbench at its own address, over HTTPS or localhost.";
  return (e as Error)?.message || String(error);
}
