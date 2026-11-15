// Secrets between the owner's browser and an app, with WebCrypto alone: JWE
// compact serialisation, ECDH-ES with A256GCM on X25519 (RFC 7516, 7518, 8037),
// no apu, apv or zip. The workbench's servers only ever carry the ciphertext.
// Nothing here touches the page, so it runs in Node's WebCrypto for tests too.
import { thumbprintInput, type SealKey } from "../contract/operations.ts";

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
/** The RFC 7638 thumbprint of an app's sealing key, as statements name it. */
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
/** Seals UTF-8 text to an app's public key, naming its kid. */
export async function seal(
  to: { x: string; kid?: string },
  plaintext: string,
): Promise<string> {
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
 * Opens a value sealed to one of this device's keys. Only the one allowed
 * shape opens; anything else throws, and is never taken as plaintext.
 */
export async function open(
  privateKey: CryptoKey,
  value: string,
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
