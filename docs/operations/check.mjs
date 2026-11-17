#!/usr/bin/env node
// Conformance checker for the operations contract. No dependencies: it runs
// wherever Node does, whatever language the app is written in. The workbench
// runs this same code against production.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signBytes,
} from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const contractFormat = "workbench-ops/1";
export const healthStatuses = ["pass", "warn", "fail"];
export const checkName = /^[\w.:-]{1,64}$/;
/** The most lines a page may hold, and how long a line's parts may be. */
export const logPageLimit = 500;
export const logCursorLength = 200;
const logBodyLength = 8192;
const logAttributeCount = 20;
const logAttributeLength = 500;
const tokenLifetime = 60;
/** Queues: how many items a page may hold, and how much of each is kept. */
export const queuePageLimit = 100;
export const queueItemsKept = 500;
export const queuesKept = 10;
const queueId = /^[\w.:-]{1,64}$/;
const queueItemId = 200;
const b64 = (value) => Buffer.from(value).toString("base64url");

/** A public key's id: stable, short and not secret. */
export const keyId = (publicKey) =>
  createHash("sha256").update(publicKey).digest("base64url").slice(0, 16);
export function generateKey() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return { x: jwk.x, d: jwk.d, kid: keyId(jwk.x) };
}
const privateKeyObject = ({ x, d }) =>
  createPrivateKey({
    key: { kty: "OKP", crv: "Ed25519", x, d },
    format: "jwk",
  });
/** Signs one token. `claims` and `header` override the defaults, for tests. */
export function signToken(
  key,
  audience,
  { claims = {}, header = {}, at } = {},
) {
  // A signer keeps its private half and signs itself, as the runner's does.
  if (typeof key.token === "function")
    return key.token(audience, { claims, header, at });
  const issued = Math.floor((at ?? Date.now()) / 1000);
  const body = `${b64(
    JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: key.kid, ...header }),
  )}.${b64(
    JSON.stringify({
      iss: "workbench",
      aud: audience,
      iat: issued,
      exp: issued + tokenLifetime,
      jti: randomUUID(),
      ...claims,
    }),
  )}`;
  return `${body}.${signBytes(null, Buffer.from(body), privateKeyObject(key)).toString("base64url")}`;
}
/** A request body's hash as a write's `bdh` claim names it. */
export const bodyHash = (body) =>
  createHash("sha256").update(body).digest("base64url");
/**
 * A token for one write: it names the method, the path below the base URL,
 * the Idempotency-Key and the hash of the exact body, so it can't be used for
 * any other request or input. Without `body` it has no `bdh`, for tests.
 */
export const signWrite = (
  key,
  audience,
  path,
  idempotencyKey,
  body,
  options = {},
) =>
  signToken(key, audience, {
    ...options,
    claims: {
      htm: "POST",
      htu: path,
      idk: idempotencyKey,
      ...(body !== undefined && { bdh: bodyHash(body) }),
      ...options.claims,
    },
  });

// Secrets: JWE compact serialisation, ECDH-ES with A256GCM on X25519 keys
// (RFC 7516, 7518 and 8037), with no apu, apv or zip. node:crypto is enough.
const jweAlg = "ECDH-ES";
const jweEnc = "A256GCM";
const sealKid = /^[\w.:-]{1,64}$/;
const lengthPrefixed = (bytes) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};
/** Concat KDF (NIST SP 800-56A) for ECDH-ES direct: one round of SHA-256. */
const contentKey = (shared) =>
  createHash("sha256")
    .update(Buffer.from([0, 0, 0, 1]))
    .update(shared)
    .update(lengthPrefixed(Buffer.from(jweEnc)))
    .update(lengthPrefixed(Buffer.alloc(0)))
    .update(lengthPrefixed(Buffer.alloc(0)))
    .update(Buffer.from([0, 0, 1, 0]))
    .digest();
const x25519Public = (x) =>
  createPublicKey({ key: { kty: "OKP", crv: "X25519", x }, format: "jwk" });
/** Whether a value is a public X25519 key: 32 bytes of base64url. */
export const isX25519 = (jwk) =>
  isObject(jwk) &&
  jwk.kty === "OKP" &&
  jwk.crv === "X25519" &&
  typeof jwk.x === "string" &&
  /^[\w-]{43}$/.test(jwk.x) &&
  Buffer.from(jwk.x, "base64url").length === 32;
/** A new sealing key: the app keeps `d` outside its database and backups. */
export function generateSealKey(kid = keyId(randomUUID())) {
  const { privateKey } = generateKeyPairSync("x25519");
  const { x, d } = privateKey.export({ format: "jwk" });
  return { kty: "OKP", crv: "X25519", kid, x, d };
}
/** The RFC 7638 thumbprint of a public X25519 key, as a statement names it. */
export const sealThumbprint = (jwk) =>
  createHash("sha256")
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x }))
    .digest("base64url");
/** Seals UTF-8 text to a public X25519 key, naming `kid` if given. */
export function sealValue(publicJwk, plaintext, kid = publicJwk.kid) {
  const ephemeral = generateKeyPairSync("x25519");
  const shared = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: x25519Public(publicJwk.x),
  });
  const epk = ephemeral.publicKey.export({ format: "jwk" });
  const header = b64(
    JSON.stringify({
      alg: jweAlg,
      enc: jweEnc,
      ...(kid && { kid }),
      epk: { kty: "OKP", crv: "X25519", x: epk.x },
    }),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", contentKey(shared), iv);
  cipher.setAAD(Buffer.from(header, "ascii"));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(plaintext, "utf8")),
    cipher.final(),
  ]);
  return `${header}..${iv.toString("base64url")}.${ciphertext.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
}
/**
 * A sealed value's protected header, if it has the one shape the contract
 * allows: five parts, no encrypted key, ECDH-ES and A256GCM on X25519, no zip.
 */
export function sealedHeader(value) {
  // Within a write's output, which is under 1 MB.
  if (typeof value !== "string" || value.length > 1024 * 1024) return undefined;
  const parts = value.split(".");
  if (parts.length !== 5 || parts[1] !== "") return undefined;
  if (!parts.every((part) => /^[\w-]*$/.test(part))) return undefined;
  let header;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (
    !isObject(header) ||
    header.alg !== jweAlg ||
    header.enc !== jweEnc ||
    header.zip !== undefined ||
    header.apu !== undefined ||
    header.apv !== undefined ||
    (header.kid !== undefined &&
      (typeof header.kid !== "string" || !sealKid.test(header.kid))) ||
    !isX25519(header.epk)
  )
    return undefined;
  if (
    Buffer.from(parts[2], "base64url").length !== 12 ||
    Buffer.from(parts[4], "base64url").length !== 16
  )
    return undefined;
  return header;
}
/**
 * Opens a sealed value with a private X25519 key. Anything else than the one
 * allowed shape, a different `kid` when one is expected, or a value that
 * doesn't decrypt, throws: none of them is ever treated as plaintext.
 */
export function openValue(privateJwk, value, { kid } = {}) {
  const header = sealedHeader(value);
  if (!header) throw new Error("This isn't a sealed value");
  if (kid !== undefined && header.kid !== kid)
    throw new Error("This value was sealed to another key");
  const [protectedHeader, , iv, ciphertext, tag] = value.split(".");
  const shared = diffieHellman({
    privateKey: createPrivateKey({
      key: {
        kty: "OKP",
        crv: "X25519",
        x: privateJwk.x,
        d: privateJwk.d,
      },
      format: "jwk",
    }),
    publicKey: x25519Public(header.epk.x),
  });
  const decipher = createDecipheriv(
    "aes-256-gcm",
    contentKey(shared),
    Buffer.from(iv, "base64url"),
  );
  decipher.setAAD(Buffer.from(protectedHeader, "ascii"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  try {
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("The sealed value doesn't open");
  }
}
const tamper = (token) => {
  const [header, payload, signature] = token.split(".");
  const bytes = Buffer.from(signature, "base64url");
  bytes[0] ^= 1;
  return `${header}.${payload}.${bytes.toString("base64url")}`;
};
/** Tokens a conforming app must refuse, and why. */
function badTokens(key, audience) {
  const other = generateKey();
  const stale = Date.now() - 600_000;
  const unsigned = `${b64(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64(
    JSON.stringify({
      iss: "workbench",
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + tokenLifetime,
    }),
  )}.`;
  const hmacBody = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT", kid: key.kid }))}.${b64(
    JSON.stringify({
      iss: "workbench",
      aud: audience,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + tokenLifetime,
    }),
  )}`;
  return [
    { what: "no token at all", token: undefined },
    { what: "an unsigned token (alg none)", token: unsigned },
    {
      what: "an HS256 token signed with the public key",
      token: `${hmacBody}.${createHmac("sha256", key.x).update(hmacBody).digest("base64url")}`,
    },
    {
      what: "a token signed by a different key",
      token: signToken({ ...other, kid: key.kid }, audience),
    },
    {
      what: "a token with a damaged signature",
      token: tamper(signToken(key, audience)),
    },
    {
      what: "a token for a different audience",
      token: signToken(key, `${audience}/other`),
    },
    {
      what: "an expired token",
      token: signToken(key, audience, { at: stale }),
      code: "clock_skew",
    },
    {
      what: "a token issued in the future",
      token: signToken(key, audience, { at: Date.now() + 600_000 }),
      code: "clock_skew",
    },
  ];
}
const readJson = async (response) => {
  try {
    return JSON.parse(await response.text());
  } catch {
    return undefined;
  }
};
/** Why a health document breaks the contract, or an empty list. */
export function healthProblems(body) {
  const problems = [];
  if (!body || typeof body !== "object" || Array.isArray(body))
    return ["GET /health must answer a JSON object."];
  if (!healthStatuses.includes(body.status))
    problems.push('Health "status" must be "pass", "warn" or "fail".');
  if (body.checks === undefined) return problems;
  if (
    typeof body.checks !== "object" ||
    Array.isArray(body.checks) ||
    !body.checks
  )
    return [...problems, 'Health "checks" must be an object of named lists.'];
  const names = Object.keys(body.checks);
  if (names.length > 50) problems.push("Health reports more than 50 checks.");
  for (const name of names) {
    if (!checkName.test(name))
      problems.push(
        `Health check name "${name.slice(0, 80)}" has characters the contract doesn't allow.`,
      );
    const list = body.checks[name];
    if (!Array.isArray(list) || !list.length) {
      problems.push(
        `Health check "${name.slice(0, 80)}" must be a non-empty list.`,
      );
      continue;
    }
    if (!healthStatuses.includes(list[0]?.status))
      problems.push(
        `Health check "${name.slice(0, 80)}" needs a "status" of "pass", "warn" or "fail".`,
      );
  }
  return problems;
}
/** What a health document says, in the shape the workbench records. */
export function healthChecks(body) {
  return Object.entries(body.checks ?? {})
    .slice(0, 50)
    .filter(([name, list]) => checkName.test(name) && Array.isArray(list))
    .map(([id, list]) => {
      const item = list[0] ?? {};
      return {
        id,
        status: item.status,
        ...(["number", "string"].includes(typeof item.observedValue) && {
          value:
            typeof item.observedValue === "string"
              ? item.observedValue.slice(0, 200)
              : item.observedValue,
        }),
        ...(typeof item.observedUnit === "string" && {
          unit: item.observedUnit.slice(0, 40),
        }),
        ...(typeof item.output === "string" && {
          output: item.output.slice(0, 2000),
        }),
      };
    })
    .filter((check) => healthStatuses.includes(check.status));
}
const usableCursor = (cursor) =>
  typeof cursor === "string" &&
  cursor.length > 0 &&
  cursor.length <= logCursorLength;
const logSeverities = {
  TRACE: 1,
  DEBUG: 5,
  INFO: 9,
  NOTICE: 10,
  WARN: 13,
  WARNING: 13,
  ERROR: 17,
  CRITICAL: 21,
  FATAL: 21,
};
/** Why a page of logs breaks the contract, or an empty list. */
export function logsProblems(body) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return ["GET /logs must answer a JSON object."];
  if (!Array.isArray(body.lines)) return ['Logs need a "lines" list.'];
  const problems = [];
  if (body.lines.length > logPageLimit)
    problems.push(`Logs answered more than ${logPageLimit} lines.`);
  if (body.gap !== undefined && typeof body.gap !== "boolean")
    problems.push('Logs "gap" must be true or false.');
  for (const line of body.lines.slice(0, 20)) {
    if (!usableCursor(line?.cursor))
      problems.push(
        `A log line needs a "cursor" string of 1 to ${logCursorLength} characters.`,
      );
    if (typeof line?.time !== "string" || Number.isNaN(Date.parse(line.time)))
      problems.push('A log line needs a "time" in RFC 3339.');
    if (
      !Number.isInteger(line?.severityNumber) ||
      line.severityNumber < 1 ||
      line.severityNumber > 24
    )
      problems.push('A log line needs a "severityNumber" from 1 to 24.');
    if (typeof line?.body !== "string")
      problems.push('A log line needs a "body" string.');
    if (
      line?.attributes !== undefined &&
      (typeof line.attributes !== "object" ||
        !line.attributes ||
        Array.isArray(line.attributes))
    )
      problems.push('A log line\'s "attributes" must be an object.');
    if (problems.length) break;
  }
  return problems;
}
// Colour codes and control characters mean nothing once stored; newlines do.
const plainText = (text) =>
  text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
const attributeValue = (value) =>
  plainText(
    typeof value === "string" ? value : (JSON.stringify(value) ?? ""),
  ).slice(0, logAttributeLength);
/**
 * A page's lines, in the shape the workbench records: named fields only, each
 * clipped. One odd line shouldn't stop a stream, so anything but its cursor can
 * fall back. Without cursors the stream can't resume, so that's `undefined`.
 */
export function logLines(body, receivedAt = new Date().toISOString()) {
  if (!Array.isArray(body?.lines)) return undefined;
  if (!body.lines.every((line) => usableCursor(line?.cursor))) return undefined;
  return body.lines.slice(0, logPageLimit).map((line) => {
    const at = typeof line.time === "string" ? Date.parse(line.time) : NaN;
    const text =
      typeof line.severityText === "string"
        ? plainText(line.severityText).slice(0, 20)
        : undefined;
    const severity =
      Number.isInteger(line.severityNumber) &&
      line.severityNumber >= 1 &&
      line.severityNumber <= 24
        ? line.severityNumber
        : (logSeverities[text?.toUpperCase()] ?? 0);
    const attributes =
      line.attributes &&
      typeof line.attributes === "object" &&
      !Array.isArray(line.attributes)
        ? Object.entries(line.attributes).slice(0, logAttributeCount)
        : [];
    return {
      cursor: line.cursor,
      time: Number.isNaN(at) ? receivedAt : new Date(at).toISOString(),
      severity,
      ...(text && { severityText: text }),
      body: plainText(
        typeof line.body === "string"
          ? line.body
          : (JSON.stringify(line.body) ?? ""),
      ).slice(0, logBodyLength),
      ...(attributes.length && {
        attributes: Object.fromEntries(
          attributes.map(([name, value]) => [
            name.slice(0, 64),
            attributeValue(value),
          ]),
        ),
      }),
    };
  });
}
const isObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** Why a list of queues breaks the contract, or an empty list. */
export function queuesProblems(body) {
  if (!isObject(body)) return ["GET /queues must answer a JSON object."];
  if (!Array.isArray(body.queues)) return ['Queues need a "queues" list.'];
  const problems = [];
  if (body.queues.length > queuesKept)
    problems.push(`The app lists more than ${queuesKept} queues.`);
  for (const queue of body.queues) {
    if (typeof queue?.id !== "string" || !queueId.test(queue.id))
      problems.push(
        'A queue needs an "id" of letters, digits, "_", ".", ":" or "-", up to 64 characters.',
      );
    if (typeof queue?.title !== "string" || !queue.title)
      problems.push('A queue needs a "title".');
    if (!Number.isInteger(queue?.open) || queue.open < 0)
      problems.push('A queue needs "open", the number of open items.');
    if (problems.length) break;
  }
  return problems;
}
const fieldProblems = (fields, where) => {
  if (fields === undefined) return [];
  if (!Array.isArray(fields)) return [`${where} "fields" must be a list.`];
  return fields.some(
    (f) => typeof f?.label !== "string" || typeof f?.value !== "string",
  )
    ? [`Each of ${where} "fields" needs a "label" and a "value" string.`]
    : [];
};
/** Why a page of a queue's items breaks the contract, or an empty list. */
export function queuePageProblems(body) {
  if (!isObject(body)) return ["GET /queues/{id} must answer a JSON object."];
  if (!Array.isArray(body.items))
    return ['A queue page needs an "items" list.'];
  const problems = [];
  if (body.items.length > queuePageLimit)
    problems.push(`A queue page answered more than ${queuePageLimit} items.`);
  if (body.next !== undefined && (typeof body.next !== "string" || !body.next))
    problems.push('A queue page\'s "next" must be a non-empty string.');
  for (const item of body.items.slice(0, 20)) {
    if (
      typeof item?.id !== "string" ||
      !item.id ||
      item.id.length > queueItemId
    )
      problems.push(
        `A queue item needs an "id" string of 1 to ${queueItemId} characters.`,
      );
    if (typeof item?.title !== "string")
      problems.push('A queue item needs a "title".');
    problems.push(...fieldProblems(item?.fields, "an item's"));
    if (item?.sections !== undefined)
      if (!Array.isArray(item.sections))
        problems.push('An item\'s "sections" must be a list.');
      else
        for (const section of item.sections)
          problems.push(
            ...(typeof section?.title !== "string"
              ? ['Each section needs a "title".']
              : fieldProblems(section.fields ?? [], "a section's")),
          );
    if (!Array.isArray(item?.actions))
      problems.push(
        'A queue item needs an "actions" list, empty if nothing may be done.',
      );
    else if (
      item.actions.some(
        (a) =>
          typeof a?.id !== "string" ||
          !queueId.test(a.id) ||
          a.id === "leave" ||
          typeof a?.label !== "string",
      )
    )
      problems.push(
        'Each action needs an "id" (letters, digits, "_", ".", ":" or "-", not "leave") and a "label".',
      );
    if (problems.length) break;
  }
  return problems;
}
const text = (value, max) =>
  typeof value === "string" ? plainText(value).slice(0, max) : undefined;
const fieldKinds = ["text", "url", "time"];
const fieldsOf = (list, max) =>
  (Array.isArray(list) ? list : [])
    .filter((f) => typeof f?.label === "string" && typeof f?.value === "string")
    .slice(0, max)
    .map((f) => ({
      label: text(f.label, 100),
      value: text(f.value, 500),
      ...(fieldKinds.includes(f.kind) && { kind: f.kind }),
    }));
/** The queues an app lists, in the shape the workbench records. */
export function queueList(body) {
  if (!Array.isArray(body?.queues)) return undefined;
  return body.queues
    .filter((q) => typeof q?.id === "string" && queueId.test(q.id))
    .slice(0, queuesKept)
    .map((q) => ({
      id: q.id,
      title: text(q.title, 200) || q.id,
      open: Number.isInteger(q.open) && q.open >= 0 ? q.open : 0,
    }));
}
/**
 * A page's items in the shape the workbench records: named fields only, each
 * clipped, so nothing else an app returns goes further.
 */
export function queueItems(body) {
  if (!Array.isArray(body?.items)) return undefined;
  return body.items
    .filter(
      (item) =>
        typeof item?.id === "string" &&
        item.id.length > 0 &&
        item.id.length <= queueItemId,
    )
    .slice(0, queuePageLimit)
    .map((item) => ({
      id: item.id,
      title: text(item.title, 300) || item.id,
      ...(typeof item.summary === "string" && {
        summary: text(item.summary, 1000),
      }),
      ...(typeof item.updatedAt === "string" &&
        !Number.isNaN(Date.parse(item.updatedAt)) && {
          updatedAt: new Date(item.updatedAt).toISOString(),
        }),
      fields: fieldsOf(item.fields, 10),
      sections: (Array.isArray(item.sections) ? item.sections : [])
        .filter((section) => typeof section?.title === "string")
        .slice(0, 4)
        .map((section) => ({
          title: text(section.title, 200),
          fields: fieldsOf(section.fields, 20),
        })),
      actions: (Array.isArray(item.actions) ? item.actions : [])
        .filter(
          (a) =>
            typeof a?.id === "string" &&
            queueId.test(a.id) &&
            a.id !== "leave" &&
            typeof a?.label === "string",
        )
        .slice(0, 8)
        .map((a) => ({
          id: a.id,
          label: text(a.label, 100) || a.id,
          reversible: a.reversible === true,
        })),
    }));
}
// Operations: what an app's admins can do, with typed input. The catalogue's
// schemas are a subset of JSON Schema that a form can always be drawn from; an
// operation outside it is kept, marked unavailable, rather than guessed at.
export const operationsKept = 200;
export const operationFieldsMax = 50;
export const catalogueBytes = 512 * 1024;
export const writeBodyBytes = 256 * 1024;
export const outputBytes = 1024 * 1024;
export const operationId = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
export const fieldName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const operationResults = [
  "done",
  "already_done",
  "conflict",
  "refused",
  "unknown",
];
/** The path of an operation below the base URL. Its id needs no encoding. */
export const operationPath = (id) => `/operations/${id}`;
const fieldFormats = ["date", "date-time", "uri"];
const enumMax = 100;
const arrayMax = 100;
const safeInteger = (value) => Number.isSafeInteger(value);
const finite = (value) => typeof value === "number" && Number.isFinite(value);
class Unavailable extends Error {}
const refuse = (message) => {
  throw new Unavailable(message);
};
const only = (schema, allowed, where) => {
  for (const keyword of Object.keys(schema))
    if (!allowed.includes(keyword))
      refuse(
        `${where} uses "${keyword.slice(0, 40)}", which isn't in the subset the workbench can draw`,
      );
};
const lengthLimits = (schema, where, out) => {
  for (const keyword of ["minLength", "maxLength"])
    if (schema[keyword] !== undefined) {
      if (!safeInteger(schema[keyword]) || schema[keyword] < 0)
        refuse(`${where}'s "${keyword}" must be a whole number`);
      out[keyword] = schema[keyword];
    }
  if ((out.minLength ?? 0) > (out.maxLength ?? Infinity))
    refuse(`${where}'s "minLength" is above its "maxLength"`);
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string" || schema.pattern.length > 500)
      refuse(`${where}'s "pattern" must be a string`);
    try {
      new RegExp(schema.pattern, "u");
    } catch {
      refuse(`${where}'s "pattern" isn't a regular expression`);
    }
    out.pattern = schema.pattern;
  }
  if (schema.format !== undefined) {
    if (!fieldFormats.includes(schema.format))
      refuse(`${where}'s "format" must be "date", "date-time" or "uri"`);
    out.format = schema.format;
  }
};
const numberLimits = (schema, where, integer, out) => {
  for (const keyword of ["minimum", "maximum"])
    if (schema[keyword] !== undefined) {
      if (integer ? !safeInteger(schema[keyword]) : !finite(schema[keyword]))
        refuse(
          `${where}'s "${keyword}" must be ${integer ? "a whole number within ±(2^53 − 1)" : "a number"}`,
        );
      out[keyword] = schema[keyword];
    }
  if ((out.minimum ?? -Infinity) > (out.maximum ?? Infinity))
    refuse(`${where}'s "minimum" is above its "maximum"`);
};
const enumValues = (schema, where) => {
  const values = schema.enum;
  if (!Array.isArray(values) || !values.length || values.length > enumMax)
    refuse(`${where}'s "enum" must list 1 to ${enumMax} values`);
  const strings = values.every((v) => typeof v === "string" && v.length <= 200);
  const integers = values.every(safeInteger);
  if (!strings && !integers)
    refuse(`${where}'s "enum" must be all strings or all whole numbers`);
  if (new Set(values).size !== values.length)
    refuse(`${where}'s "enum" lists a value twice`);
  if (
    schema.type !== undefined &&
    schema.type !== (strings ? "string" : "integer")
  )
    refuse(`${where}'s "type" doesn't match its "enum"`);
  return values;
};
/** One value against one normalised field or array item: why not, or nothing. */
export function valueProblem(field, value) {
  const kind = field.kind;
  if (kind === "enum")
    return field.values.includes(value)
      ? undefined
      : "isn't one of the choices";
  if (kind === "boolean")
    return typeof value === "boolean" ? undefined : "must be true or false";
  if (kind === "integer" || kind === "number") {
    if (kind === "integer" ? !safeInteger(value) : !finite(value))
      return kind === "integer" ? "must be a whole number" : "must be a number";
    if (field.minimum !== undefined && value < field.minimum)
      return `must be at least ${field.minimum}`;
    if (field.maximum !== undefined && value > field.maximum)
      return `must be at most ${field.maximum}`;
    return undefined;
  }
  if (kind === "string") {
    if (typeof value !== "string") return "must be text";
    const length = [...value].length;
    if (field.minLength !== undefined && length < field.minLength)
      return `must be at least ${field.minLength} characters`;
    if (field.maxLength !== undefined && length > field.maxLength)
      return `must be at most ${field.maxLength} characters`;
    if (
      field.pattern !== undefined &&
      !new RegExp(field.pattern, "u").test(value)
    )
      return "doesn't have the expected form";
    if (field.format === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value))
      return "must be a date such as 2026-11-08";
    if (
      field.format === "date-time" &&
      (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(
        value,
      ) ||
        Number.isNaN(Date.parse(value)))
    )
      return "must be a date and time with its offset, such as 2026-11-08T12:00:00Z";
    if (field.format === "uri") {
      try {
        new URL(value);
      } catch {
        return "must be a full address";
      }
    }
    return undefined;
  }
  if (kind === "array") {
    if (!Array.isArray(value)) return "must be a list";
    if (value.length > field.maxItems)
      return `may hold at most ${field.maxItems} values`;
    if (field.minItems !== undefined && value.length < field.minItems)
      return `needs at least ${field.minItems} values`;
    for (const item of value) {
      const wrong = valueProblem(field.items, item);
      if (wrong) return `has a value that ${wrong}`;
    }
    return undefined;
  }
  return "can't be checked";
}
function itemOf(schema, where) {
  if (!isObject(schema)) refuse(`${where}'s "items" must be an object`);
  if (schema.enum !== undefined) {
    only(schema, ["enum", "type"], where);
    return { kind: "enum", values: enumValues(schema, where) };
  }
  if (schema.type === "string") {
    only(
      schema,
      ["type", "minLength", "maxLength", "pattern", "format"],
      where,
    );
    const out = { kind: "string" };
    lengthLimits(schema, where, out);
    return out;
  }
  if (schema.type === "integer") {
    only(schema, ["type", "minimum", "maximum"], where);
    const out = { kind: "integer" };
    numberLimits(schema, where, true, out);
    return out;
  }
  refuse(`${where} must be strings, whole numbers or choices`);
}
/** One property as a field to draw, or why it can't be drawn. */
function fieldOf(name, schema, required, write) {
  const where = `The property "${name}"`;
  if (!isObject(schema)) refuse(`${where} must be an object`);
  const out = { name, required };
  for (const keyword of ["title", "description"])
    if (schema[keyword] !== undefined) {
      if (typeof schema[keyword] !== "string")
        refuse(`${where}'s "${keyword}" must be text`);
      out[keyword] = plainText(schema[keyword]).slice(
        0,
        keyword === "title" ? 100 : 500,
      );
    }
  const common = ["title", "description", "default"];
  // A keyword outside the subset is named, whatever else the property is.
  only(
    schema,
    [
      ...common,
      "type",
      "enum",
      "minLength",
      "maxLength",
      "pattern",
      "format",
      "x-secret",
      "minimum",
      "maximum",
      "items",
      "minItems",
      "maxItems",
    ],
    where,
  );
  if (schema.enum !== undefined) {
    only(schema, [...common, "enum", "type"], where);
    out.kind = "enum";
    out.values = enumValues(schema, where);
  } else if (schema.type === "string") {
    only(
      schema,
      [
        ...common,
        "type",
        "minLength",
        "maxLength",
        "pattern",
        "format",
        "x-secret",
      ],
      where,
    );
    out.kind = "string";
    lengthLimits(schema, where, out);
    if (schema["x-secret"] !== undefined) {
      if (typeof schema["x-secret"] !== "boolean")
        refuse(`${where}'s "x-secret" must be true or false`);
      if (schema["x-secret"]) {
        if (!write) refuse(`${where} is secret, but reads take no secrets`);
        if (
          schema.default !== undefined ||
          schema.pattern !== undefined ||
          schema.format !== undefined
        )
          refuse(
            `${where} is secret, so it can't have a default, pattern or format`,
          );
        out.secret = true;
      }
    }
  } else if (schema.type === "integer" || schema.type === "number") {
    only(schema, [...common, "type", "minimum", "maximum"], where);
    out.kind = schema.type;
    numberLimits(schema, where, schema.type === "integer", out);
  } else if (schema.type === "boolean") {
    only(schema, [...common, "type"], where);
    out.kind = "boolean";
  } else if (schema.type === "array") {
    only(schema, [...common, "type", "items", "minItems", "maxItems"], where);
    out.kind = "array";
    if (
      !safeInteger(schema.maxItems) ||
      schema.maxItems < 1 ||
      schema.maxItems > arrayMax
    )
      refuse(`${where} needs a "maxItems" of 1 to ${arrayMax}`);
    out.maxItems = schema.maxItems;
    if (schema.minItems !== undefined) {
      if (
        !safeInteger(schema.minItems) ||
        schema.minItems < 0 ||
        schema.minItems > out.maxItems
      )
        refuse(
          `${where}'s "minItems" must be a whole number up to its "maxItems"`,
        );
      out.minItems = schema.minItems;
    }
    out.items = itemOf(schema.items, `${where}'s items`);
  } else
    refuse(
      `${where} must be a string, integer, number, boolean, enum or array`,
    );
  if (schema.default !== undefined) {
    const wrong = valueProblem(out, schema.default);
    if (wrong) refuse(`${where}'s default ${wrong}`);
    out.default = schema.default;
  }
  return out;
}
/** An operation's input as fields to draw, in the order the app gave them. */
function inputFields(input, write) {
  if (input === undefined) return [];
  if (!isObject(input)) refuse('"input" must be an object schema');
  only(
    input,
    [
      "$schema",
      "title",
      "description",
      "type",
      "properties",
      "required",
      "additionalProperties",
    ],
    '"input"',
  );
  if (input.type !== "object") refuse('"input" must have "type": "object"');
  if (
    input.additionalProperties !== undefined &&
    input.additionalProperties !== false
  )
    refuse('"input" may only set "additionalProperties" to false');
  const properties = input.properties ?? {};
  if (!isObject(properties)) refuse('"input.properties" must be an object');
  const names = Object.keys(properties);
  if (names.length > operationFieldsMax)
    refuse(`"input" has more than ${operationFieldsMax} properties`);
  for (const name of names)
    if (!fieldName.test(name))
      refuse(
        `The property name "${name.slice(0, 64)}" must be letters, digits and "_", starting with a letter or "_"`,
      );
  const required = input.required ?? [];
  if (
    !Array.isArray(required) ||
    required.some(
      (name) => typeof name !== "string" || !names.includes(name),
    ) ||
    new Set(required).size !== required.length
  )
    refuse('"input.required" must list properties it has, once each');
  return names.map((name) =>
    fieldOf(name, properties[name], required.includes(name), write),
  );
}
/**
 * Reads an app's catalogue: each operation normalised to fields a form can
 * draw, and each problem in a sentence. Only named fields go further. An
 * operation outside the subset is kept with `unavailable` saying why; one
 * without a usable id, or a repeated id, is dropped.
 */
export function readCatalogue(body) {
  if (!isObject(body))
    return { problems: ["GET /operations must answer a JSON object."] };
  if (!Array.isArray(body.operations))
    return { problems: ['The catalogue needs an "operations" list.'] };
  const problems = [];
  if (body.operations.length > operationsKept)
    problems.push(
      `The catalogue lists more than ${operationsKept} operations.`,
    );
  let sealKey;
  if (body.sealKey !== undefined) {
    if (
      isX25519(body.sealKey) &&
      typeof body.sealKey.kid === "string" &&
      sealKid.test(body.sealKey.kid)
    )
      sealKey = {
        kty: "OKP",
        crv: "X25519",
        kid: body.sealKey.kid,
        x: body.sealKey.x,
      };
    else
      problems.push(
        '"sealKey" must be a public X25519 JWK with "kty", "crv", "kid" (up to 64 letters, digits, "_", ".", ":" or "-") and a 32-byte "x".',
      );
  }
  const seen = new Set();
  const operations = [];
  for (const op of body.operations.slice(0, operationsKept)) {
    if (
      !isObject(op) ||
      typeof op.id !== "string" ||
      !operationId.test(op.id)
    ) {
      problems.push(
        `An operation needs an "id" of lowercase letters, digits, "_", ".", ":" or "-", starting with a letter or digit, up to 64 characters${typeof op?.id === "string" ? `, not "${op.id.slice(0, 64)}"` : ""}.`,
      );
      continue;
    }
    if (seen.has(op.id)) {
      problems.push(`The operation "${op.id}" is listed twice.`);
      continue;
    }
    seen.add(op.id);
    const write = op.kind === "write";
    const spec = {
      id: op.id,
      title: text(op.title, 100) || op.id,
      ...(typeof op.description === "string" &&
        op.description && { description: text(op.description, 500) }),
      kind: write ? "write" : "read",
      ...(typeof op.group === "string" &&
        op.group && { group: text(op.group, 60) }),
      ...(write && {
        reversible: op.reversible === true,
        destructive: op.destructive !== false,
        // Until it's shown to be well formed, a write counts as external.
        ...(op.external !== undefined &&
          op.external !== false && { external: true }),
      }),
      fields: [],
    };
    try {
      if (op.kind !== "read" && op.kind !== "write")
        refuse('"kind" must be "read" or "write"');
      if (typeof op.title !== "string" || !op.title)
        refuse('It needs a "title"');
      if (op.title.length > 100)
        refuse('Its "title" is longer than 100 characters');
      if (
        op.description !== undefined &&
        (typeof op.description !== "string" || op.description.length > 500)
      )
        refuse('Its "description" must be text of up to 500 characters');
      if (
        op.group !== undefined &&
        (typeof op.group !== "string" || op.group.length > 60)
      )
        refuse('Its "group" must be text of up to 60 characters');
      if (write && typeof op.reversible !== "boolean")
        refuse('A write needs "reversible": true or false');
      if (write && typeof op.destructive !== "boolean")
        refuse('A write needs "destructive": true or false');
      if (op.external !== undefined) {
        if (!write) refuse('A read has no "external"');
        if (typeof op.external !== "boolean")
          refuse('"external" must be true or false');
      }
      spec.fields = inputFields(op.input, write);
      if (op.secretOutputs !== undefined) {
        if (!write) refuse('A read has no "secretOutputs"');
        if (
          !Array.isArray(op.secretOutputs) ||
          op.secretOutputs.length > 20 ||
          op.secretOutputs.some(
            (name) => typeof name !== "string" || !fieldName.test(name),
          ) ||
          new Set(op.secretOutputs).size !== op.secretOutputs.length
        )
          refuse(
            '"secretOutputs" must list up to 20 output property names, once each',
          );
        if (op.secretOutputs.length) spec.secretOutputs = op.secretOutputs;
      }
      if (spec.fields.some((f) => f.secret) && !sealKey)
        refuse(
          'It has a secret input, so the catalogue needs a valid "sealKey"',
        );
    } catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      spec.unavailable = error.message.slice(0, 300);
      problems.push(`The operation "${op.id}": ${spec.unavailable}.`);
    }
    operations.push(spec);
  }
  return {
    problems,
    catalogue: { ...(sealKey && { sealKey }), operations },
  };
}
/** Why an input doesn't fit an operation's fields, by field: empty if it fits. */
export function inputProblems(fields, input, { secrets = "required" } = {}) {
  const problems = [];
  if (!isObject(input)) return [{ message: "The input must be an object." }];
  for (const name of Object.keys(input))
    if (!fields.some((f) => f.name === name))
      problems.push({
        field: name,
        message: `There's no input called "${name}".`,
      });
  for (const field of fields) {
    const value = input[field.name];
    if (field.secret && secrets === "absent") {
      if (value !== undefined)
        problems.push({
          field: field.name,
          message: `${field.title ?? field.name} is secret: leave it empty for the owner.`,
        });
      continue;
    }
    if (value === undefined || value === null || value === "") {
      if (field.required && !(field.secret && secrets === "absent"))
        problems.push({
          field: field.name,
          message: `${field.title ?? field.name} is required.`,
        });
      continue;
    }
    if (field.secret && secrets === "sealed") {
      if (!sealedHeader(value))
        problems.push({
          field: field.name,
          message: `${field.title ?? field.name} must be sealed.`,
        });
      continue;
    }
    const wrong = valueProblem(field, value);
    if (wrong)
      problems.push({
        field: field.name,
        message: `${field.title ?? field.name} ${wrong}.`,
      });
  }
  return problems;
}
/**
 * A read's input as its query: one parameter per property with a value,
 * numbers as in JSON, booleans as true or false, an array repeated.
 */
export function operationQuery(input) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(input ?? {})) {
    if (value === undefined || value === null || value === "") continue;
    for (const item of Array.isArray(value) ? value : [value])
      query.append(
        name,
        typeof item === "string" ? item : JSON.stringify(item),
      );
  }
  return query.toString();
}

export const actionResults = ["done", "already_done", "conflict"];
/** The path of one action below the base URL, as tokens name it. */
export const actionPath = (queue, item, action) =>
  `/queues/${encodeURIComponent(queue)}/items/${encodeURIComponent(item)}/actions/${encodeURIComponent(action)}`;
/**
 * Queues: the list, a page's limit and `next`, and refusals on them. Writes
 * are checked only when asked for, against a development app, because they
 * change things: the workbench never sends one to production to check it.
 */
async function checkQueues(
  url,
  request,
  token,
  { base, key, writes, fetcher },
) {
  const problems = [];
  const notes = [];
  try {
    const listed = await request("/queues", token());
    if (listed.status !== 200) {
      problems.push(
        `GET ${url}/queues answered HTTP ${listed.status} to a valid token.`,
      );
      return { problems, notes, paths: [] };
    }
    const body = await readJson(listed);
    const wrong = queuesProblems(body);
    problems.push(...wrong);
    if (wrong.length || !body.queues.length) {
      if (!wrong.length)
        notes.push("The app lists no queues, so their items weren't checked.");
      return { problems, notes, paths: [] };
    }
    const queue = body.queues[0].id;
    const path = `/queues/${encodeURIComponent(queue)}`;
    const page = async (query) => {
      const response = await request(`${path}?${query}`, token());
      if (response.status !== 200) {
        problems.push(
          `GET ${url}${path}?${query} answered HTTP ${response.status} to a valid token.`,
        );
        return;
      }
      const value = await readJson(response);
      const bad = queuePageProblems(value);
      problems.push(...bad);
      return bad.length ? undefined : value;
    };
    const first = await page("limit=1");
    if (first) {
      if (first.items.length > 1)
        problems.push(
          `GET ${path} answered more items than its \`limit\` allowed.`,
        );
      if (!first.items.length)
        notes.push(
          `The queue "${queue}" has no open items, so paging and actions weren't checked.`,
        );
      else if (first.next) {
        const second = await page(
          `limit=1&after=${encodeURIComponent(first.next)}`,
        );
        if (second?.items.some((item) => item.id === first.items[0].id))
          problems.push(
            `GET ${path} repeated an item on the page after \`next\`.`,
          );
      }
      const item = first.items[0];
      const action = item?.actions?.[0]?.id;
      if (writes && item && action)
        problems.push(
          ...(await checkWrite(
            url,
            { base, key, fetcher },
            queue,
            item.id,
            action,
          )),
        );
      else if (!writes && action)
        notes.push(
          "Actions weren't sent. Run the checker with --writes against a development app to check them.",
        );
    }
    return { problems, notes, paths: ["/queues", path] };
  } catch (error) {
    problems.push(
      `GET ${url}/queues could not be reached: ${error?.message ?? error}`,
    );
    return { problems, notes, paths: [] };
  }
}
/** A write must name itself in its token, and the same key must answer the same. */
async function checkWrite(url, { base, key, fetcher }, queue, item, action) {
  const problems = [];
  const path = actionPath(queue, item, action);
  const body = JSON.stringify({ reason: "Conformance check" });
  const post = (token, idempotencyKey) =>
    fetcher(`${url}${path}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body,
    });
  const idempotencyKey = `check-${randomUUID()}`;
  for (const { what, token } of [
    {
      what: "a read token, which doesn't name the write",
      token: signToken(key, base),
    },
    {
      what: "a token for another action",
      token: signWrite(
        key,
        base,
        actionPath(queue, item, `${action}-other`),
        idempotencyKey,
        body,
      ),
    },
    {
      what: "a token for another Idempotency-Key",
      token: signWrite(key, base, path, `${idempotencyKey}-other`, body),
    },
    {
      what: 'a token without "bdh"',
      token: signWrite(key, base, path, idempotencyKey),
    },
    {
      what: 'a token whose "bdh" is for a different body',
      token: signWrite(key, base, path, idempotencyKey, "{}"),
    },
  ]) {
    const response = await post(token, idempotencyKey);
    if (response.status !== 401)
      problems.push(
        `POST ${url}${path} answered HTTP ${response.status} to ${what}. It must refuse it with 401.`,
      );
  }
  if (problems.length) return problems;
  const answers = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await post(
      signWrite(key, base, path, idempotencyKey, body),
      idempotencyKey,
    );
    const answer = await readJson(response);
    if (response.status !== 200 || !actionResults.includes(answer?.result)) {
      problems.push(
        `POST ${url}${path} must answer 200 with "result" "done", "already_done" or "conflict", not HTTP ${response.status}.`,
      );
      return problems;
    }
    answers.push(answer.result);
  }
  if (answers[0] !== answers[1])
    problems.push(
      `POST ${url}${path} answered "${answers[0]}" and then "${answers[1]}" for the same Idempotency-Key. A repeated key must get the same answer.`,
    );
  return problems;
}
/** A value that fits a field, as small as it can be, for the checker to send. */
function minimalValue(field) {
  if (field.default !== undefined) return field.default;
  if (field.kind === "enum") return field.values[0];
  if (field.kind === "boolean") return false;
  if (field.kind === "integer" || field.kind === "number")
    return Math.min(Math.max(1, field.minimum ?? 1), field.maximum ?? 1);
  if (field.kind === "array")
    return Array.from({ length: field.minItems ?? 0 }, () =>
      minimalValue(field.items),
    );
  if (field.format === "date") return "2026-01-01";
  if (field.format === "date-time") return "2026-01-01T00:00:00Z";
  if (field.format === "uri") return "https://example.com/";
  return "x".repeat(Math.max(field.minLength ?? 1, 1));
}
/** The smallest input an operation takes: its required fields, nothing else. */
export const minimalInput = (fields) =>
  Object.fromEntries(
    fields.filter((f) => f.required).map((f) => [f.name, minimalValue(f)]),
  );
const unknownOperation = "workbench-check-unknown";
/**
 * Operations: the catalogue and the schema subset, then reads with a minimal
 * input, refusals of unknown operations and wrong methods, and with `writes`,
 * one write's claims, its key, and secrets both ways.
 */
async function checkOperations(url, request, token, options) {
  const problems = [];
  const notes = [];
  const paths = [];
  let catalogue;
  try {
    const listed = await request("/operations", token());
    if (listed.status !== 200) {
      problems.push(
        `GET ${url}/operations answered HTTP ${listed.status} to a valid token.`,
      );
      return { problems, notes, paths };
    }
    const raw = await listed.text();
    if (Buffer.byteLength(raw) > catalogueBytes)
      problems.push(
        `GET ${url}/operations answered more than ${catalogueBytes / 1024} KB.`,
      );
    let body;
    try {
      body = JSON.parse(raw);
    } catch {}
    const read = readCatalogue(body);
    problems.push(...read.problems);
    catalogue = read.catalogue;
    paths.push("/operations");
  } catch (error) {
    problems.push(
      `GET ${url}/operations could not be reached: ${error?.message ?? error}`,
    );
    return { problems, notes, paths };
  }
  if (!catalogue) return { problems, notes, paths };
  const usable = catalogue.operations.filter((op) => !op.unavailable);
  const reads = usable.filter((op) => op.kind === "read");
  const writes = usable.filter((op) => op.kind === "write");
  try {
    const unknown = await request(operationPath(unknownOperation), token());
    if (unknown.status !== 404)
      problems.push(
        `GET ${url}${operationPath(unknownOperation)} answered HTTP ${unknown.status}. An unknown operation must answer 404.`,
      );
    // A few reads, as the workbench would run them: each answers an object.
    for (const op of reads.slice(0, 3)) {
      const path = operationPath(op.id);
      const query = operationQuery(minimalInput(op.fields));
      const response = await request(
        `${path}${query ? `?${query}` : ""}`,
        token(),
      );
      const answer = await readJson(response);
      if (
        response.status === 422 &&
        op.fields.some((f) => f.required && f.pattern)
      )
        notes.push(
          `The read "${op.id}" refused the checker's minimal input, which can't follow its "pattern", so its answer wasn't checked.`,
        );
      else if (response.status !== 200 || !isObject(answer?.output))
        problems.push(
          `GET ${url}${path}${query ? `?${query}` : ""} must answer 200 with an "output" object, not HTTP ${response.status}.`,
        );
      if (!paths.includes(path)) paths.push(path);
    }
    if (reads[0]) {
      const op = reads[0];
      const query = operationQuery({
        ...minimalInput(op.fields),
        workbench_check_unknown: "1",
      });
      const path = `${operationPath(op.id)}?${query}`;
      const response = await request(path, token());
      const answer = await readJson(response);
      if (response.status !== 422 || answer?.error?.code !== "invalid_input")
        problems.push(
          `GET ${url}${path} answered HTTP ${response.status}. An input the schema doesn't allow, such as an unknown parameter, must answer 422 with "error.code" "invalid_input".`,
        );
    } else notes.push("The catalogue lists no reads, so none were run.");
    if (writes[0]) {
      const path = operationPath(writes[0].id);
      const response = await request(path, token());
      if (response.status !== 405)
        problems.push(
          `GET ${url}${path} answered HTTP ${response.status}. A write called with GET must answer 405.`,
        );
    }
  } catch (error) {
    problems.push(
      `${url}/operations could not be checked: ${error?.message ?? error}`,
    );
    return { problems, notes, paths };
  }
  if (!writes.length) return { problems, notes, paths };
  if (!options.writes) {
    notes.push(
      "Writes weren't sent. Run the checker with --writes against a development app to check them.",
    );
    return { problems, notes, paths };
  }
  try {
    problems.push(
      ...(await checkOperationWrites(
        url,
        options,
        catalogue,
        reads,
        writes,
        notes,
      )),
    );
  } catch (error) {
    problems.push(
      `Writes to ${url}/operations could not be checked: ${error?.message ?? error}`,
    );
  }
  return { problems, notes, paths };
}
/** Posts one body to an operation, signed for exactly it unless told otherwise. */
const postOperation = (url, { base, key, fetcher }) =>
  async function post(op, body, idempotencyKey, token) {
    const path = operationPath(op);
    const response = await fetcher(`${url}${path}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
        Authorization: `Bearer ${token ?? signWrite(key, base, path, idempotencyKey, body)}`,
      },
      body,
    });
    return { status: response.status, answer: await readJson(response) };
  };
const outputKey = () => {
  const { privateKey } = generateKeyPairSync("x25519");
  const { x, d } = privateKey.export({ format: "jwk" });
  return { kty: "OKP", crv: "X25519", x, d };
};
const writeBody = (input, reason, seal) =>
  JSON.stringify({
    input,
    ...(reason && { reason }),
    ...(seal && { seal: { kty: seal.kty, crv: seal.crv, x: seal.x } }),
  });
const validAnswer = (status, answer) =>
  status === 200 && operationResults.includes(answer?.result);
async function checkOperationWrites(
  url,
  options,
  catalogue,
  reads,
  writes,
  notes,
) {
  const problems = [];
  const { base, key } = options;
  const post = postOperation(url, options);
  const named = options.write?.id;
  const chosen = named
    ? writes.find((op) => op.id === named)
    : writes.find(
        (op) =>
          op.reversible &&
          !op.destructive &&
          !op.external &&
          !op.fields.some((f) => f.secret),
      );
  if (named && !chosen) {
    problems.push(
      `--write names "${named}", which isn't an available write in the catalogue.`,
    );
    return problems;
  }
  if (reads[0]) {
    const path = operationPath(reads[0].id);
    const body = writeBody({}, "Conformance check");
    const k = `check-${randomUUID()}`;
    const { status } = await post(reads[0].id, body, k);
    if (status !== 405)
      problems.push(
        `POST ${url}${path} answered HTTP ${status}. A read called with POST must answer 405.`,
      );
  }
  if (!chosen)
    notes.push(
      "No write is reversible, non-destructive and not external without secret inputs, so the checker didn't send one. Name one with --write <id> --input '{…}'.",
    );
  else {
    const path = operationPath(chosen.id);
    const input =
      named && options.write.input
        ? options.write.input
        : minimalInput(chosen.fields);
    const seal = chosen.secretOutputs ? outputKey() : undefined;
    const body = writeBody(input, "Conformance check", seal);
    const other = writeBody(input, "Conformance check, changed", seal);
    const k = `check-${randomUUID()}`;
    const claims = (claims) =>
      signToken(key, base, {
        claims: {
          htm: "POST",
          htu: path,
          idk: k,
          bdh: bodyHash(body),
          ...claims,
        },
      });
    for (const { what, token } of [
      {
        what: "a read token, which doesn't name the write",
        token: signToken(key, base),
      },
      { what: 'a token without "bdh"', token: signWrite(key, base, path, k) },
      {
        what: 'a token whose "bdh" is for a different body',
        token: signWrite(key, base, path, k, other),
      },
      {
        what: "a token for another operation",
        token: signWrite(key, base, `${path}-other`, k, body),
      },
      {
        what: "a token for another Idempotency-Key",
        token: signWrite(key, base, path, `${k}-other`, body),
      },
      {
        what: 'a token whose "htm" isn\'t POST',
        token: claims({ htm: "PUT" }),
      },
    ]) {
      const { status } = await post(chosen.id, body, k, token);
      if (status !== 401)
        problems.push(
          `POST ${url}${path} answered HTTP ${status} to ${what}. It must refuse it with 401.`,
        );
    }
    if (problems.length) return problems;
    const answers = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const { status, answer } = await post(chosen.id, body, k);
      if (!validAnswer(status, answer)) {
        problems.push(
          `POST ${url}${path} must answer 200 with "result" one of ${operationResults.map((r) => `"${r}"`).join(", ")}, not HTTP ${status}${answer?.result ? ` with "${String(answer.result).slice(0, 40)}"` : ""}.`,
        );
        return problems;
      }
      answers.push(answer);
    }
    if (
      answers[0].result !== answers[1].result ||
      JSON.stringify(answers[0].output ?? null) !==
        JSON.stringify(answers[1].output ?? null)
    )
      problems.push(
        `POST ${url}${path} answered "${answers[0].result}" and then "${answers[1].result}"${answers[0].result === answers[1].result ? " with a different output" : ""} for the same Idempotency-Key and body. A repeated key must get the same answer.`,
      );
    const changed = await post(chosen.id, other, k);
    if (
      !validAnswer(changed.status, changed.answer) ||
      changed.answer.result !== "conflict"
    )
      problems.push(
        `POST ${url}${path} answered ${changed.status === 200 ? `"${String(changed.answer?.result).slice(0, 40)}"` : `HTTP ${changed.status}`} to an Idempotency-Key it already answered, sent with a different body. It must answer "conflict".`,
      );
    if (answers[0].result === "refused")
      notes.push(
        `The write "${chosen.id}" refused the checker's minimal input, so only its claims and key were checked. Name an input it accepts with --input '{…}'.`,
      );
    if (seal)
      problems.push(
        ...secretOutputProblems(url, chosen, answers[0], seal, notes),
      );
  }
  // Secret inputs: plaintext and an unknown key are refused, and a value
  // sealed properly isn't refused for being sealed.
  const secretive = writes.find(
    (op) => !op.destructive && !op.external && op.fields.some((f) => f.secret),
  );
  if (secretive && catalogue.sealKey) {
    const path = operationPath(secretive.id);
    const secrets = secretive.fields.filter((f) => f.secret);
    const plain = Object.fromEntries(
      secretive.fields
        .filter((f) => f.required || f.secret)
        .map((f) => [
          f.name,
          minimalValue({ ...f, minLength: Math.max(f.minLength ?? 0, 12) }),
        ]),
    );
    const seal = secretive.secretOutputs ? outputKey() : undefined;
    const sealedWith = (kid) =>
      Object.fromEntries(
        Object.entries(plain).map(([name, value]) => [
          name,
          secrets.some((f) => f.name === name)
            ? sealValue(catalogue.sealKey, String(value), kid)
            : value,
        ]),
      );
    for (const { what, input } of [
      { what: "a secret sent as plaintext", input: plain },
      {
        what: "a secret sealed to a key the catalogue doesn't name",
        input: sealedWith(`${catalogue.sealKey.kid}-unknown`.slice(0, 64)),
      },
    ]) {
      const { status, answer } = await post(
        secretive.id,
        writeBody(input, "Conformance check", seal),
        `check-${randomUUID()}`,
      );
      if (!validAnswer(status, answer) || answer.result !== "refused")
        problems.push(
          `POST ${url}${path} answered ${status === 200 ? `"${String(answer?.result).slice(0, 40)}"` : `HTTP ${status}`} to ${what}. It must answer "refused".`,
        );
    }
    const { status, answer } = await post(
      secretive.id,
      writeBody(sealedWith(catalogue.sealKey.kid), "Conformance check", seal),
      `check-${randomUUID()}`,
    );
    if (!validAnswer(status, answer))
      problems.push(
        `POST ${url}${path} must answer 200 with a "result" to a properly sealed secret, not HTTP ${status}.`,
      );
    else if (
      answer.result === "refused" &&
      (answer.errors ?? []).some((e) =>
        secrets.some((f) => f.name === e?.field),
      )
    )
      problems.push(
        `POST ${url}${path} refused a secret sealed to its own "sealKey". Check that it opens ECDH-ES with A256GCM, as in the contract's test vector.`,
      );
    else if (seal)
      problems.push(
        ...secretOutputProblems(url, secretive, answer, seal, notes),
      );
  } else if (writes.some((op) => op.fields.some((f) => f.secret)))
    notes.push(
      "Every write with a secret input is destructive or external, so secret inputs weren't sent.",
    );
  // Secret outputs, when the write checked above had none: sent once, opened.
  const revealing = writes.find(
    (op) =>
      op.secretOutputs &&
      !op.destructive &&
      !op.external &&
      !op.fields.some((f) => f.secret),
  );
  if (revealing && revealing !== chosen) {
    const seal = outputKey();
    const { status, answer } = await post(
      revealing.id,
      writeBody(minimalInput(revealing.fields), "Conformance check", seal),
      `check-${randomUUID()}`,
    );
    if (!validAnswer(status, answer))
      problems.push(
        `POST ${url}${operationPath(revealing.id)} must answer 200 with a "result", not HTTP ${status}.`,
      );
    else
      problems.push(
        ...secretOutputProblems(url, revealing, answer, seal, notes),
      );
  }
  return problems;
}
/** Each secret output came back sealed to the checker's key, and opens. */
function secretOutputProblems(url, op, answer, seal, notes) {
  if (answer.result !== "done" && answer.result !== "already_done") {
    notes.push(
      `The write "${op.id}" answered "${answer.result}", so its secret outputs weren't checked.`,
    );
    return [];
  }
  const problems = [];
  for (const name of op.secretOutputs) {
    const value = answer.output?.[name];
    if (value === undefined) continue;
    try {
      openValue(seal, value);
    } catch {
      problems.push(
        `POST ${url}${operationPath(op.id)} answered its secret output "${name}" ${sealedHeader(value) ? "sealed so it doesn't open with the request's \"seal\"" : "unsealed"}. Seal each secret output to the request's "seal".`,
      );
    }
  }
  return problems;
}
/** Paging through logs: limits are kept, `after` excludes itself, gaps are told. */
async function checkLogs(url, request, token) {
  const problems = [];
  const notes = [];
  const page = async (query) => {
    const response = await request(`/logs?${query}`, token());
    if (response.status !== 200) {
      problems.push(
        `GET ${url}/logs?${query} answered HTTP ${response.status} to a valid token.`,
      );
      return;
    }
    const body = await readJson(response);
    const wrong = logsProblems(body);
    problems.push(...wrong);
    return wrong.length ? undefined : body;
  };
  try {
    const first = await page("limit=1");
    if (first) {
      if (first.lines.length > 1)
        problems.push(
          "GET /logs answered more lines than its `limit` allowed.",
        );
      const cursor = first.lines[0]?.cursor;
      if (cursor === undefined)
        notes.push(
          "The app has no log lines yet, so paging through them wasn't checked. Write one and check again.",
        );
      else {
        const next = await page(`limit=1&after=${encodeURIComponent(cursor)}`);
        if (next?.gap)
          problems.push(
            'GET /logs answered "gap" for a cursor it just gave out.',
          );
        if (next?.lines.some((line) => line.cursor === cursor))
          problems.push(
            "GET /logs repeated the line named by `after`. It must answer only lines after it.",
          );
      }
    }
    const lost = await page("limit=1&after=workbench-check-unknown-cursor");
    if (lost && lost.gap !== true)
      problems.push(
        'GET /logs must answer "gap": true for a cursor it can\'t place, and start from its oldest line.',
      );
  } catch (error) {
    problems.push(
      `GET ${url}/logs could not be reached: ${error?.message ?? error}`,
    );
  }
  return { problems, notes };
}
/**
 * Runs every check against a base URL. `fetcher` is how requests leave, so the
 * workbench can send them through its egress guard. Returns the contract as
 * far as it could be read, and each problem in a sentence.
 */
export async function checkContract({
  base,
  key,
  fetcher = fetch,
  writes = false,
  write,
}) {
  const problems = [];
  const url = base.replace(/\/+$/, "");
  const request = (path, token) =>
    fetcher(`${url}${path}`, {
      headers: {
        Accept: "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
    });
  let discovery;
  try {
    discovery = await request("", signToken(key, base));
  } catch (error) {
    return {
      reachable: false,
      outcome: "unreachable",
      problems: [`The app could not be reached: ${error?.message ?? error}`],
    };
  }
  const body = await readJson(discovery);
  if (discovery.status === 401 || discovery.status === 403) {
    const code = body?.error?.code;
    return {
      reachable: true,
      outcome: code === "clock_skew" ? "clock_skew" : "unauthorized",
      problems: [
        code === "clock_skew"
          ? "The app refused a fresh token as outside its time window, so its clock looks wrong."
          : `The app refused a valid token (HTTP ${discovery.status}), so it doesn't trust this key.`,
      ],
    };
  }
  if (discovery.status !== 200)
    return {
      reachable: discovery.status !== 404,
      outcome: "unreachable",
      problems: [
        `GET ${url} answered HTTP ${discovery.status}, not the contract.`,
      ],
    };
  const contract = {};
  const notes = [];
  const offersLogs =
    Array.isArray(body?.capabilities) && body.capabilities.includes("logs");
  const offersQueues =
    Array.isArray(body?.capabilities) && body.capabilities.includes("queues");
  const queues = offersQueues
    ? await checkQueues(url, request, () => signToken(key, base), {
        base,
        key,
        writes,
        fetcher,
      })
    : { problems: [], notes: [], paths: [] };
  const offersOperations =
    Array.isArray(body?.capabilities) &&
    body.capabilities.includes("operations");
  const operations = offersOperations
    ? await checkOperations(url, request, () => signToken(key, base), {
        base,
        key,
        writes,
        write,
        fetcher,
      })
    : { problems: [], notes: [], paths: [] };
  if (!body || typeof body !== "object") {
    problems.push(`GET ${url} must answer a JSON object.`);
  } else {
    if (body.format !== contractFormat)
      problems.push(
        `Discovery "format" must be "${contractFormat}", not ${JSON.stringify(body.format)?.slice(0, 80)}.`,
      );
    else contract.format = body.format;
    if (typeof body.app !== "string" || !body.app)
      problems.push('Discovery needs an "app" name.');
    else contract.app = body.app.slice(0, 200);
    if (typeof body.build === "string")
      contract.build = body.build.slice(0, 200);
    if (
      !Array.isArray(body.capabilities) ||
      !body.capabilities.includes("health")
    )
      problems.push(
        'Discovery "capabilities" must be a list including "health".',
      );
    else
      contract.capabilities = body.capabilities
        .filter((c) => typeof c === "string")
        .slice(0, 20)
        .map((c) => c.slice(0, 50));
  }
  // A token the app should refuse, on every endpoint it could leak from.
  const guarded = [
    "",
    "/health",
    ...(offersLogs ? ["/logs"] : []),
    ...queues.paths,
    ...operations.paths,
  ];
  for (const { what, token, code } of badTokens(key, base)) {
    for (const path of guarded) {
      let response;
      try {
        response = await request(path, token);
      } catch (error) {
        // Not refused isn't the same as refused: this check didn't happen.
        problems.push(
          `GET ${url}${path} could not be checked with ${what}: ${error?.message ?? error}`,
        );
        continue;
      }
      const refused = await readJson(response);
      if (response.status !== 401) {
        problems.push(
          `GET ${url}${path} answered HTTP ${response.status} to ${what}. It must refuse it with 401.`,
        );
        continue;
      }
      if (typeof refused?.error?.code !== "string")
        problems.push(
          `The refusal of ${what} needs the error format {"error":{"code","message"}}.`,
        );
      else if (code && refused.error.code !== code)
        problems.push(
          `The refusal of ${what} should use the code "${code}", not "${String(refused.error.code).slice(0, 40)}".`,
        );
      else if (!code && refused.error.code === "clock_skew")
        problems.push(
          `The app answered clock_skew to ${what}. Only a valid signature may get that answer.`,
        );
      if (problems.length >= 50) break;
    }
  }
  let health;
  try {
    health = await request("/health", signToken(key, base));
  } catch (error) {
    problems.push(
      `GET ${url}/health could not be reached: ${error?.message ?? error}`,
    );
  }
  if (health) {
    if (health.status !== 200)
      problems.push(
        `GET ${url}/health answered HTTP ${health.status} to a valid token.`,
      );
    else problems.push(...healthProblems(await readJson(health)));
  }
  if (offersLogs) {
    const logs = await checkLogs(url, request, () => signToken(key, base));
    problems.push(...logs.problems);
    notes.push(...logs.notes);
  }
  problems.push(...queues.problems);
  notes.push(...queues.notes);
  problems.push(...operations.problems);
  notes.push(...operations.notes);
  return {
    reachable: true,
    outcome: "ok",
    contract,
    problems: problems.slice(0, 50),
    ...(notes.length && { notes }),
  };
}

const main = async (args) => {
  if (args[0] === "keygen" && args[1]) {
    const key = generateKey();
    writeFileSync(args[1], JSON.stringify(key), { mode: 0o600 });
    console.log(
      `Public key to trust in development: ${key.x}\nKey id: ${key.kid}`,
    );
    return 0;
  }
  const at = args.indexOf("--key");
  if (!args[0] || at < 0 || !args[at + 1]) {
    console.error(
      "Usage:\n  node check.mjs keygen dev-key.json\n  node check.mjs <base URL> --key dev-key.json [--writes [--write <operation> --input '<JSON>']]",
    );
    return 2;
  }
  const option = (name) => {
    const at = args.indexOf(name);
    return at < 0 ? undefined : args[at + 1];
  };
  let write;
  if (option("--write")) {
    let input;
    try {
      input = option("--input") ? JSON.parse(option("--input")) : undefined;
    } catch {
      console.error("--input must be a JSON object");
      return 2;
    }
    write = { id: option("--write"), ...(input && { input }) };
  }
  const key = JSON.parse(readFileSync(args[at + 1], "utf8"));
  createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: key.x },
    format: "jwk",
  });
  // Writes change the app's data: only ever against a development app.
  const result = await checkContract({
    base: args[0],
    key,
    writes: args.includes("--writes"),
    write,
  });
  for (const problem of result.problems) console.log(`PROBLEM: ${problem}`);
  for (const note of result.notes ?? []) console.log(`NOTE: ${note}`);
  if (result.problems.length) return 1;
  console.log(`OK: ${result.contract.app} conforms to ${contractFormat}.`);
  return 0;
};
// Run directly, including from a copy with another name or no extension.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
  process.exitCode = await main(process.argv.slice(2));
