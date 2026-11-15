// A software passkey, for tests: real keys and real signatures, laid out as a
// browser sends them, with knobs to make each part wrong.
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  passkeyStatement,
  type PasskeyPurpose,
} from "../contract/approvals.ts";

const b64 = (value: Buffer) => value.toString("base64url");
const sha256 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest();
export const challengeOf = (statement: string) => b64(sha256(statement));
type Faults = {
  origin?: string;
  rpId?: string;
  noVerification?: boolean;
  type?: string;
  crossOrigin?: boolean;
};
export function softwarePasskey(origin: string, kind: "ec" | "ed25519" = "ec") {
  const pair =
    kind === "ec"
      ? generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      : generateKeyPairSync("ed25519");
  const credentialId = randomBytes(16);
  const publicKey = b64(
    (pair.publicKey as KeyObject).export({ format: "der", type: "spki" }),
  );
  const algorithm = kind === "ec" ? -7 : -8;
  const rpIdHash = (f: Faults) => sha256(f.rpId ?? new URL(origin).hostname);
  const clientData = (type: string, statement: string, f: Faults) =>
    Buffer.from(
      JSON.stringify({
        type: f.type ?? type,
        challenge: challengeOf(statement),
        origin: f.origin ?? origin,
        ...(f.crossOrigin && { crossOrigin: true }),
      }),
    );
  return {
    credentialId: b64(credentialId),
    publicKey,
    /** What navigator.credentials.create gives, over a statement. */
    register(statement: string, f: Faults = {}) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(credentialId.length);
      const authenticatorData = Buffer.concat([
        rpIdHash(f),
        Buffer.from([f.noVerification ? 0x41 : 0x45]),
        Buffer.alloc(4),
        Buffer.alloc(16),
        length,
        credentialId,
        Buffer.from([0xa0]),
      ]);
      return {
        credentialId: b64(credentialId),
        publicKey,
        algorithm,
        clientDataJSON: b64(clientData("webauthn.create", statement, f)),
        authenticatorData: b64(authenticatorData),
      };
    },
    /** What navigator.credentials.get gives, over a statement. */
    sign(statement: string, f: Faults = {}) {
      const authenticatorData = Buffer.concat([
        rpIdHash(f),
        Buffer.from([f.noVerification ? 0x01 : 0x05]),
        Buffer.from([0, 0, 0, 1]),
      ]);
      const data = clientData("webauthn.get", statement, f);
      const signed = Buffer.concat([authenticatorData, sha256(data)]);
      return {
        credentialId: b64(credentialId),
        clientDataJSON: b64(data),
        authenticatorData: b64(authenticatorData),
        signature: b64(
          sign(kind === "ec" ? "sha256" : null, signed, pair.privateKey),
        ),
      };
    },
  };
}
export type SoftwarePasskey = ReturnType<typeof softwarePasskey>;
/** A request for one purpose, with what it signs. */
export function passkeyRequest(
  purpose: PasskeyPurpose,
  extra: {
    credentialId?: string;
    publicKey?: string;
    requestId?: string;
    expiresAt?: string;
  } = {},
) {
  const requestId = extra.requestId ?? crypto.randomUUID();
  const expiresAt =
    extra.expiresAt ?? new Date(Date.now() + 5 * 60_000).toISOString();
  return {
    requestId,
    expiresAt,
    statement: passkeyStatement({ purpose, requestId, expiresAt, ...extra }),
  };
}
