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
import { OperationsData } from "../server/operations-data.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import { graphPaths } from "../server/supervisor.ts";
import {
  EgressRefused,
  addressBlocked,
  guardedFetch,
} from "../server/runner-egress.ts";
import { runWork, startRunner } from "../server/runner-core.ts";
import { createVault } from "../server/runner-vault.ts";
import { runnerProtocol } from "../server/runner-protocol.ts";
import {
  checkContract,
  checkName,
  contractFormat,
  generateKey,
  healthChecks,
  healthProblems,
  healthStatuses,
  type ContractKey,
} from "../docs/operations/check.mjs";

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
function fakeApp(key: ContractKey, faults: Partial<Faults> = {}) {
  const state = {
    base: "",
    faults: { ...faults } as Partial<Faults>,
    seen: [] as string[],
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
};
function handle(
  req: IncomingMessage,
  res: ServerResponse,
  key: ContractKey,
  state: { base: string; faults: Partial<Faults>; seen: string[] },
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
  const path = new URL(req.url!, "http://x").pathname;
  state.seen.push(req.headers.authorization ?? "");
  if (f.refuseAll) return refuse();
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
      capabilities: ["health"],
    });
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
async function conformance(faults: Partial<Faults>) {
  const key = generateKey();
  const { server, state } = fakeApp(key, faults);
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

test("the TypeScript reference implementation passes the checker", async (t) => {
  const key = generateKey();
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const base = `http://127.0.0.1:${port}/ops`;
  const child = spawn(
    process.execPath,
    [resolve(root, "docs/operations/reference/server.ts")],
    {
      env: {
        ...process.env,
        PORT: String(port),
        OPS_PUBLIC_KEYS: key.x,
        OPS_BASE_URL: base,
      },
      stdio: "ignore",
    },
  );
  t.after(() => child.kill());
  await until("the reference server", () =>
    fetch(base).then(
      () => true,
      () => false,
    ),
  );
  const result = await checkContract({ base, key });
  assert.deepEqual(result.problems, []);
  assert.equal(result.outcome, "ok");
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
  const result = await checkContract({ base, key });
  assert.deepEqual(result.problems, []);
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

test("the runner's own code stays out of the application, so it can move", () => {
  const graph = graphPaths(root, "server/runner.ts");
  assert.ok(graph.includes("server/runner-core.ts"));
  for (const forbidden of [
    "server/store.ts",
    "server/domain.ts",
    "server/runtime.ts",
    "server/worker.ts",
    "server/app.ts",
    "server/protocol.ts",
  ])
    assert.ok(!graph.includes(forbidden), `The runner imports ${forbidden}`);
});

test("a runner with a lost key reports it rather than making a new one", async () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-vault-"));
  try {
    const vault = createVault(directory);
    assert.deepEqual(
      await runWork(
        {
          connectionId: "c",
          leaseToken: "l",
          kind: "health",
          baseUrl: "https://example.com",
          keyName: "p",
        },
        vault,
        {},
      ),
      { kind: "health", outcome: "credential_missing" },
    );
    assert.equal(vault.key("p"), undefined);
    const made = await runWork(
      { connectionId: "c", leaseToken: "l", kind: "key", keyName: "p" },
      vault,
      {},
    );
    assert.equal(made.kind, "key");
    const file = resolve(directory, "keys/p.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(resolve(directory, "keys")).mode & 0o777, 0o700);
    // The private half isn't in what leaves the runner.
    const stored = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(!JSON.stringify(made).includes(stored.d));
    assert.deepEqual(
      await runWork(
        { connectionId: "c", leaseToken: "l", kind: "key", keyName: "p" },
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
        connectionId: "c",
        leaseToken: "l",
        kind: "probe",
        url: base + path,
        expectText,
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
          work:
            seen.claims++ === 0
              ? [
                  {
                    connectionId: "c1",
                    leaseToken: "l1",
                    kind: "conformance",
                    baseUrl,
                    keyName,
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
    assert.deepEqual(report.problems, []);
    assert.equal(report.outcome, "ok");
    assert.ok(
      application.seen.renewals >= 2,
      `Renewed ${application.seen.renewals} times during the check`,
    );
    const after = application.seen.renewals;
    await new Promise((done) => setTimeout(done, 150));
    assert.equal(
      application.seen.renewals,
      after,
      "Finished work stops renewing",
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

test("end to end: a real runner process connects an app by itself, with no session, worker or shared files", async (t) => {
  const config: Config = {
    origin: "http://localhost:3080",
    previewOrigin: "http://preview.localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    runnerToken: "runner-e2e-secret",
    dataDir: "/tmp/test",
  };
  const owner = "local-owner";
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
  const project = domain.createProject(owner, "Garden");
  store.put("projects", {
    ...store.require("projects", project.id),
    repositories: [
      { id: crypto.randomUUID(), remote: "acme/garden", name: "acme/garden" },
    ],
  });
  const data = new OperationsData();
  const app = createApp(
    store,
    config,
    { call: async () => ({}) },
    undefined,
    () => true,
    fetch,
    data,
  );
  const appServer = createServer(getRequestListener(app.fetch));
  const appPort = await listen(appServer);
  const directory = mkdtempSync(resolve(tmpdir(), "ops-runner-"));
  let runner: ChildProcess | undefined;
  const start = () =>
    spawn(process.execPath, ["--import", "tsx", "server/runner.ts"], {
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
  const exited = (child: ChildProcess) =>
    new Promise((done) => child.once("exit", done));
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
  const connection = () => store.require("connections", made.id);
  await until(
    "the runner made the project's key",
    () => connection().publicKey,
  );
  assert.equal(connection().status, "awaiting_deploy");
  assert.ok(connection().sessionId, "The session started once the key existed");
  // The key lives only in the runner's directory.
  const keyFile = resolve(directory, "keys", `${project.id}.json`);
  assert.ok(existsSync(keyFile));
  const key = JSON.parse(readFileSync(keyFile, "utf8")) as ContractKey;
  assert.equal(key.x, connection().publicKey);
  // The app deploys with the key it was given, and the session records where.
  fake = fakeApp(key);
  fakeServerState.port = await listen(fake.server);
  const base = `http://127.0.0.1:${fakeServerState.port}/ops`;
  fake.state.base = base;
  await owned(`/api/connections/${made.id}/url`, "PUT", { url: base });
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
    () => store.require("connections", site.id).checks.reachable.observedAt,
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
    readdirSync(directory).every((name) => name === "keys"),
    "The runner keeps nothing but its keys",
  );
  // An app that stops trusting the key: the probe keeps going.
  fake.state.faults = { refuseAll: true };
  store.put("connections", {
    ...connection(),
    nextDueAt: new Date(0).toISOString(),
  });
  await until(
    "the refusal was noticed",
    () => connection().status === "needs_sign_in",
  );
  const before = store.require("connections", site.id).checks.reachable
    .observedAt;
  store.put("connections", {
    ...store.require("connections", site.id),
    nextDueAt: new Date(0).toISOString(),
  });
  await until(
    "the probe continued",
    () =>
      store.require("connections", site.id).checks.reachable.observedAt !==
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
  store.put("connections", {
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
  assert.equal(connection().publicKey, key.x);
});
