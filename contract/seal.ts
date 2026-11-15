// Sealing a token so only the operations runner can read it: the browser
// encrypts to the runner's intake key (ECDH P-256, HKDF-SHA-256, AES-GCM), and
// the application only ever stores the result. The same code runs in browsers
// and in Node, through WebCrypto.
/** A token as only the runner can read it (ECDH P-256, HKDF, AES-GCM). */
export interface SealedSecret {
  /** The browser's one-off public key. */
  epk: { kty: "EC"; crv: "P-256"; x: string; y: string };
  iv: string;
  /** Ciphertext with its tag, base64url. */
  data: string;
}
export const sealInfo = "workbench-intake/1";
/** Binds a sealed token to its one request, so it can't be moved to another. */
export const sealContext = (requestId: string, platform: string) =>
  `${sealInfo}|${requestId}|${platform}`;

export type IntakeKey = { kty: "EC"; crv: "P-256"; x: string; y: string };
const curve = { name: "ECDH", namedCurve: "P-256" } as const;
const encoder = new TextEncoder();
const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let text = "";
  for (const byte of view) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64url = (text: string) => {
  const plain = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(plain.length);
  for (let i = 0; i < plain.length; i++) bytes[i] = plain.charCodeAt(i);
  return bytes;
};
async function aesKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  context: string,
  usage: "encrypt" | "decrypt",
) {
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    256,
  );
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(sealInfo),
      info: encoder.encode(context),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}
/** Encrypts a secret for the runner, bound to one request on one platform. */
export async function sealSecret(
  intake: IntakeKey,
  secret: string,
  requestId: string,
  platform: string,
): Promise<SealedSecret> {
  const context = sealContext(requestId, platform);
  const runner = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: intake.x, y: intake.y },
    curve,
    false,
    [],
  );
  const own = (await crypto.subtle.generateKey(curve, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const key = await aesKey(own.privateKey, runner, context, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
    key,
    encoder.encode(secret),
  );
  const epk = (await crypto.subtle.exportKey("jwk", own.publicKey)) as {
    x: string;
    y: string;
  };
  return {
    epk: { kty: "EC", crv: "P-256", x: epk.x, y: epk.y },
    iv: b64url(iv),
    data: b64url(data),
  };
}
/** Opens a sealed secret with the runner's private key; throws if altered or moved. */
export async function openSecret(
  privateJwk: JsonWebKey,
  sealed: SealedSecret,
  requestId: string,
  platform: string,
): Promise<string> {
  const context = sealContext(requestId, platform);
  const own = await crypto.subtle.importKey("jwk", privateJwk, curve, false, [
    "deriveBits",
  ]);
  const sender = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: sealed.epk.x, y: sealed.epk.y },
    curve,
    false,
    [],
  );
  const key = await aesKey(own, sender, context, "decrypt");
  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: unb64url(sealed.iv),
      additionalData: encoder.encode(context),
    },
    key,
    unb64url(sealed.data),
  );
  return new TextDecoder().decode(plain);
}
/** A new intake key pair, as the runner keeps it. */
export async function createIntakeKey() {
  const pair = (await crypto.subtle.generateKey(curve, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const { x, y } = privateJwk as { x: string; y: string };
  return {
    privateJwk,
    publicKey: { kty: "EC", crv: "P-256", x, y } as IntakeKey,
  };
}
