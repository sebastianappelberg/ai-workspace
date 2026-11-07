#!/usr/bin/env node
// Conformance checker for the operations contract. No dependencies: it runs
// wherever Node does, whatever language the app is written in. The workbench
// runs this same code against production.
import {
  createHash,
  createPrivateKey,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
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
/**
 * A token for one write: it names the method, the path below the base URL and
 * the Idempotency-Key, so it can't be used for any other request.
 */
export const signWrite = (key, audience, path, idempotencyKey, options = {}) =>
  signToken(key, audience, {
    ...options,
    claims: { htm: "POST", htu: path, idk: idempotencyKey, ...options.claims },
  });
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
  const post = (token, idempotencyKey) =>
    fetcher(`${url}${path}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ reason: "Conformance check" }),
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
      ),
    },
    {
      what: "a token for another Idempotency-Key",
      token: signWrite(key, base, path, `${idempotencyKey}-other`),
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
      signWrite(key, base, path, idempotencyKey),
      idempotencyKey,
    );
    const body = await readJson(response);
    if (response.status !== 200 || !actionResults.includes(body?.result)) {
      problems.push(
        `POST ${url}${path} must answer 200 with "result" "done", "already_done" or "conflict", not HTTP ${response.status}.`,
      );
      return problems;
    }
    answers.push(body.result);
  }
  if (answers[0] !== answers[1])
    problems.push(
      `POST ${url}${path} answered "${answers[0]}" and then "${answers[1]}" for the same Idempotency-Key. A repeated key must get the same answer.`,
    );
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
      "Usage:\n  node check.mjs keygen dev-key.json\n  node check.mjs <base URL> --key dev-key.json [--writes]",
    );
    return 2;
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
