import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createPublicKey, verify } from "node:crypto";
import { getRequestListener } from "@hono/node-server";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { OperationsData } from "../server/connections/data.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import {
  EgressRefused,
  addressBlocked,
  guardedFetch,
} from "../runner/egress.ts";
import { adaptersFor, runJob, startRunner } from "../runner/core.ts";
import type { Passkeys } from "../runner/passkeys.ts";
import type { Job } from "../contract/runner-protocol.ts";
import { createVault } from "../runner/vault.ts";
import { runnerProtocol } from "../contract/runner-protocol.ts";
import {
  checkContract,
  checkName,
  signToken,
  signWrite,
  contractFormat,
  generateKey,
  generateSealKey,
  openValue,
  healthChecks,
  healthProblems,
  healthStatuses,
  logLines,
  logPageLimit,
  logsProblems,
  type ContractKey,
} from "../docs/operations/check.mjs";

/** Runs one job as the runner would, without an application. */
const runWork = (
  job: Omit<Job, "id" | "leaseToken"> & { id?: string },
  vault: ReturnType<typeof createVault>,
  egress: { allowPrivate?: boolean },
) =>
  runJob({ id: "resource:c", leaseToken: "l", ...job } as Job, {
    vault,
    passkeys: {} as Passkeys,
    egress,
    adapters: adaptersFor(),
  });

const root = resolve(import.meta.dirname, "..");
const listen = (server: Server) =>
  new Promise<number>((done) =>
    server.listen(0, "127.0.0.1", () =>
      done((server.address() as { port: number }).port),
    ),
  );
const close = (server: Server) =>
  new Promise((done) => {
    server.closeAllConnections();
    server.close(done);
  });
const until = async (what: string, ready: () => unknown, ms = 60_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await ready();
    if (value) return value;
    assert.ok(Date.now() < deadline, `Timed out waiting: ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
};

/** A contract app whose faults a test chooses. */
function fakeApp(
  key: ContractKey,
  faults: Partial<Faults> = {},
  lines?: FakeLine[],
) {
  const state: AppState = {
    base: "",
    faults: { ...faults } as Partial<Faults>,
    seen: [] as string[],
    lines,
  };
  const server = createServer((req, res) => handle(req, res, key, state));
  return { server, state };
}
type Faults = {
  acceptExpired: boolean;
  acceptAudience: boolean;
  acceptNone: boolean;
  acceptHs256: boolean;
  acceptAnySignature: boolean;
  noAuth: boolean;
  badFormat: boolean;
  badHealth: boolean;
  plainErrors: boolean;
  skewEverything: boolean;
  skewBadSignature: boolean;
  refuseAll: boolean;
  logsRepeat: boolean;
  logsIgnoreLimit: boolean;
  logsNoGap: boolean;
  logsNotAList: boolean;
  logsNoSeverity: boolean;
  logsUnguarded: boolean;
  logsBroken: boolean;
  logsGapAlways: boolean;
};
type FakeLine = Record<string, unknown> & { cursor: string };
type AppState = {
  base: string;
  faults: Partial<Faults>;
  seen: string[];
  /** The app's log store; an app without one doesn't offer logs. */
  lines?: FakeLine[];
};
function logsAnswer(url: URL, state: AppState) {
  const f = state.faults;
  if (f.logsNotAList) return { entries: [] };
  const lines = state.lines!;
  const after = url.searchParams.get("after");
  const at = after === null ? -1 : lines.findIndex((l) => l.cursor === after);
  const limit = f.logsIgnoreLimit
    ? logPageLimit
    : Math.min(Number(url.searchParams.get("limit")) || 100, logPageLimit);
  const from = f.logsRepeat ? Math.max(at, 0) : at + 1;
  const page = lines.slice(from, from + limit).map((line) => {
    if (!f.logsNoSeverity) return line;
    const { severityNumber: _dropped, ...rest } = line;
    return rest;
  });
  return {
    lines: page,
    ...(((after !== null && at < 0 && !f.logsNoGap) || f.logsGapAlways) && {
      gap: true,
    }),
  };
}
const fakeLine = (n: number, extra: object = {}): FakeLine => ({
  cursor: String(1_790_000_000_000 + n),
  time: new Date(Date.UTC(2026, 10, 3, 12, 0, n)).toISOString(),
  severityNumber: 9,
  severityText: "INFO",
  body: `line ${n}`,
  ...extra,
});
function handle(
  req: IncomingMessage,
  res: ServerResponse,
  key: ContractKey,
  state: AppState,
) {
  const f = state.faults;
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const refuse = (code = "unauthorized") =>
    json(
      401,
      f.plainErrors
        ? { message: "no" }
        : { error: { code, message: "Refused." } },
    );
  const url = new URL(req.url!, "http://x");
  const path = url.pathname;
  state.seen.push(req.headers.authorization ?? "");
  if (f.refuseAll) return refuse();
  if (f.logsUnguarded && path === "/ops/logs")
    return json(200, logsAnswer(url, state));
  if (f.skewEverything) return refuse("clock_skew");
  if (!f.noAuth) {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1];
    const parts = token?.split(".");
    if (parts?.length !== 3) return refuse();
    const head = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    if (
      !(head.alg === "none" && f.acceptNone) &&
      !(head.alg === "HS256" && f.acceptHs256)
    ) {
      if (head.alg !== "EdDSA") return refuse();
      const valid =
        f.acceptAnySignature ||
        verify(
          null,
          Buffer.from(`${parts[0]}.${parts[1]}`),
          createPublicKey({
            key: { kty: "OKP", crv: "Ed25519", x: key.x },
            format: "jwk",
          }),
          Buffer.from(parts[2], "base64url"),
        );
      if (!valid)
        return refuse(f.skewBadSignature ? "clock_skew" : "unauthorized");
    }
    if (claims.aud !== state.base && !f.acceptAudience) return refuse();
    const now = Date.now() / 1000;
    if (!(claims.exp > now) || !(claims.iat <= now + 60))
      if (!f.acceptExpired && head.alg === "EdDSA") return refuse("clock_skew");
  }
  if (path === "/ops")
    return json(200, {
      format: f.badFormat ? "something/9" : contractFormat,
      app: "fake",
      build: "b1",
      capabilities: state.lines ? ["health", "logs"] : ["health"],
    });
  if (path === "/ops/logs" && state.lines)
    return f.logsBroken
      ? json(500, { error: { code: "broken", message: "Broken." } })
      : json(200, logsAnswer(url, state));
  if (path === "/ops/health")
    return json(
      200,
      f.badHealth
        ? { status: "great" }
        : {
            status: "pass",
            version: "b1",
            checks: {
              database: [
                {
                  status: "pass",
                  observedValue: 2,
                  observedUnit: "ms",
                  extra: "not-forwarded",
                },
              ],
            },
            secretField: "not-forwarded",
          },
    );
  json(404, { error: { code: "not_found", message: "Unknown." } });
}
async function conformance(faults: Partial<Faults>, lines?: FakeLine[]) {
  const key = generateKey();
  const { server, state } = fakeApp(key, faults, lines);
  const port = await listen(server);
  state.base = `http://127.0.0.1:${port}/ops`;
  try {
    return await checkContract({ base: state.base, key });
  } finally {
    await close(server);
  }
}

test("the checker passes a correct app", async () => {
  const result = await conformance({});
  assert.deepEqual(result.problems, []);
  assert.equal(result.outcome, "ok");
  assert.equal(result.contract?.app, "fake");
});

for (const [name, faults, expected] of [
  ["an expired token", { acceptExpired: true }, /an expired token/],
  [
    "a token issued in the future",
    { acceptExpired: true },
    /issued in the future/,
  ],
  ["a wrong audience", { acceptAudience: true }, /different audience/],
  ["an unsigned token", { acceptNone: true }, /alg none/],
  ["an HS256 token", { acceptHs256: true }, /HS256/],
  ["any signature", { acceptAnySignature: true }, /different key/],
  ["no token", { noAuth: true }, /no token at all/],
  ["a wrong format", { badFormat: true }, /"format" must be/],
  ["bad health", { badHealth: true }, /"status" must be/],
  ["unstructured refusals", { plainErrors: true }, /error format/],
  [
    "clock_skew before checking the signature",
    { skewBadSignature: true },
    /Only a valid signature/,
  ],
] as const)
  test(`the checker reports an app that gets wrong: ${name}`, async () => {
    const result = await conformance(faults);
    assert.ok(
      result.problems.some((p) => expected.test(p)),
      `Expected ${expected} in ${JSON.stringify(result.problems)}`,
    );
  });

test("the checker passes an app that serves logs, and says what it couldn't check", async () => {
  const result = await conformance({}, [fakeLine(1), fakeLine(2), fakeLine(3)]);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.contract?.capabilities, ["health", "logs"]);
  assert.equal(result.notes, undefined);
  const empty = await conformance({}, []);
  assert.deepEqual(empty.problems, []);
  assert.match(empty.notes![0], /no log lines yet/);
});

for (const [name, faults, expected] of [
  [
    "repeating the line after asks past",
    { logsRepeat: true },
    /repeated the line/,
  ],
  ["ignoring the limit", { logsIgnoreLimit: true }, /more lines than/],
  ["no gap for a lost cursor", { logsNoGap: true }, /"gap": true/],
  ["a gap for a cursor it gave out", { logsGapAlways: true }, /just gave out/],
  ["logs that aren't a list", { logsNotAList: true }, /"lines" list/],
  ["a line with no severity", { logsNoSeverity: true }, /severityNumber/],
  [
    "logs nobody signed for",
    { logsUnguarded: true },
    /logs answered HTTP 200 to .* must refuse/,
  ],
  ["logs that fail", { logsBroken: true }, /logs\?limit=1 answered HTTP 500/],
] as [string, Partial<Faults>, RegExp][])
  test(`the checker reports an app whose logs get wrong: ${name}`, async () => {
    const result = await conformance(faults, [fakeLine(1), fakeLine(2)]);
    assert.ok(
      result.problems.some((p) => expected.test(p)),
      `Expected ${expected} in ${JSON.stringify(result.problems)}`,
    );
  });

test("only a log line's named fields go further, and one odd line doesn't stop a stream", () => {
  const at = "2026-11-03T12:00:00.000Z";
  const [good, odd, levelOnly] = logLines(
    {
      lines: [
        {
          cursor: "1",
          time: "2026-11-03T13:00:00+01:00",
          severityNumber: 17,
          severityText: "ERROR",
          body: "\x1b[31mred\x1b[0m\nsecond line\x07",
          attributes: { job: "digest", attempt: 3, nested: { a: 1 } },
          secretField: "not-forwarded",
        },
        {
          cursor: "2",
          time: "soon",
          severityNumber: 99,
          body: { a: 1 },
          attributes: [1],
        },
        {
          cursor: "3",
          time: at,
          severityText: "warning",
          body: "x".repeat(9000),
        },
      ],
    },
    at,
  )!;
  assert.deepEqual(good, {
    cursor: "1",
    time: at,
    severity: 17,
    severityText: "ERROR",
    body: "red\nsecond line",
    attributes: { job: "digest", attempt: "3", nested: '{"a":1}' },
  });
  assert.deepEqual(odd, {
    cursor: "2",
    time: at,
    severity: 0,
    body: '{"a":1}',
  });
  assert.equal(levelOnly.severity, 13);
  assert.equal(levelOnly.body.length, 8192);
  // Without cursors there's no resuming, so the page is refused.
  assert.equal(logLines({ lines: [{ body: "no cursor" }] }), undefined);
  assert.equal(logLines({ lines: [{ cursor: "x".repeat(201) }] }), undefined);
  assert.equal(logLines({ lines: [{ cursor: 7 }] }), undefined);
  assert.equal(logLines({}), undefined);
});

test("reading a page of logs: where it starts, what it reports and how it fails", async () => {
  const key = generateKey();
  const { server, state } = fakeApp(key, {}, [
    fakeLine(1, { secretField: "not-forwarded" }),
    fakeLine(2),
  ]);
  const port = await listen(server);
  state.base = `http://127.0.0.1:${port}/ops`;
  const directory = mkdtempSync(resolve(tmpdir(), "ops-logs-runner-"));
  const vault = createVault(directory);
  const made = vault.ensureKey("project");
  state.faults = { noAuth: true };
  const read = (after?: string, keyName = "project") =>
    runWork(
      {
        adapter: "ops-app",
        operation: "logs",
        credential: keyName,
        input: {
          baseUrl: state.base,
          ...(after !== undefined && { after }),
        },
      },
      vault,
      { allowPrivate: true },
    );
  try {
    const first = (await read()) as any;
    assert.equal(first.outcome, "ok");
    assert.deepEqual(
      first.lines.map((l: any) => l.body),
      ["line 1", "line 2"],
    );
    assert.equal(first.more, undefined);
    assert.ok(!JSON.stringify(first).includes("not-forwarded"));
    const next = (await read(first.lines[1].cursor)) as any;
    assert.deepEqual(next.lines, []);
    const lost = (await read("gone")) as any;
    assert.equal(lost.gap, true);
    assert.equal(lost.lines.length, 2);
    // A full page means there's more; a page bigger than a report gets split.
    state.lines = Array.from({ length: logPageLimit + 1 }, (_, i) =>
      fakeLine(i),
    );
    const full = (await read()) as any;
    assert.equal(full.lines.length, logPageLimit);
    assert.equal(full.more, true);
    state.lines = Array.from({ length: logPageLimit }, (_, i) =>
      fakeLine(i, {
        body: "x".repeat(8192),
        attributes: { a: "y".repeat(500) },
      }),
    );
    const big = (await read()) as any;
    assert.ok(big.lines.length < logPageLimit);
    assert.equal(big.more, true);
    assert.ok(JSON.stringify(big).length <= 4.1 * 1024 * 1024);
    // Measured in bytes: this is what the application's size limit counts.
    state.lines = Array.from({ length: logPageLimit }, (_, i) =>
      fakeLine(i, { body: "å".repeat(8192) }),
    );
    const wide = (await read()) as any;
    assert.ok(Buffer.byteLength(JSON.stringify(wide)) <= 4.1 * 1024 * 1024);
    assert.equal(wide.more, true);
    // A page too big to read at all: fewer lines at a time, so it keeps moving.
    state.lines = Array.from({ length: logPageLimit }, (_, i) =>
      fakeLine(i, { body: "x".repeat(20_000) }),
    );
    const huge = (await read()) as any;
    assert.equal(huge.outcome, "ok");
    assert.ok(huge.lines.length > 0 && huge.lines.length <= 50);
    assert.equal(huge.more, true);
    assert.equal(huge.lines[0].body.length, 8192);
    // Down to one line at a time, however few fit, and never to none.
    state.lines = Array.from({ length: 6 }, (_, i) =>
      fakeLine(i, { body: "x".repeat(2 * 1024 * 1024) }),
    );
    const single = (await read()) as any;
    assert.equal(single.outcome, "ok");
    assert.equal(single.lines.length, 1);
    assert.equal(single.more, true);
    // One line too big to read at all says so, rather than asking for nothing.
    state.lines = [fakeLine(1, { body: "x".repeat(6 * 1024 * 1024) })];
    const tooBig = (await read()) as any;
    assert.equal(tooBig.outcome, "unreachable");
    assert.match(tooBig.message, /larger than/);
    // Failures are outcomes, for the application to judge.
    state.faults = { noAuth: true, logsBroken: true };
    assert.deepEqual(await read(), {
      outcome: "unreachable",
      message: "The app answered HTTP 500.",
    });
    state.faults = { noAuth: true, logsNotAList: true };
    assert.equal(((await read()) as any).outcome, "invalid");
    state.faults = { refuseAll: true };
    assert.equal(((await read()) as any).outcome, "unauthorized");
    state.faults = { skewEverything: true };
    assert.equal(((await read()) as any).outcome, "clock_skew");
    assert.equal(
      ((await read(undefined, "lost")) as any).outcome,
      "credential_missing",
    );
    await close(server);
    assert.equal(((await read()) as any).outcome, "unreachable");
    assert.ok(made.x);
  } finally {
    await close(server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a refusal the checker couldn't test is a problem, not a pass", async () => {
  const key = generateKey();
  const { server, state } = fakeApp(key);
  const port = await listen(server);
  state.base = `http://127.0.0.1:${port}/ops`;
  // Only the valid token gets through: every invalid-token request fails.
  const valid = (header?: string) => {
    const payload = header?.replace("Bearer ", "").split(".");
    if (payload?.length !== 3 || !payload[2]) return false;
    const head = JSON.parse(Buffer.from(payload[0], "base64url").toString());
    const claims = JSON.parse(Buffer.from(payload[1], "base64url").toString());
    const now = Date.now() / 1000;
    return (
      head.alg === "EdDSA" &&
      claims.aud === state.base &&
      claims.exp > now &&
      claims.iat <= now + 60
    );
  };
  let dropped = 0;
  try {
    const result = await checkContract({
      base: state.base,
      key,
      fetcher: (async (
        url: string,
        init: { headers: Record<string, string> },
      ) => {
        if (!valid(init.headers.Authorization)) {
          dropped++;
          throw new Error("connection reset");
        }
        return fetch(url, init);
      }) as never,
    });
    assert.ok(dropped > 0);
    assert.equal(result.outcome, "ok", "The app did answer");
    assert.ok(result.problems.length > 0, "It must not count as passing");
    assert.ok(
      result.problems.some((p) => /could not be checked with no token/.test(p)),
      JSON.stringify(result.problems),
    );
    assert.ok(result.problems.every((p) => /connection reset/.test(p)));
  } finally {
    await close(server);
  }
});

test("the checker tells a refused key, a wrong clock and an absent app apart", async () => {
  const refused = await conformance({ refuseAll: true });
  assert.equal(refused.outcome, "unauthorized");
  assert.equal(refused.reachable, true);
  const skewed = await conformance({ skewEverything: true });
  assert.equal(skewed.outcome, "clock_skew");
  const server = createServer();
  const port = await listen(server);
  await close(server);
  const absent = await checkContract({
    base: `http://127.0.0.1:${port}/ops`,
    key: generateKey(),
  });
  assert.equal(absent.outcome, "unreachable");
  assert.equal(absent.reachable, false);
});

test("the schemas and the checker agree", () => {
  const read = (name: string) =>
    JSON.parse(
      readFileSync(resolve(root, "docs/operations/schemas", name), "utf8"),
    );
  const health = read("health.json");
  assert.deepEqual(health.properties.status.enum, healthStatuses);
  assert.equal(
    health.properties.checks.propertyNames.pattern,
    checkName.source.replace("{1,64}", "{1,64}"),
  );
  assert.equal(read("discovery.json").properties.format.const, contractFormat);
  const logs = read("logs.json");
  assert.equal(logs.properties.lines.maxItems, logPageLimit);
  const required = logs.properties.lines.items.required;
  for (const name of required) {
    const line: Record<string, unknown> = { ...fakeLine(1) };
    delete line[name];
    assert.ok(logsProblems({ lines: [line] }).length, `${name} is required`);
  }
  assert.deepEqual(logsProblems({ lines: [fakeLine(1)], gap: true }), []);
  assert.deepEqual(healthProblems({ status: "pass" }), []);
  assert.ok(
    healthProblems({
      status: "pass",
      checks: { "bad name": [{ status: "pass" }] },
    }).length,
  );
  assert.ok(healthProblems({ status: "pass", checks: { x: [] } }).length);
  assert.ok(healthProblems([]).length);
  // Only named fields go further.
  assert.deepEqual(
    healthChecks({
      checks: {
        a: [
          {
            status: "warn",
            observedValue: 1,
            observedUnit: "ms",
            output: "o",
            extra: "x",
          },
        ],
        "bad name": [{ status: "pass" }],
        b: [{ status: "invented" }],
      },
    }),
    [{ id: "a", status: "warn", value: 1, unit: "ms", output: "o" }],
  );
});

test("the TypeScript reference implementation passes the checker, and keeps its lines through a crash", async (t) => {
  const key = generateKey();
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const base = `http://127.0.0.1:${port}/ops`;
  const directory = mkdtempSync(resolve(tmpdir(), "ops-reference-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const start = () =>
    spawn(
      process.execPath,
      [resolve(root, "docs/operations/reference/server.ts")],
      {
        env: {
          ...process.env,
          PORT: String(port),
          OPS_PUBLIC_KEYS: key.x,
          OPS_BASE_URL: base,
          OPS_LOG_FILE: resolve(directory, "logs.jsonl"),
          OPS_STATE_FILE: resolve(directory, "state.json"),
          OPS_SEAL_KEY_FILE: resolve(directory, "seal-key.json"),
        },
        stdio: "ignore",
      },
    );
  let child = start();
  t.after(() => child.kill());
  const answering = () =>
    until("the reference server", () =>
      fetch(base).then(
        () => true,
        () => false,
      ),
    );
  await answering();
  // Reading only, as the workbench checks production: actions go unsent.
  const read = await checkContract({ base, key });
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.notes, [
    "Actions weren't sent. Run the checker with --writes against a development app to check them.",
    "Writes weren't sent. Run the checker with --writes against a development app to check them.",
  ]);
  // The sealing key's private half stays in its own 0600 file.
  assert.equal(
    statSync(resolve(directory, "seal-key.json")).mode & 0o777,
    0o600,
  );
  // A development instance, where the checker may act on an item.
  const result = await checkContract({ base, key, writes: true });
  assert.deepEqual(result.problems, []);
  assert.equal(result.outcome, "ok");
  assert.deepEqual(result.contract?.capabilities, [
    "health",
    "logs",
    "queues",
    "operations",
  ]);
  assert.equal(result.notes, undefined);
  const decide = (idempotencyKey: string) =>
    fetch(`${base}/queues/duplicates/items/pair-2/actions/reject`, {
      method: "POST",
      headers: {
        "Idempotency-Key": idempotencyKey,
        Authorization: `Bearer ${signWrite(key, base, "/queues/duplicates/items/pair-2/actions/reject", idempotencyKey, "{}")}`,
      },
      body: "{}",
    }).then((r) => r.json());
  // An operation's answer is kept with its key through the crash too: the
  // token it minted comes back the same, still sealed, never in plaintext.
  const seal = generateSealKey();
  const mintBody = JSON.stringify({
    input: { account: 1 },
    seal: { kty: seal.kty, crv: seal.crv, x: seal.x },
  });
  const mint = (idempotencyKey: string, body = mintBody) =>
    fetch(`${base}/operations/tokens.mint`, {
      method: "POST",
      headers: {
        "Idempotency-Key": idempotencyKey,
        Authorization: `Bearer ${signWrite(key, base, "/operations/tokens.mint", idempotencyKey, body)}`,
      },
      body,
    }).then((r) => r.json());
  const minted = await mint("m-1");
  assert.equal(minted.result, "done", JSON.stringify(minted));
  const token = openValue(seal, minted.output.token);
  assert.match(token, /^ref_/);
  assert.ok(
    !readFileSync(resolve(directory, "state.json"), "utf8").includes(token),
  );
  assert.deepEqual(await decide("k-1"), { result: "done" });
  const page = async (query = "") => {
    const r = await fetch(`${base}/logs${query}`, {
      headers: { Authorization: `Bearer ${signToken(key, base)}` },
    });
    return r.json();
  };
  const before = await page();
  // Killed outright, as a crash would, then started again.
  child.kill("SIGKILL");
  await new Promise((done) => child.once("exit", done));
  child = start();
  await answering();
  const after = await page(`?after=${before.lines.at(-1).cursor}`);
  assert.equal(after.gap, undefined, "The old cursor still means something");
  // A key resent after the crash gets the answer it got, and acts no more.
  assert.deepEqual(await decide("k-1"), { result: "done" });
  assert.deepEqual(await decide("k-2"), { result: "already_done" });
  assert.deepEqual(await mint("m-1"), minted);
  assert.equal(
    (await mint("m-1", mintBody.replace("1", "2"))).result,
    "conflict",
  );
  assert.ok(after.lines.length, "Its start after the crash is new");
  const all = await page();
  assert.deepEqual(all.lines.slice(0, before.lines.length), before.lines);
  const cursors = all.lines.map((l: { cursor: string }) => BigInt(l.cursor));
  assert.deepEqual(
    cursors,
    [...cursors].sort((x: bigint, y: bigint) => (x < y ? -1 : 1)),
  );
  assert.equal(new Set(cursors).size, cursors.length);
});

test("the Go reference implementation passes the checker", async (t) => {
  let go: string | undefined;
  try {
    go = execFileSync("sh", ["-c", "command -v go"]).toString().trim();
  } catch {}
  if (!go) return t.skip("Go isn't installed here");
  const key = generateKey();
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const base = `http://127.0.0.1:${port}/ops`;
  const directory = mkdtempSync(resolve(tmpdir(), "ops-reference-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const child = spawn(
    go,
    ["run", resolve(root, "docs/operations/reference/server.go")],
    {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        OPS_PUBLIC_KEYS: key.x,
        OPS_BASE_URL: base,
        OPS_LOG_FILE: resolve(directory, "logs.jsonl"),
        OPS_STATE_FILE: resolve(directory, "state.json"),
        OPS_SEAL_KEY_FILE: resolve(directory, "seal-key.json"),
      },
      stdio: "ignore",
      detached: true,
    },
  );
  t.after(() => process.kill(-child.pid!));
  await until(
    "the reference server",
    () =>
      fetch(base).then(
        () => true,
        () => false,
      ),
    90_000,
  );
  const result = await checkContract({ base, key, writes: true });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notes, undefined);
  assert.deepEqual(result.contract?.capabilities, [
    "health",
    "logs",
    "queues",
    "operations",
  ]);
});

test("check.mjs runs from the command line, including after being copied", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-check-"));
  try {
    const copy = resolve(directory, "check.mjs");
    execFileSync("cp", [resolve(root, "docs/operations/check.mjs"), copy]);
    const keyFile = resolve(directory, "dev-key.json");
    const printed = execFileSync(process.execPath, [
      copy,
      "keygen",
      keyFile,
    ]).toString();
    assert.match(printed, /Public key to trust in development: [\w-]{43}/);
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    assert.ok(!printed.includes(JSON.parse(readFileSync(keyFile, "utf8")).d));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the egress guard refuses what the runner may not reach", async () => {
  const fetcher = guardedFetch({ timeoutMs: 2000 });
  for (const address of [
    "http://example.com/",
    "https://127.0.0.1/",
    "https://localhost/",
    "https://foo.localhost/",
    "https://0x7f.0.0.1/",
    "https://2130706433/",
    "https://10.1.2.3/",
    "https://172.20.0.1/",
    "https://192.168.1.1/",
    "https://100.64.0.1/",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://user:pass@example.com/",
    "https://example.com:3081/",
    "https://example.com:2375/",
  ])
    await assert.rejects(
      fetcher(address),
      EgressRefused,
      `${address} should be refused`,
    );
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])
    assert.equal(addressBlocked(address), false, address);
  for (const address of [
    "127.0.0.1",
    "::1",
    "::ffff:10.0.0.1",
    "not an address",
  ])
    assert.equal(addressBlocked(address), true, address);
});

test("the egress guard checks DNS answers when connecting, so rebinding can't get through", async () => {
  const answer = (addresses: { address: string; family: number }[]) =>
    ((_host: string, _options: unknown, callback: any) =>
      callback(null, addresses)) as never;
  await assert.rejects(
    guardedFetch({
      timeoutMs: 2000,
      resolver: answer([{ address: "127.0.0.1", family: 4 }]),
    })("https://rebound.example/"),
    /resolves to 127\.0\.0\.1/,
  );
  // One private answer among public ones is enough to refuse.
  await assert.rejects(
    guardedFetch({
      timeoutMs: 2000,
      resolver: answer([
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ]),
    })("https://mixed.example/"),
    /resolves to 169\.254\.169\.254/,
  );
});

test("the egress guard refuses off-origin redirects, follows same-origin ones and caps responses", async () => {
  let other = "";
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers["user-agent"] ?? "", req.headers.cookie ?? "");
    if (req.url === "/away") {
      res.writeHead(302, { location: other });
      res.end();
    } else if (req.url === "/here") {
      res.writeHead(302, { location: "/final" });
      res.end();
    } else if (req.url === "/big") res.end("x".repeat(5000));
    else if (req.url === "/slow") setTimeout(() => res.end("late"), 2000);
    else res.end("arrived");
  });
  const port = await listen(server);
  const target = createServer((_req, res) => res.end("should not reach"));
  const otherPort = await listen(target);
  other = `http://127.0.0.1:${otherPort}/`;
  const base = `http://127.0.0.1:${port}`;
  const fetcher = guardedFetch({
    allowPrivate: true,
    redirects: 3,
    maxBytes: 1000,
    timeoutMs: 300,
  });
  try {
    await assert.rejects(fetcher(`${base}/away`), /off the origin/);
    assert.equal(await (await fetcher(`${base}/here`)).text(), "arrived");
    assert.equal(seen[0], "ai-workspace-operations/1");
    assert.equal(seen[1], "");
    await assert.rejects(fetcher(`${base}/big`), /larger than/);
    await assert.rejects(fetcher(`${base}/slow`), /No answer/);
  } finally {
    await close(server);
    await close(target);
  }
});

test("a runner with a lost key reports it rather than making a new one", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-vault-"));
  try {
    const vault = createVault(directory);
    assert.deepEqual(
      await runWork(
        {
          adapter: "ops-app",
          operation: "health",
          credential: "p",
          input: { baseUrl: "https://example.com" },
        },
        vault,
        {},
      ),
      { outcome: "credential_missing" },
    );
    assert.equal(vault.key("p"), undefined);
    const made = await runWork(
      { adapter: "ops-app", operation: "key", credential: "p", input: {} },
      vault,
      {},
    );
    assert.ok(made && "publicKey" in made && made.keyId);
    const file = resolve(directory, "keys/p.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(resolve(directory, "keys")).mode & 0o777, 0o700);
    // The private half isn't in what leaves the runner.
    const stored = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(!JSON.stringify(made).includes(stored.d));
    assert.deepEqual(
      await runWork(
        { adapter: "ops-app", operation: "key", credential: "p", input: {} },
        vault,
        {},
      ),
      made,
      "Asking again returns the same key",
    );
    assert.throws(() => vault.key("../escape"), /Invalid key name/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a probe reports a challenge, a missing marker and a failure in words", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/challenge") {
      res.writeHead(403, { "cf-mitigated": "challenge" });
      res.end();
    } else if (req.url === "/error") {
      res.writeHead(500);
      res.end();
    } else res.end("hello there");
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const vault = createVault(mkdtempSync(resolve(tmpdir(), "ops-vault-")));
  const probe = (path: string, expectText?: string) =>
    runWork(
      {
        adapter: "site",
        operation: "probe",
        input: { url: base + path, expectText },
      },
      vault,
      { allowPrivate: true },
    ) as Promise<{ ok: boolean; message?: string; status?: number }>;
  try {
    assert.equal((await probe("/")).ok, true);
    assert.equal((await probe("/", "hello")).ok, true);
    const missing = await probe("/", "goodbye");
    assert.equal(missing.ok, false);
    assert.match(missing.message!, /expected text/);
    const challenged = await probe("/challenge");
    assert.equal(challenged.ok, false);
    assert.match(challenged.message!, /bot challenge/);
    assert.equal((await probe("/error")).status, 500);
    assert.equal((await probe("/error")).ok, false);
  } finally {
    await close(server);
  }
  const absent = await probe("/");
  assert.equal(absent.ok, false);
  assert.ok(absent.message);
});

/** Plays the application for a runner, handing out one conformance check. */
async function fakeApplication(
  baseUrl: string,
  keyName: string,
  report: number,
) {
  const seen = { renewals: 0, reports: [] as any[], claims: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/api/runner/claim")
        return json(200, {
          jobs:
            seen.claims++ === 0
              ? [
                  {
                    id: "resource:c1",
                    leaseToken: "l1",
                    adapter: "ops-app",
                    operation: "conformance",
                    credential: keyName,
                    input: { baseUrl },
                  },
                ]
              : [],
        });
      if (req.url!.endsWith("/renew")) {
        seen.renewals++;
        return json(200, { ok: true });
      }
      seen.reports.push(JSON.parse(body));
      if (report === 200) return json(200, { ok: true });
      json(report, { error: "Connection lease is no longer valid" });
    });
  });
  return { server, seen, port: await listen(server) };
}
test("the runner renews its lease through a slow check, then stops", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-slow-"));
  const key = createVault(directory).ensureKey("p");
  const { server: slow, state } = fakeApp(key);
  // Every response takes a while, as a slow but conforming app's would.
  const handlers = slow.listeners("request");
  slow.removeAllListeners("request");
  slow.on("request", (req, res) =>
    setTimeout(() => handlers.forEach((h: any) => h(req, res)), 30),
  );
  const appPort = await listen(slow);
  state.base = `http://127.0.0.1:${appPort}/ops`;
  const application = await fakeApplication(state.base, "p", 200);
  const runner = startRunner({
    url: `http://127.0.0.1:${application.port}`,
    token: "t",
    directory,
    allowPrivate: true,
    pollMs: 10,
    renewMs: 40,
  });
  try {
    await until("the report", () => application.seen.reports.length === 1);
    const [report] = application.seen.reports;
    assert.equal(report.operation, "conformance");
    assert.deepEqual(report.output.problems, []);
    assert.equal(report.output.outcome, "ok");
    assert.ok(
      application.seen.renewals >= 2,
      `Renewed ${application.seen.renewals} times during the check`,
    );
    // One can still be on its way as the report lands, so this waits for them to
    // go quiet: renewing every 40 ms would never leave a gap this long.
    let renewals = application.seen.renewals,
      changedAt = Date.now();
    await until(
      "finished work to stop renewing",
      () => {
        if (application.seen.renewals !== renewals) {
          renewals = application.seen.renewals;
          changedAt = Date.now();
        }
        return Date.now() - changedAt >= 300;
      },
      5_000,
    );
  } finally {
    await runner.stop();
    await close(slow);
    await close(application.server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a runner that lost its lease gives the report up instead of retrying", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-lost-"));
  const key = createVault(directory).ensureKey("p");
  const { server: app, state } = fakeApp(key);
  const appPort = await listen(app);
  state.base = `http://127.0.0.1:${appPort}/ops`;
  const application = await fakeApplication(state.base, "p", 409);
  const runner = startRunner({
    url: `http://127.0.0.1:${application.port}`,
    token: "t",
    directory,
    allowPrivate: true,
    pollMs: 10,
    retryMs: 5,
  });
  try {
    await until("the report", () => application.seen.reports.length >= 1);
    await new Promise((done) => setTimeout(done, 150));
    assert.equal(application.seen.reports.length, 1);
  } finally {
    await runner.stop();
    await close(app);
    await close(application.server);
    rmSync(directory, { recursive: true, force: true });
  }
});

/** The real application over HTTP, and a way to start a real runner against it. */
async function liveWorkbench(dataPath?: string) {
  const config: Config = {
    origin: "http://localhost:3080",
    previewOrigin: "http://preview.localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    runnerToken: "runner-e2e-secret",
    dataDir: "/tmp/test",
  };
  const domain = new Domain(new Store());
  const { store } = domain;
  const model = {
    harness: "claude" as const,
    model: "m",
    effort: "high" as const,
  };
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: { codex: { ...model, harness: "codex" }, claude: model },
    review: model,
    capacity: 16,
  });
  const project = (name: string) => {
    const p = domain.createProject("local-owner", name);
    store.put("projects", {
      ...store.require("projects", p.id),
      repositories: [
        {
          id: crypto.randomUUID(),
          remote: `acme/${name.toLowerCase()}`,
          name: `acme/${name.toLowerCase()}`,
        },
      ],
    });
    return p;
  };
  let data = new OperationsData(dataPath);
  const makeApp = () =>
    createApp(
      store,
      config,
      { call: async () => ({}) },
      undefined,
      () => true,
      fetch,
      data,
    );
  let app = makeApp();
  const appServer = createServer((req, res) =>
    getRequestListener(app.fetch)(req, res),
  );
  const appPort = await listen(appServer);
  const directory = mkdtempSync(resolve(tmpdir(), "ops-runner-"));
  const start = () =>
    spawn(process.execPath, ["--import", "tsx", "runner/main.ts"], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        WORKSPACE_URL: `http://127.0.0.1:${appPort}`,
        RUNNER_TOKEN: config.runnerToken,
        RUNNER_DIR: directory,
        RUNNER_ALLOW_PRIVATE_ADDRESSES: "true",
      },
      stdio: "ignore",
    });
  const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
  const owned = async (path: string, method = "GET", body?: unknown) => {
    const r = await app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        cookie,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return r.json();
  };
  return {
    store,
    domain,
    project,
    get data() {
      return data;
    },
    /** As the application restarting: the same files, opened again. */
    restart() {
      data.close();
      data = new OperationsData(dataPath);
      app = makeApp();
    },
    appServer,
    directory,
    start,
    owned,
  };
}
const exited = (child: ChildProcess) =>
  new Promise((done) => child.once("exit", done));
test("end to end: a real runner process connects an app by itself, with no session, worker or shared files", async (t) => {
  const {
    store,
    project: newProject,
    data,
    appServer,
    directory,
    start,
    owned,
  } = await liveWorkbench();
  const project = newProject("Garden");
  let runner: ChildProcess | undefined;
  let fake: ReturnType<typeof fakeApp> | undefined;
  const fakeServerState: { port?: number } = {};
  t.after(async () => {
    if (runner?.exitCode === null) {
      runner.kill();
      await exited(runner);
    }
    await close(appServer);
    if (fake) await close(fake.server);
    rmSync(directory, { recursive: true, force: true });
  });
  runner = start();
  const made = await owned(
    `/api/projects/${project.id}/operations/make-operable`,
    "POST",
    {
      requestId: "e2e",
    },
  );
  const connection = () => store.require("resources", made.id);
  await until(
    "the runner made the project's key",
    () => store.get("connections", connection().connectionId)?.publicKey,
  );
  assert.equal(connection().status, "awaiting_deploy");
  assert.ok(connection().sessionId, "The session started once the key existed");
  // The key lives only in the runner's directory.
  const keyFile = resolve(directory, "keys", `${project.id}.json`);
  assert.ok(existsSync(keyFile));
  const key = JSON.parse(readFileSync(keyFile, "utf8")) as ContractKey;
  assert.equal(
    key.x,
    store.get("connections", connection().connectionId)?.publicKey,
  );
  // The app deploys with the key it was given, and the session records where.
  fake = fakeApp(key);
  fakeServerState.port = await listen(fake.server);
  const base = `http://127.0.0.1:${fakeServerState.port}/ops`;
  fake.state.base = base;
  await owned(`/api/resources/${made.id}/url`, "PUT", { url: base });
  await until(
    "it connected by itself",
    () => connection().status === "connected",
  );
  assert.equal(connection().contract?.conformance, "pass");
  await until("health arrived", () => connection().checks["app:database"]);
  assert.equal(connection().checks.service.state, "ok");
  assert.equal(connection().checks["app:database"].value, 2);
  // A second connection on the same runner: a probe, to keep reporting below.
  const site = await owned(
    `/api/projects/${project.id}/operations/probes`,
    "POST",
    {
      url: `http://127.0.0.1:${fakeServerState.port}/nowhere`,
      expectText: "absent",
    },
  );
  await until(
    "the probe ran",
    () => store.require("resources", site.id).checks.reachable.observedAt,
  );
  // Nothing private reached the application or anything it serves.
  const signed = fake.state.seen.find((h) => h.startsWith("Bearer "))!;
  assert.ok(signed, "The app saw signed requests");
  const token = signed.replace("Bearer ", "");
  const everywhere = JSON.stringify({
    records: store.db.prepare("SELECT kind, data FROM records").all(),
    events: store.db.prepare("SELECT data FROM events").all(),
    requests: store.db.prepare("SELECT result FROM requests").all(),
    samples: data.db.prepare("SELECT * FROM samples").all(),
    state: await owned("/api/state"),
    operations: await owned(`/api/projects/${project.id}/operations`),
    diagnostics: await owned(`/api/projects/${project.id}/diagnostics`),
  });
  assert.ok(!everywhere.includes(key.d), "The private key stayed in the vault");
  assert.ok(!everywhere.includes(token), "No signed request was stored");
  assert.ok(
    !everywhere.includes("not-forwarded"),
    "Unnamed fields went nowhere",
  );
  assert.ok(
    readdirSync(directory).every((name) =>
      ["keys", "passkeys", "intake.json"].includes(name),
    ),
    "The runner keeps nothing but its keys, its intake key and the owner's passkeys",
  );
  // An app that stops trusting the key: the probe keeps going.
  fake.state.faults = { refuseAll: true };
  store.put("resources", {
    ...connection(),
    nextDueAt: new Date(0).toISOString(),
  });
  await until(
    "the refusal was noticed",
    () => connection().status === "needs_sign_in",
  );
  const before = store.require("resources", site.id).checks.reachable
    .observedAt;
  store.put("resources", {
    ...store.require("resources", site.id),
    nextDueAt: new Date(0).toISOString(),
  });
  await until(
    "the probe continued",
    () =>
      store.require("resources", site.id).checks.reachable.observedAt !==
      before,
  );
  fake.state.faults = {};
  // Stopping the runner shows as silence, and a new one resumes by itself.
  runner.kill();
  await exited(runner);
  store.put("meta", {
    ...store.require("meta", "runner:status"),
    value: JSON.stringify({
      seenAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      protocol: runnerProtocol,
    }),
  });
  const silent = await owned(`/api/projects/${project.id}/operations`);
  assert.equal(silent.runner.status, "offline");
  store.put("resources", {
    ...connection(),
    nextDueAt: new Date(0).toISOString(),
    leaseToken: undefined,
    leaseExpiresAt: undefined,
  });
  runner = start();
  await until(
    "the new runner resumed",
    () => connection().status === "connected",
  );
  assert.equal(
    (await owned(`/api/projects/${project.id}/operations`)).runner.status,
    "online",
  );
  // The key survived in its directory: the same one still works.
  assert.equal(
    store.get("connections", connection().connectionId)?.publicKey,
    key.x,
  );
});

test("end to end: logs arrive in order with no duplicates, through restarts and outages on either side", async (t) => {
  const scratch = mkdtempSync(resolve(tmpdir(), "ops-logs-e2e-"));
  const w = await liveWorkbench(resolve(scratch, "operations.sqlite"));
  const { store } = w;
  let runner = w.start();
  const servers: Server[] = [];
  t.after(async () => {
    if (runner.exitCode === null) {
      runner.kill();
      await exited(runner);
    }
    await close(w.appServer);
    for (const server of servers) await close(server);
    w.data.close();
    rmSync(w.directory, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });
  /** A project through Make operable to a live app of its own. */
  const operable = async (name: string, lines: FakeLine[]) => {
    const project = w.project(name);
    const made = await w.owned(
      `/api/projects/${project.id}/operations/make-operable`,
      "POST",
      { requestId: `e2e-${name}` },
    );
    const connection = () => store.require("resources", made.id);
    await until(
      "the project's key",
      () => store.get("connections", connection().connectionId)?.publicKey,
    );
    const key = JSON.parse(
      readFileSync(resolve(w.directory, "keys", `${project.id}.json`), "utf8"),
    ) as ContractKey;
    const fake = fakeApp(key, {}, lines);
    servers.push(fake.server);
    const port = await listen(fake.server);
    fake.state.base = `http://127.0.0.1:${port}/ops`;
    await w.owned(`/api/resources/${made.id}/url`, "PUT", {
      url: fake.state.base,
    });
    await until("connecting", () => connection().status === "connected");
    const collected = async (query = "") =>
      (await w.owned(
        `/api/projects/${project.id}/operations/logs?limit=500${query}`,
      )) as { lines: { body: string; gap?: boolean }[] };
    return { project, fake, port, connection, collected };
  };
  const nudge = (c: { id: string }) =>
    store.put("resources", {
      ...store.require("resources", c.id),
      nextLogsAt: new Date(0).toISOString(),
    });
  const bodies = async (app: { collected: () => Promise<any> }) =>
    (await app.collected()).lines.map((l: { body: string }) => l.body);

  // Two unrelated apps: different cursors, one with attributes and one without.
  const garden = await operable("Garden", [
    fakeLine(1, {
      attributes: { job: "digest" },
      secretField: "not-forwarded",
    }),
    fakeLine(2),
    fakeLine(3),
  ]);
  const almanac = await operable("Almanac", [
    {
      cursor: "2026-11-03/000001",
      time: "2026-11-03T12:00:00Z",
      severityNumber: 17,
      body: "almanac only",
    },
  ]);
  await until(
    "lines arriving",
    async () => (await bodies(garden)).length === 3,
  );
  await until(
    "the other app's",
    async () => (await bodies(almanac)).length === 1,
  );
  assert.deepEqual(await bodies(garden), ["line 1", "line 2", "line 3"]);
  assert.deepEqual(await bodies(almanac), ["almanac only"]);
  assert.equal(
    (await garden.collected("&q=almanac")).lines.length,
    0,
    "A search stays within its project",
  );
  assert.equal(garden.connection().logs?.failedAt, undefined);

  // A backlog pages through by itself, without waiting between pages.
  const backlog = Array.from({ length: 1200 }, (_, i) => fakeLine(i + 4));
  garden.fake.state.lines!.push(...backlog);
  nudge(garden.connection());
  const expected = (n: number) =>
    Array.from({ length: n }, (_, i) => `line ${i + 1}`);
  const stored = () =>
    w.data.logs.db
      .prepare(
        "SELECT body FROM log_lines WHERE connection_id=? AND gap=0 ORDER BY id",
      )
      .all(garden.connection().id)
      .map((r) => String(r.body));
  await until("the backlog", () => stored().length === 1203, 60_000);
  assert.deepEqual(stored(), expected(1203));

  // The runner restarts: it carries on, repeating nothing.
  runner.kill();
  await exited(runner);
  garden.fake.state.lines!.push(fakeLine(1204));
  store.put("resources", {
    ...garden.connection(),
    leaseToken: undefined,
    leaseExpiresAt: undefined,
    nextLogsAt: new Date(0).toISOString(),
  });
  runner = w.start();
  await until("after the runner's restart", () => stored().length === 1204);
  assert.deepEqual(stored(), expected(1204));

  // The application restarts, with the same files: the same again.
  w.restart();
  garden.fake.state.lines!.push(fakeLine(1205));
  nudge(garden.connection());
  await until(
    "after the application's restart",
    () => stored().length === 1205,
  );
  assert.deepEqual(stored(), expected(1205));

  // The app crashes, writing its last lines on the way down.
  await close(garden.fake.server);
  garden.fake.state.lines!.push(
    fakeLine(1206, {
      severityNumber: 21,
      severityText: "FATAL",
      body: "line 1206",
    }),
  );
  const logState = async () =>
    (await w.owned(`/api/projects/${garden.project.id}/operations`))
      .logs[0] as { state: string; since?: string };
  await until("the outage being noticed", async () => {
    nudge(garden.connection());
    return (await logState()).state === "unavailable";
  });
  assert.ok((await logState()).since, "It says since when");
  assert.equal(
    stored().length,
    1205,
    "Earlier lines stay, and nothing is invented",
  );
  assert.equal((await garden.collected()).lines.length, 500);
  // It comes back at the same address, and its last lines arrive by themselves.
  await new Promise<void>((done) =>
    garden.fake.server.listen(garden.port, "127.0.0.1", done),
  );
  store.put("resources", {
    ...garden.connection(),
    nextDueAt: new Date(0).toISOString(),
    nextLogsAt: new Date(0).toISOString(),
  });
  await until("the last lines", () => stored().length === 1206);
  assert.deepEqual(stored(), expected(1206));
  await until(
    "logs live again",
    async () => (await logState()).state === "live",
  );

  // Its store is lost: a gap shows, and new lines carry on after it.
  garden.fake.state.lines!.splice(
    0,
    garden.fake.state.lines!.length,
    fakeLine(5000),
  );
  nudge(garden.connection());
  await until("the gap", () =>
    garden
      .collected("&severity=error")
      .then((page) => page.lines.some((l) => l.gap)),
  );
  await until("the line after it", () => stored().at(-1) === "line 5000");

  // Unnamed fields and signed requests went nowhere near the store.
  const everything = JSON.stringify(
    w.data.logs.db.prepare("SELECT * FROM log_lines").all(),
  );
  assert.ok(!everything.includes("not-forwarded"));
  assert.ok(!everything.includes("Bearer"));
  // The other project noticed none of this.
  assert.deepEqual(await bodies(almanac), ["almanac only"]);
});

test("a job for an adapter the runner doesn't have says so", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-unknown-"));
  try {
    const vault = createVault(directory);
    assert.deepEqual(
      await runWork(
        {
          adapter: "elsewhere",
          operation: "connect",
          credential: "acct",
          input: { requestId: "r", credentialVersion: 1 },
        },
        vault,
        {},
      ),
      { ok: false, error: "This runner doesn't know elsewhere." },
    );
    // An operation with no sensible answer fails, and its lease runs out.
    await assert.rejects(
      runWork(
        {
          adapter: "ops-app",
          operation: "probe",
          input: { url: "https://example.com/" },
        },
        vault,
        {},
      ),
      /can't run ops-app probe: update it/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
