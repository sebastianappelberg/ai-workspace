// Secrets that only their recipient can read, with WebCrypto alone, so the
// same code runs in browsers and in Node: JWE compact serialisation, ECDH-ES
// with A256GCM on X25519 (RFC 7516, 7518, 8037), no apu, apv or zip. The
// owner's browser seals platform tokens to the runner's intake key and
// secrets to an app's key; apps seal secret outputs to a one-time key of the
// approving device. The workbench's servers only ever carry the ciphertext.
/** A value sealed as JWE compact serialisation. */
export type SealedSecret = string;
/** An app's public X25519 sealing key. */
export interface SealKey {
  kty: "OKP";
  crv: "X25519";
  kid: string;
  x: string;
}
/** What an X25519 key's RFC 7638 thumbprint hashes. */
export const thumbprintInput = (jwk: { crv: string; kty: string; x: string }) =>
  JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
/** The public half of the runner's intake key. */
export type IntakeKey = { kty: "OKP"; crv: "X25519"; x: string };
export const sealInfo = "workbench-intake/1";
/** Binds a sealed token to its one request, so it can't be moved to another. */
export const sealContext = (requestId: string, platform: string) =>
  `${sealInfo}|${requestId}|${platform}`;

const encoder = new TextEncoder();
export const b64u = (value: ArrayBuffer | Uint8Array) => {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
export const fromB64u = (value: string) =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
const subtle = () => globalThis.crypto.subtle;
export const sha256 = async (text: string) =>
  b64u(await subtle().digest("SHA-256", encoder.encode(text)));
export const sealKeyThumbprint = (key: Pick<SealKey, "crv" | "kty" | "x">) =>
  sha256(thumbprintInput(key));
const lengthPrefixed = (bytes: Uint8Array) => {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
};
/** Concat KDF for ECDH-ES direct with A256GCM: one round of SHA-256. */
async function contentKey(shared: ArrayBuffer, usage: KeyUsage) {
  const parts = [
    new Uint8Array([0, 0, 0, 1]),
    new Uint8Array(shared),
    lengthPrefixed(encoder.encode("A256GCM")),
    lengthPrefixed(new Uint8Array()),
    lengthPrefixed(new Uint8Array()),
    new Uint8Array([0, 0, 1, 0]),
  ];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  const key = await subtle().digest("SHA-256", all);
  return subtle().importKey("raw", key, "AES-GCM", false, [usage]);
}
const publicKey = (x: string) =>
  subtle().importKey("raw", fromB64u(x), { name: "X25519" }, true, []);
/**
 * Seals UTF-8 text to a public key, naming its kid. A `context` goes in the
 * protected header, which the ciphertext authenticates, and must be named
 * again to open it.
 */
export async function seal(
  to: { x: string; kid?: string },
  plaintext: string,
  context?: string,
): Promise<SealedSecret> {
  const ephemeral = (await subtle().generateKey({ name: "X25519" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const shared = await subtle().deriveBits(
    { name: "X25519", public: await publicKey(to.x) },
    ephemeral.privateKey,
    256,
  );
  const epk = b64u(await subtle().exportKey("raw", ephemeral.publicKey));
  const header = b64u(
    encoder.encode(
      JSON.stringify({
        alg: "ECDH-ES",
        enc: "A256GCM",
        ...(to.kid && { kid: to.kid }),
        ...(context !== undefined && { ctx: context }),
        epk: { kty: "OKP", crv: "X25519", x: epk },
      }),
    ),
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(header) },
      await contentKey(shared, "encrypt"),
      encoder.encode(plaintext),
    ),
  );
  const tag = sealed.slice(sealed.length - 16);
  return `${header}..${b64u(iv)}.${b64u(sealed.slice(0, -16))}.${b64u(tag)}`;
}
/**
 * Opens a value sealed to one of this device's keys, for `context` if it was
 * sealed for one. Only the one allowed shape opens; anything else throws, and
 * is never taken as plaintext.
 */
export async function open(
  privateKey: CryptoKey,
  value: string,
  context?: string,
): Promise<string> {
  const parts = value.split(".");
  if (parts.length !== 5 || parts[1] !== "")
    throw new Error("This isn't a sealed value");
  const header = JSON.parse(new TextDecoder().decode(fromB64u(parts[0])));
  if (
    header?.alg !== "ECDH-ES" ||
    header.enc !== "A256GCM" ||
    header.zip !== undefined ||
    header.epk?.kty !== "OKP" ||
    header.epk?.crv !== "X25519"
  )
    throw new Error("This value is sealed some other way");
  if (header.ctx !== context)
    throw new Error("This value was sealed for something else");
  const shared = await subtle().deriveBits(
    { name: "X25519", public: await publicKey(header.epk.x) },
    privateKey,
    256,
  );
  const ciphertext = fromB64u(parts[3]),
    tag = fromB64u(parts[4]);
  const joined = new Uint8Array(ciphertext.length + tag.length);
  joined.set(ciphertext);
  joined.set(tag, ciphertext.length);
  try {
    return new TextDecoder().decode(
      await subtle().decrypt(
        {
          name: "AES-GCM",
          iv: fromB64u(parts[2]),
          additionalData: encoder.encode(parts[0]),
        },
        await contentKey(shared, "decrypt"),
        joined,
      ),
    );
  } catch {
    throw new Error("The sealed value doesn't open");
  }
}
/**
 * A one-time key for a write's secret outputs. Its private half can't be
 * exported, even by this page; only its public half is sent, as `seal`.
 */
export async function outputKey() {
  const pair = (await subtle().generateKey({ name: "X25519" }, false, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const x = b64u(await subtle().exportKey("raw", pair.publicKey));
  return {
    privateKey: pair.privateKey,
    seal: { kty: "OKP" as const, crv: "X25519" as const, x },
  };
}

/** Encrypts a token for the runner, bound to one request on one platform. */
export const sealSecret = (
  intake: IntakeKey,
  secret: string,
  requestId: string,
  platform: string,
) => seal(intake, secret, sealContext(requestId, platform));
/** Opens a sealed token with the runner's private key; throws if altered or moved. */
export async function openSecret(
  privateJwk: JsonWebKey,
  sealed: SealedSecret,
  requestId: string,
  platform: string,
) {
  const key = await subtle().importKey(
    "jwk",
    privateJwk,
    { name: "X25519" },
    false,
    ["deriveBits"],
  );
  return open(key, sealed, sealContext(requestId, platform));
}
/** A new intake key pair, as the runner keeps it. */
export async function createIntakeKey() {
  const pair = (await subtle().generateKey({ name: "X25519" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const privateJwk = await subtle().exportKey("jwk", pair.privateKey);
  return {
    privateJwk,
    publicKey: { kty: "OKP", crv: "X25519", x: privateJwk.x! } as IntakeKey,
  };
}
