// The browser's half of passkeys. Challenges are worked out before the owner
// clicks, because Safari only shows Face ID for a call made straight from the
// click: nothing may be awaited in between. The runner, not this page, checks
// the signatures.
import {
  approveStatement,
  approvalLifetimeMs,
  canonicalJson,
  passkeyStatement,
  type PasskeyAssertion,
  type PasskeyPurpose,
  type PasskeyRegistration,
} from "../contract/approvals.ts";
import {
  itemOperation,
  type ConnectionApprovalView,
} from "../contract/operations.ts";
import { sha256 } from "./seal.ts";
import { accessStatement, type AccessScope } from "../contract/access.ts";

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
/**
 * What approving a batch signs (workbench-approve/1): each item's operation
 * and the hash of its input in canonical JSON, on which connection, resource
 * and address. `inputs` has one per item, null for one left queued, which
 * runs nothing and isn't signed.
 */
export async function prepareApply(
  batch: Pick<
    ConnectionApprovalView,
    "id" | "kind" | "connectionId" | "resourceId" | "baseUrl" | "items"
  >,
  inputs: (Record<string, unknown> | null)[],
  sealKey?: string,
): Promise<Prepared> {
  const expiresAt = expiry();
  const items = await Promise.all(
    batch.items.flatMap((item, index) =>
      item.action === "leave"
        ? []
        : [
            sha256(canonicalJson(inputs[index] ?? {})).then((hash) => ({
              index,
              operation: itemOperation(batch, item),
              hash,
            })),
          ],
    ),
  );
  const statement = approveStatement({
    approvalId: batch.id,
    kind: batch.kind,
    connectionId: batch.connectionId,
    resourceId: batch.resourceId,
    address: batch.baseUrl,
    items,
    ...(sealKey && { sealKey }),
    expiresAt,
  });
  return {
    statement,
    challenge: await digest(statement),
    expiresAt,
    requestId: batch.id,
  };
}
/**
 * What granting access signs (workbench-access/1): the grant, its
 * connection and credential, what it covers and until when. It's prepared
 * before the click, like every other statement.
 */
export async function prepareAccess(a: {
  accessId: string;
  connectionId: string;
  credential: string;
  scope: AccessScope;
  expiresAt: string;
}): Promise<Prepared> {
  const statement = accessStatement(a);
  return {
    statement,
    challenge: await digest(statement),
    expiresAt: a.expiresAt,
    requestId: a.accessId,
  };
}
/** Still worth using: a prepared challenge is renewed well before it expires. */
export const fresh = (p?: Prepared) =>
  !!p && Date.parse(p.expiresAt) - Date.now() > 60_000;

const rpId = () => location.hostname;
/** A passkey a call may use, and how the browser can reach it if known. */
export interface Allowed {
  credentialId: string;
  transports?: string[];
}
const descriptor = (p: Allowed): PublicKeyCredentialDescriptor => ({
  type: "public-key",
  id: fromB64u(p.credentialId),
  ...(p.transports?.length && {
    transports: p.transports as AuthenticatorTransport[],
  }),
});
/** Creates a passkey for this workbench. Call it straight from a click. */
export async function createPasskey(
  prepared: Prepared,
  user: { id: string; name: string },
  exclude: Allowed[],
): Promise<PasskeyRegistration> {
  const publicKey: PublicKeyCredentialCreationOptions & { hints?: string[] } = {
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
    // A passkey for the device in hand, not a phone or a security key.
    hints: ["client-device"],
    attestation: "none",
    timeout: 120_000,
    excludeCredentials: exclude.map(descriptor),
  };
  const credential = (await navigator.credentials.create({
    publicKey,
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error("No passkey was created");
  const response = credential.response as AuthenticatorAttestationResponse;
  const key = response.getPublicKey?.();
  if (!key)
    throw new Error(
      "This browser didn't share the passkey's public key, so the workbench can't use it. Try another browser or device.",
    );
  let transports: string[] = [];
  try {
    transports = response.getTransports?.() ?? [];
  } catch {
    // Only a hint for later; a passkey works without it.
  }
  return {
    credentialId: b64u(credential.rawId),
    publicKey: b64u(key),
    algorithm: response.getPublicKeyAlgorithm(),
    clientDataJSON: b64u(response.clientDataJSON),
    authenticatorData: b64u(response.getAuthenticatorData()),
    ...(transports.length && { transports }),
  };
}
/**
 * Signs a prepared challenge with one of the given passkeys. Call it straight
 * from a click. `phone` asks the browser to offer a phone's passkey first,
 * for one that isn't on this device.
 */
export async function signWithPasskey(
  prepared: Prepared,
  allow: Allowed[],
  options: { phone?: boolean } = {},
): Promise<PasskeyAssertion> {
  const publicKey: PublicKeyCredentialRequestOptions & { hints?: string[] } = {
    challenge: prepared.challenge,
    rpId: rpId(),
    allowCredentials: allow.map(descriptor),
    userVerification: "required",
    timeout: 120_000,
    ...(options.phone && { hints: ["hybrid"] }),
  };
  const credential = (await navigator.credentials.get({
    publicKey,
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
/**
 * A short code for a new passkey, the same on every device, so the owner can
 * tell the one they approve is the one they just made.
 */
export async function matchCode(key: {
  credentialId: string;
  publicKey: string;
}) {
  const hash = await digest(`${key.credentialId}.${key.publicKey}`);
  const n = ((hash[0] << 16) | (hash[1] << 8) | hash[2]) % 1_000_000;
  const text = String(n).padStart(6, "0");
  return `${text.slice(0, 3)} ${text.slice(3)}`;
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
