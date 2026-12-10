// A reference implementation of the operations contract, in plain Node with no
// dependencies. Adapt the shape, don't copy the placeholder checks.
// Run: OPS_PUBLIC_KEYS=<key>[,<key>] OPS_LOG_FILE=ops-logs.jsonl OPS_STATE_FILE=ops-state.json OPS_SEAL_KEY_FILE=ops-seal-key.json PORT=8080 node server.ts
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  verify,
} from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";

const port = Number(process.env.PORT || 8080);
const base = process.env.OPS_BASE_URL || `http://127.0.0.1:${port}/ops`;
const path = new URL(base).pathname;
const keys = (process.env.OPS_PUBLIC_KEYS || "")
  .split(",")
  .filter(Boolean)
  .map((x) =>
    createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x },
      format: "jwk",
    }),
  );
const startedAt = new Date().toISOString();

// The log store: a JSON-lines file that survives restarts, trimmed to a cap. A
// capped SQLite table works just as well. Cursors start from the clock, so even
// a lost file never hands out an old cursor for a new line.
type LogLine = {
  cursor: string;
  time: string;
  severityNumber: number;
  severityText: string;
  body: string;
  attributes?: Record<string, string | number | boolean>;
};
const logFile = process.env.OPS_LOG_FILE || "ops-logs.jsonl";
const keepBytes = 32 * 1024 * 1024;
let logBytes = 0;
const logLines: LogLine[] = existsSync(logFile)
  ? readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((text) => {
        logBytes += text.length + 1;
        try {
          return [JSON.parse(text) as LogLine];
        } catch {
          return []; // The last line of a crash can be cut short.
        }
      })
  : [];
let lastCursor = Number(logLines.at(-1)?.cursor ?? Date.now());
/** Call this from the app's logger. Scrub secrets and personal data first. */
function log(
  severityNumber: number,
  severityText: string,
  body: string,
  attributes?: LogLine["attributes"],
) {
  const line: LogLine = {
    cursor: String(++lastCursor),
    time: new Date().toISOString(),
    severityNumber,
    severityText,
    body,
    ...(attributes && { attributes }),
  };
  console.log(`${line.severityText} ${line.body}`);
  const text = `${JSON.stringify(line)}\n`;
  // Synchronous, so the last lines before a crash are on disk.
  appendFileSync(logFile, text);
  logLines.push(line);
  logBytes += text.length;
  if (logBytes > keepBytes) {
    logLines.splice(0, logLines.length >> 1);
    const kept = logLines.map((l) => `${JSON.stringify(l)}\n`).join("");
    writeFileSync(logFile, kept);
    logBytes = kept.length;
  }
}
function logPage(after: string | null, limit: number) {
  const at =
    after === null ? -1 : logLines.findLastIndex((l) => l.cursor === after);
  const gap = after !== null && at < 0;
  return {
    lines: logLines.slice(at + 1, at + 1 + limit),
    ...(gap && { gap: true }),
  };
}
log(9, "INFO", "Started");

// A queue: decisions the app wants made. Here, two placeholder pairs of
// possible duplicates. A real app lists what it already asks its admins.
// Decisions and the answer to each Idempotency-Key are kept in a file, so a
// key resent after a restart still gets the answer it got the first time.
type Decision = {
  result: "done" | "already_done" | "conflict";
  action: string;
};
const stateFile = process.env.OPS_STATE_FILE || "ops-state.json";
const state: {
  decided: Record<string, { action: string; reason?: string }>;
  keys: Record<string, Decision & { at: string }>;
} = existsSync(stateFile)
  ? JSON.parse(readFileSync(stateFile, "utf8"))
  : { decided: {}, keys: {} };
const saveState = () => writeFileSync(stateFile, JSON.stringify(state));
const pairs = [
  { id: "pair-1", a: "Lecture on Kant", b: "Kant lecture" },
  { id: "pair-2", a: "Spinoza reading group", b: "Plato reading group" },
];
const actions = [
  { id: "merge", label: "Merge", reversible: false },
  { id: "reject", label: "Not duplicates", reversible: false },
];
function queueItems() {
  return pairs
    .filter((p) => !state.decided[p.id])
    .map((p) => ({
      id: p.id,
      title: `${p.a} / ${p.b}`,
      fields: [{ label: "Similarity", value: "0.9" }],
      sections: [
        { title: "First", fields: [{ label: "Title", value: p.a }] },
        { title: "Second", fields: [{ label: "Title", value: p.b }] },
      ],
      actions,
    }));
}
function queuePage(after: string | null, limit: number) {
  const items = queueItems();
  const from = after === null ? 0 : items.findIndex((i) => i.id === after) + 1;
  const page = items.slice(from, from + limit);
  return {
    items: page,
    ...(from + limit < items.length && { next: page.at(-1)!.id }),
  };
}
/** Runs an action once per Idempotency-Key, and answers a repeat the same. */
function decide(item: string, action: string, key: string, reason?: string) {
  const known = state.keys[key];
  if (known) return known;
  const pair = pairs.find((p) => p.id === item);
  const decided = state.decided[item];
  const answer: Decision = !pair
    ? { result: "conflict", action }
    : decided
      ? {
          result: decided.action === action ? "already_done" : "conflict",
          action,
        }
      : { result: "done", action };
  if (answer.result === "done") {
    state.decided[item] = { action, ...(reason && { reason }) };
    log(9, "INFO", `Decided ${item}: ${action} by workbench`, { item, action });
  }
  state.keys[key] = { ...answer, at: new Date().toISOString() };
  saveState();
  return answer;
}

// Operations: what the app's admins can do, with typed input. Here a search,
// a setting, accounts and API tokens. A real app lists what its admin pages do.
// Secrets are sealed between the owner's browser and the app: the private
// sealing key stays in a 0600 file, outside the database and its backups.
const sealKeyFile = process.env.OPS_SEAL_KEY_FILE || "ops-seal-key.json";
if (!existsSync(sealKeyFile)) {
  const { privateKey } = generateKeyPairSync("x25519");
  const { x, d } = privateKey.export({ format: "jwk" });
  const kid = `seal-${new Date().toISOString().slice(0, 10)}`;
  writeFileSync(sealKeyFile, JSON.stringify({ kid, x, d }), { mode: 0o600 });
}
const sealKey: { kid: string; x: string; d: string } = JSON.parse(
  readFileSync(sealKeyFile, "utf8"),
);
const b64 = (bytes: Buffer) => bytes.toString("base64url");
/** Concat KDF for ECDH-ES with A256GCM: one round of SHA-256. */
function contentKey(shared: Buffer) {
  const part = (bytes: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  return createHash("sha256")
    .update(Buffer.from([0, 0, 0, 1]))
    .update(shared)
    .update(part(Buffer.from("A256GCM")))
    .update(part(Buffer.alloc(0)))
    .update(part(Buffer.alloc(0)))
    .update(Buffer.from([0, 0, 1, 0]))
    .digest();
}
const x25519 = (x: string) =>
  createPublicKey({ key: { kty: "OKP", crv: "X25519", x }, format: "jwk" });
/** Opens a value sealed to this app's key. Anything else throws. */
function openSealed(value: unknown): string {
  const parts = typeof value === "string" ? value.split(".") : [];
  if (parts.length !== 5 || parts[1] !== "") throw new Error("not sealed");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
  // Only this algorithm and this key, whatever the value asks for.
  if (header.alg !== "ECDH-ES" || header.enc !== "A256GCM" || header.zip)
    throw new Error("wrong algorithm");
  if (header.kid !== sealKey.kid) throw new Error("unknown key");
  if (header.epk?.kty !== "OKP" || header.epk?.crv !== "X25519")
    throw new Error("wrong key type");
  const shared = diffieHellman({
    privateKey: createPrivateKey({
      key: { kty: "OKP", crv: "X25519", x: sealKey.x, d: sealKey.d },
      format: "jwk",
    }),
    publicKey: x25519(header.epk.x),
  });
  const decipher = createDecipheriv(
    "aes-256-gcm",
    contentKey(shared),
    Buffer.from(parts[2], "base64url"),
  );
  decipher.setAAD(Buffer.from(parts[0], "ascii"));
  decipher.setAuthTag(Buffer.from(parts[4], "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(parts[3], "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
/** Seals a secret output to the browser's one-time key, sent as `seal`. */
function sealTo(seal: { x: string }, plaintext: string) {
  const ephemeral = generateKeyPairSync("x25519");
  const shared = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: x25519(seal.x),
  });
  const epk = ephemeral.publicKey.export({ format: "jwk" });
  const header = b64(
    Buffer.from(
      JSON.stringify({
        alg: "ECDH-ES",
        enc: "A256GCM",
        epk: { kty: "OKP", crv: "X25519", x: epk.x },
      }),
    ),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", contentKey(shared), iv);
  cipher.setAAD(Buffer.from(header, "ascii"));
  const text = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return `${header}..${b64(iv)}.${b64(text)}.${b64(cipher.getAuthTag())}`;
}

type Field = {
  type?: "string" | "integer" | "boolean";
  enum?: string[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  "x-secret"?: boolean;
  title?: string;
};
type Operation = {
  id: string;
  title: string;
  description?: string;
  kind: "read" | "write";
  group: string;
  reversible?: boolean;
  destructive?: boolean;
  input: {
    type: "object";
    required?: string[];
    properties: Record<string, Field>;
  };
  secretOutputs?: string[];
};
const catalogue: Operation[] = [
  {
    id: "notes.search",
    title: "Search notes",
    kind: "read",
    group: "Notes",
    input: {
      type: "object",
      properties: {
        q: { type: "string", maxLength: 100 },
        page: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    id: "settings.greeting",
    title: "Set the greeting",
    description: "The line shown above the front page.",
    kind: "write",
    group: "Settings",
    reversible: true,
    destructive: false,
    input: {
      type: "object",
      required: ["greeting"],
      properties: { greeting: { type: "string", maxLength: 80 } },
    },
  },
  {
    id: "accounts.create",
    title: "Create an account",
    kind: "write",
    group: "Accounts",
    reversible: false,
    destructive: false,
    input: {
      type: "object",
      required: ["username", "password", "role"],
      properties: {
        username: { type: "string", pattern: "^[a-z0-9_]{3,20}$" },
        password: { type: "string", "x-secret": true, minLength: 10 },
        role: { enum: ["member", "moderator", "admin"] },
      },
    },
  },
  {
    id: "tokens.mint",
    title: "Mint an API token for an account",
    kind: "write",
    group: "Accounts",
    reversible: true,
    destructive: false,
    input: {
      type: "object",
      required: ["account"],
      properties: {
        account: { type: "integer", minimum: 1 },
        name: { type: "string", maxLength: 40 },
      },
    },
    secretOutputs: ["token"],
  },
  {
    id: "accounts.delete",
    title: "Delete an account",
    kind: "write",
    group: "Accounts",
    reversible: false,
    destructive: true,
    input: {
      type: "object",
      required: ["account"],
      properties: { account: { type: "integer", minimum: 1 } },
    },
  },
];
const notes = Array.from({ length: 25 }, (_, i) => ({
  id: i + 1,
  title: `Note ${i + 1}`,
}));
type FieldError = { field?: string; message: string };
/** Checks an input against an operation's own schema, field by field. */
function inputErrors(op: Operation, input: Record<string, unknown>) {
  const errors: FieldError[] = [];
  const fields = op.input.properties;
  for (const name of Object.keys(input))
    if (!fields[name]) errors.push({ field: name, message: "Unknown input." });
  for (const [name, f] of Object.entries(fields)) {
    const value = input[name];
    if (value === undefined) {
      if (op.input.required?.includes(name))
        errors.push({ field: name, message: "Required." });
      continue;
    }
    const wrong = f.enum
      ? !f.enum.includes(value as string) && "Isn't one of the choices."
      : f.type === "integer"
        ? (!Number.isSafeInteger(value) ||
            (f.minimum !== undefined && (value as number) < f.minimum)) &&
          "Must be a whole number in range."
        : f.type === "string" && f["x-secret"]
          ? false // Checked once opened.
          : typeof value !== "string"
            ? "Must be text."
            : (f.maxLength !== undefined && value.length > f.maxLength) ||
                (f.minLength !== undefined && value.length < f.minLength)
              ? "Has the wrong length."
              : f.pattern && !new RegExp(f.pattern, "u").test(value)
                ? "Doesn't have the expected form."
                : false;
    if (wrong) errors.push({ field: name, message: wrong });
  }
  return errors;
}
/** A read's query as its input, typed by its schema: unknown names fail. */
function readInput(op: Operation, query: URLSearchParams) {
  const input: Record<string, unknown> = {};
  for (const [name, value] of query) {
    const f = op.input.properties[name];
    input[name] = f?.type === "integer" ? Number(value) : value;
  }
  return input;
}
function runRead(_op: Operation, input: Record<string, unknown>) {
  const q = String(input.q ?? "").toLowerCase();
  const page = Number(input.page ?? 1);
  const found = notes.filter((n) => n.title.toLowerCase().includes(q));
  const list = found.slice((page - 1) * 10, page * 10);
  return { notes: list, ...(page * 10 < found.length && { next: page + 1 }) };
}
type Answer = {
  result: "done" | "already_done" | "conflict" | "refused" | "unknown";
  message: string;
  output?: Record<string, unknown>;
  errors?: FieldError[];
};
const opState = state as typeof state & {
  greeting?: string;
  accounts?: { id: number; username: string; role: string; password: string }[];
  tokens?: { id: number; account: number; name?: string; hash: string }[];
  ops?: Record<
    string,
    { operation: string; bdh: string; at: string; answer?: Answer }
  >;
};
opState.accounts ??= [];
opState.tokens ??= [];
opState.ops ??= {};
const hashSecret = (value: string) =>
  scryptSync(value, "reference-salt", 32).toString("base64url");
/**
 * Runs one write once per Idempotency-Key. The key is recorded as started
 * before acting and answered after; here both are saved with the change in
 * one write of the state file, as a database would in one transaction.
 */
function runWrite(
  op: Operation,
  key: string,
  bdh: string,
  body: { input?: unknown; reason?: unknown; seal?: unknown },
): Answer {
  const known = opState.ops![key];
  if (known && (known.operation !== op.id || known.bdh !== bdh))
    return {
      result: "conflict",
      message: "This key was already used for a different request.",
    };
  if (known)
    return (
      known.answer ?? {
        result: "unknown",
        message: "An earlier attempt was interrupted. Check before retrying.",
      }
    );
  const answer = act(op, body);
  opState.ops![key] = {
    operation: op.id,
    bdh,
    at: new Date().toISOString(),
    answer,
  };
  saveState();
  // The trail: what was asked, with each secret replaced, never its value.
  const input = Object.fromEntries(
    Object.entries((body.input ?? {}) as Record<string, unknown>).map(
      ([name, value]) => [
        name,
        op.input.properties[name]?.["x-secret"] ? "[secret]" : value,
      ],
    ),
  );
  log(9, "INFO", `Operation ${op.id} by workbench: ${answer.result}`, {
    operation: op.id,
    input: JSON.stringify(input),
    reason: String(body.reason ?? ""),
  });
  return answer;
}
function act(
  op: Operation,
  body: { input?: unknown; reason?: unknown; seal?: unknown },
): Answer {
  const refused = (errors: FieldError[]): Answer => ({
    result: "refused",
    message: errors[0]?.message ?? "Refused.",
    errors,
  });
  const input = body.input as Record<string, unknown>;
  if (!input || typeof input !== "object" || Array.isArray(input))
    return refused([{ message: "The input must be an object." }]);
  const errors = inputErrors(op, input);
  // Secret inputs open here, or the request is refused: never plaintext.
  const secrets: Record<string, string> = {};
  for (const [name, f] of Object.entries(op.input.properties))
    if (f["x-secret"] && input[name] !== undefined)
      try {
        secrets[name] = openSealed(input[name]);
        if (f.minLength && [...secrets[name]].length < f.minLength)
          errors.push({ field: name, message: "Too short." });
      } catch {
        errors.push({
          field: name,
          message: "Must be sealed to the app's current key.",
        });
      }
  if (errors.length) return refused(errors);
  if (op.id === "settings.greeting") {
    if (opState.greeting === input.greeting)
      return {
        result: "already_done",
        message: "The greeting was already that.",
      };
    opState.greeting = String(input.greeting);
    return { result: "done", message: "Greeting changed." };
  }
  if (op.id === "accounts.create") {
    if (opState.accounts!.some((a) => a.username === input.username))
      return refused([{ field: "username", message: "That name is taken." }]);
    const id = opState.accounts!.length + 1;
    opState.accounts!.push({
      id,
      username: String(input.username),
      role: String(input.role),
      password: hashSecret(secrets.password),
    });
    return {
      result: "done",
      message: `Account ${input.username} created.`,
      output: { id },
    };
  }
  if (op.id === "tokens.mint") {
    const seal = body.seal as { x?: string } | undefined;
    if (!opState.accounts!.some((a) => a.id === input.account))
      return refused([{ field: "account", message: "No such account." }]);
    const token = `ref_${randomBytes(24).toString("base64url")}`;
    const id = opState.tokens!.length + 1;
    // Only the token's hash is kept; the answer keeps it sealed.
    opState.tokens!.push({
      id,
      account: input.account as number,
      ...(typeof input.name === "string" && { name: input.name }),
      hash: hashSecret(token),
    });
    return {
      result: "done",
      message: "Token minted.",
      output: { id, token: sealTo(seal as { x: string }, token) },
    };
  }
  if (op.id === "accounts.delete") {
    const at = opState.accounts!.findIndex((a) => a.id === input.account);
    if (at < 0)
      return { result: "already_done", message: "There's no such account." };
    opState.accounts!.splice(at, 1);
    return { result: "done", message: "Account deleted." };
  }
  return refused([{ message: "Not implemented." }]);
}

type Refusal = { code: "unauthorized" | "clock_skew"; message: string };
/**
 * A write must also name itself: its method, its path below the base URL, its
 * Idempotency-Key and the hash of its exact body, so a token can't be reused
 * for any other request or input.
 */
function refusal(
  header: string | undefined,
  write?: { path: string; key: string; bdh: string },
): Refusal | undefined {
  const unauthorized: Refusal = {
    code: "unauthorized",
    message: "A valid signed token is required.",
  };
  const parts = /^Bearer (.+)$/.exec(header || "")?.[1].split(".");
  if (parts?.length !== 3) return unauthorized;
  try {
    const head = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    // Only this algorithm, whatever the token asks for.
    if (head.alg !== "EdDSA") return unauthorized;
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2], "base64url");
    if (!keys.some((key) => verify(null, signed, key, signature)))
      return unauthorized;
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    if (claims.aud !== base) return unauthorized;
    if (
      write &&
      (claims.htm !== "POST" ||
        claims.htu !== write.path ||
        !write.key ||
        claims.idk !== write.key ||
        claims.bdh !== write.bdh)
    )
      return unauthorized;
    const now = Date.now() / 1000;
    if (!(claims.exp > now) || !(claims.iat <= now + 60))
      return {
        code: "clock_skew",
        message: "The token's time window doesn't include this server's clock.",
      };
  } catch {
    return unauthorized;
  }
}

createServer((req, res) => {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  // A write's body is read first: its token names the hash of these bytes.
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= 256 * 1024) chunks.push(chunk);
  });
  req.on("end", () => {
    if (size > 256 * 1024)
      return json(413, {
        error: { code: "too_large", message: "The body is over 256 KB." },
      });
    handle(req, Buffer.concat(chunks), json);
  });
}).listen(port, process.env.HOST || "127.0.0.1", () =>
  log(9, "INFO", `Listening on ${base}`),
);

function handle(
  req: import("node:http").IncomingMessage,
  raw: Buffer,
  json: (status: number, body: unknown) => void,
) {
  const url = new URL(req.url || "/", base);
  const below = url.pathname.startsWith(`${path}/`)
    ? url.pathname.slice(path.length)
    : "";
  const key = String(req.headers["idempotency-key"] ?? "");
  const bdh = createHash("sha256").update(raw).digest("base64url");
  const refused = refusal(
    req.headers.authorization,
    req.method === "POST" ? { path: below, key, bdh } : undefined,
  );
  if (refused)
    return json(401, {
      error: refused,
      ...(refused.code === "clock_skew" && {
        serverTime: new Date().toISOString(),
      }),
    });
  const operation = /^\/operations\/([^/]+)$/.exec(below);
  if (operation) {
    const op = catalogue.find((o) => o.id === operation[1]);
    if (!op)
      return json(404, {
        error: { code: "not_found", message: "No such operation." },
      });
    if (req.method === "GET") {
      if (op.kind !== "read")
        return json(405, {
          error: { code: "method", message: "A write is sent with POST." },
        });
      const input = readInput(op, url.searchParams);
      const errors = inputErrors(op, input);
      if (errors.length)
        return json(422, {
          error: {
            code: "invalid_input",
            message: errors[0].message,
            fields: errors,
          },
        });
      return json(200, { output: runRead(op, input) });
    }
    if (req.method !== "POST" || op.kind !== "write")
      return json(405, {
        error: { code: "method", message: "A read is sent with GET." },
      });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      /* Invalid JSON falls through to the object check below. */
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return json(400, {
        error: {
          code: "bad_request",
          message: "The body isn't a JSON object.",
        },
      });
    const body = parsed as Record<string, unknown>;
    const seal =
      body.seal && typeof body.seal === "object" && !Array.isArray(body.seal)
        ? (body.seal as Record<string, unknown>)
        : undefined;
    const sealed = op.secretOutputs?.length;
    if (
      sealed
        ? seal?.kty !== "OKP" ||
          seal?.crv !== "X25519" ||
          !/^[\w-]{43}$/.test(String(seal?.x))
        : body.seal !== undefined
    )
      return json(400, {
        error: {
          code: "bad_request",
          message: sealed
            ? '"seal" must be a public X25519 key.'
            : 'This operation takes no "seal".',
        },
      });
    return json(200, runWrite(op, key, bdh, body));
  }
  const action = /^(\/queues\/[^/]+\/items\/[^/]+\/actions\/[^/]+)$/.exec(
    below,
  );
  if (req.method === "POST" && action) {
    const [, , queue, , item, , name] = action[1]
      .split("/")
      .map(decodeURIComponent);
    if (queue !== "duplicates" || !actions.some((a) => a.id === name))
      return json(404, {
        error: { code: "not_found", message: "No such action." },
      });
    let reason: string | undefined;
    try {
      reason =
        String(JSON.parse(raw.toString() || "{}").reason ?? "").slice(0, 500) ||
        undefined;
    } catch {
      /* Ignore malformed optional reason JSON. */
    }
    return json(200, { result: decide(item, name, key, reason).result });
  }
  if (req.method !== "GET")
    return json(405, {
      error: {
        code: "method",
        message: "Only actions and operations are written.",
      },
    });
  if (url.pathname === path)
    return json(200, {
      format: "workbench-ops/1",
      app: "reference",
      build: "dev",
      capabilities: ["health", "logs", "queues", "operations"],
    });
  if (url.pathname === `${path}/operations`)
    return json(200, {
      sealKey: { kty: "OKP", crv: "X25519", kid: sealKey.kid, x: sealKey.x },
      operations: catalogue,
    });
  if (url.pathname === `${path}/logs`) {
    const asked = Number(url.searchParams.get("limit"));
    return json(
      200,
      logPage(
        url.searchParams.get("after"),
        Number.isInteger(asked) && asked > 0 ? Math.min(asked, 500) : 100,
      ),
    );
  }
  if (url.pathname === `${path}/queues`)
    return json(200, {
      queues: [
        {
          id: "duplicates",
          title: "Possible duplicates",
          open: queueItems().length,
        },
      ],
    });
  if (url.pathname === `${path}/queues/duplicates`) {
    const asked = Number(url.searchParams.get("limit"));
    return json(
      200,
      queuePage(
        url.searchParams.get("after"),
        Number.isInteger(asked) && asked > 0 ? Math.min(asked, 100) : 100,
      ),
    );
  }
  if (url.pathname === `${path}/health`) {
    const time = new Date().toISOString();
    return json(200, {
      status: "pass",
      version: "dev",
      startedAt,
      checks: {
        // Replace with what would tell you this app is in trouble.
        memory: [
          {
            status: "pass",
            observedValue: Math.round(process.memoryUsage().rss / 1e6),
            observedUnit: "MB",
            time,
          },
        ],
      },
    });
  }
  json(404, { error: { code: "not_found", message: "Unknown path." } });
}
