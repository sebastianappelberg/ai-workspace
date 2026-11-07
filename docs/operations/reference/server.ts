// A reference implementation of the operations contract, in plain Node with no
// dependencies. Adapt the shape, don't copy the placeholder checks.
// Run: OPS_PUBLIC_KEYS=<key>[,<key>] OPS_LOG_FILE=ops-logs.jsonl OPS_STATE_FILE=ops-state.json PORT=8080 node server.ts
import { createPublicKey, verify } from "node:crypto";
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
function act(item: string, action: string, key: string, reason?: string) {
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

type Refusal = { code: "unauthorized" | "clock_skew"; message: string };
/**
 * A write must also name itself: its method, its path below the base URL and
 * its Idempotency-Key, so a token can't be reused for any other request.
 */
function refusal(
  header: string | undefined,
  write?: { path: string; key: string },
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
        claims.idk !== write.key)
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
  const url = new URL(req.url || "/", base);
  const action = new RegExp(
    `^${path}(/queues/[^/]+/items/[^/]+/actions/[^/]+)$`,
  ).exec(url.pathname);
  const key = String(req.headers["idempotency-key"] ?? "");
  const refused = refusal(
    req.headers.authorization,
    req.method === "POST" ? { path: action?.[1] ?? "", key } : undefined,
  );
  if (refused)
    return json(401, {
      error: refused,
      ...(refused.code === "clock_skew" && {
        serverTime: new Date().toISOString(),
      }),
    });
  if (req.method === "POST" && action) {
    const [, , queue, , item, , name] = action[1]
      .split("/")
      .map(decodeURIComponent);
    if (queue !== "duplicates" || !actions.some((a) => a.id === name))
      return json(404, {
        error: { code: "not_found", message: "No such action." },
      });
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let reason: string | undefined;
      try {
        reason =
          String(JSON.parse(body || "{}").reason ?? "").slice(0, 500) ||
          undefined;
      } catch {}
      json(200, { result: act(item, name, key, reason).result });
    });
    return;
  }
  if (req.method !== "GET")
    return json(405, {
      error: { code: "method", message: "Only actions are written." },
    });
  if (url.pathname === path)
    return json(200, {
      format: "workbench-ops/1",
      app: "reference",
      build: "dev",
      capabilities: ["health", "logs", "queues"],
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
}).listen(port, process.env.HOST || "127.0.0.1", () =>
  log(9, "INFO", `Listening on ${base}`),
);
