// Queues and batches end to end: a real runner process, the real application
// over HTTP, and a fake app that counts every effect per Idempotency-Key.
import { putResource } from "./resource-fixture.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createPublicKey, verify } from "node:crypto";
import { getRequestListener } from "@hono/node-server";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { OperationsData } from "../server/connections/data.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import {
  bodyHash,
  checkContract,
  generateKey,
  generateSealKey,
  queueItems,
  sealThumbprint,
  type ContractKey,
  type OperationSpec,
} from "../docs/operations/check.mjs";
import { open, outputKey, seal } from "../contract/seal.ts";
import { canonicalJson } from "../contract/approvals.ts";
import { statementOf } from "../runner/approvals.ts";
import {
  decisionInput,
  itemOperation,
  type OpsActivity,
  type ConnectionApproval,
} from "../contract/operations.ts";
import { operationsHandlers, operationsState } from "./operations-fake.ts";
import { accessStatement, type AccessScope } from "../contract/access.ts";
import { createConnections } from "../server/connections/index.ts";
import { connectionsHost } from "../server/connections-host.ts";
import { runnerProtocol } from "../contract/runner-protocol.ts";
import {
  passkeyRequest,
  softwarePasskey,
  type SoftwarePasskey,
} from "./passkey-fixture.ts";

const root = resolve(import.meta.dirname, "..");
const owner = "local-owner";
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
const until = async <T>(
  what: string,
  ready: () => T | Promise<T>,
  ms = 30_000,
): Promise<Exclude<T, false | undefined | null | 0 | "">> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await ready();
    if (value) return value as Exclude<T, false | undefined | null | 0 | "">;
    assert.ok(Date.now() < deadline, `Timed out waiting: ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
};
const exited = (child: ChildProcess) =>
  new Promise((done) => child.once("exit", done));

type Item = { id: string; title: string; decided?: string };
/** A contract app with one queue, whose writes and their keys it counts. */
function queueApp(key: ContractKey) {
  const state = {
    base: "",
    items: [] as Item[],
    /** Every write received, and the answer each key got. */
    posts: [] as { key: string; path: string }[],
    answers: new Map<string, string>(),
    effects: new Map<string, number>(),
    /** Applies a write, then never answers it: a lost response. */
    hang: undefined as string | undefined,
    hung: [] as ServerResponse[],
    /** Every write body received, exactly as sent. */
    bodies: [] as string[],
    ...operationsState(),
  };
  const { operation, read } = operationsHandlers(state);
  const publicKey = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: key.x },
    format: "jwk",
  });
  const claims = (req: IncomingMessage) => {
    const parts = /^Bearer (.+)$/
      .exec(req.headers.authorization ?? "")?.[1]
      .split(".");
    if (parts?.length !== 3) return;
    const head = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    if (head.alg !== "EdDSA") return;
    if (
      !verify(
        null,
        Buffer.from(`${parts[0]}.${parts[1]}`),
        publicKey,
        Buffer.from(parts[2], "base64url"),
      )
    )
      return;
    const body = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    if (body.aud !== state.base) return;
    const now = Date.now() / 1000;
    if (!(body.exp > now) || !(body.iat <= now + 60)) return { skewed: true };
    return body;
  };
  // A write's body is read first: its token names the hash of these bytes.
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handle(req, res, Buffer.concat(chunks)));
  });
  function handle(req: IncomingMessage, res: ServerResponse, raw: Buffer) {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url!, "http://x").pathname.replace(/^\/ops/, "");
    const query = new URL(req.url!, "http://x").searchParams;
    const token = claims(req);
    if (!token)
      return json(401, { error: { code: "unauthorized", message: "No." } });
    if (token.skewed)
      return json(401, { error: { code: "clock_skew", message: "Clock." } });
    if (req.method === "POST") {
      const idempotency = String(req.headers["idempotency-key"] ?? "");
      if (
        token.htm !== "POST" ||
        token.htu !== path ||
        !idempotency ||
        token.idk !== idempotency ||
        token.bdh !== bodyHash(raw)
      )
        return json(401, { error: { code: "unauthorized", message: "No." } });
      state.bodies.push(raw.toString());
      if (path.startsWith("/operations/"))
        return operation(path.slice(12), idempotency, raw, json, res);
      const match =
        /^\/queues\/duplicates\/items\/([^/]+)\/actions\/([^/]+)$/.exec(path);
      if (!match)
        return json(404, { error: { code: "not_found", message: "No." } });
      const [, item, action] = match.map(decodeURIComponent);
      state.posts.push({ key: idempotency, path });
      let answer = state.answers.get(idempotency);
      if (!answer) {
        const found = state.items.find((i) => i.id === item);
        answer = !found
          ? "conflict"
          : found.decided
            ? found.decided === action
              ? "already_done"
              : "conflict"
            : "done";
        if (answer === "done") {
          found!.decided = action;
          state.effects.set(item, (state.effects.get(item) ?? 0) + 1);
        }
        state.answers.set(idempotency, answer);
      }
      if (state.hang === item) {
        state.hung.push(res);
        return;
      }
      return json(200, { result: answer });
    }
    if (path === "")
      return json(200, {
        format: "workbench-ops/1",
        app: "fake",
        capabilities: [
          "health",
          "queues",
          ...(state.operations ? ["operations"] : []),
        ],
      });
    if (path === "/health") return json(200, { status: "pass" });
    const open = state.items.filter((i) => !i.decided);
    if (path === "/queues")
      return json(200, {
        queues: [
          { id: "duplicates", title: "Possible duplicates", open: open.length },
        ],
      });
    if (path === "/queues/duplicates") {
      const limit = Math.min(Number(query.get("limit")) || 100, 100);
      const after = query.get("after");
      const from = after ? open.findIndex((i) => i.id === after) + 1 : 0;
      const page = open.slice(from, from + limit);
      return json(200, {
        items: page.map((i) => ({
          id: i.id,
          title: i.title,
          fields: [
            { label: "Similarity", value: "0.93" },
            { label: "api_key", value: "sk-not-a-real-one" },
          ],
          sections: [
            { title: "First", fields: [{ label: "Title", value: i.title }] },
            {
              title: "Second",
              fields: [{ label: "Title", value: `${i.title}!` }],
            },
          ],
          actions: [
            { id: "merge", label: "Merge", reversible: false },
            { id: "reject", label: "Not duplicates", reversible: false },
          ],
          secretField: "not-forwarded",
        })),
        ...(from + limit < open.length && { next: page.at(-1)!.id }),
      });
    }
    if (state.operations && path === "/operations")
      return json(200, state.catalogue());
    if (state.operations && path.startsWith("/operations/"))
      return read(path.slice(12), query, json);
    json(404, { error: { code: "not_found", message: "No." } });
  }
  return { server, state };
}

/** Each item's input as the owner's browser builds it for a queue decision. */
const decisions = (
  b: Pick<ConnectionApproval, "queue" | "items">,
): (Record<string, unknown> | null)[] =>
  b.items.map((item) =>
    item.action === "leave" ? null : decisionInput(b, item),
  );
async function workbench(t: test.TestContext) {
  const config: Config = {
    origin: "http://localhost:3080",
    previewOrigin: "http://preview.localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    runnerToken: "runner-queues-secret",
    dataDir: "/tmp/test",
  };
  const domain = new Domain(new Store());
  const { store } = domain;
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
  const appServer = createServer((req, res) =>
    getRequestListener(app.fetch)(req, res),
  );
  const appPort = await listen(appServer);
  const directory = mkdtempSync(resolve(tmpdir(), "ops-queues-"));
  const project = domain.createProject(owner, "Agora");
  // The project's key, as the runner would have made it.
  const key = generateKey();
  mkdirSync(resolve(directory, "keys"), { recursive: true });
  writeFileSync(
    resolve(directory, "keys", `${project.id}.json`),
    JSON.stringify(key),
  );
  const fake = queueApp(key);
  const fakePort = await listen(fake.server);
  fake.state.base = `http://127.0.0.1:${fakePort}/ops`;
  fake.state.items = Array.from({ length: 8 }, (_, n) => ({
    id: `pair-${n + 1}`,
    title: `Event ${n + 1}`,
  }));
  const connection = putResource(store, {
    ownerId: owner,
    projectId: project.id,
    name: "Agora",
    adapter: "ops-app",
    baseUrl: fake.state.base,
    origin: "owner",
    capabilities: ["health", "queues"],
    status: "connected",
    publicKey: key.x,
    keyId: key.kid,
    checks: {},
    // Checked already, so the test isn't waiting on the hourly check.
    contract: { checkedAt: new Date().toISOString(), conformance: "pass" },
    nextConformanceAt: new Date(Date.now() + 3600_000).toISOString(),
    queuesRequestedAt: new Date().toISOString(),
  });
  let runner: ChildProcess | undefined;
  const start = () => {
    runner = spawn(process.execPath, ["--import", "tsx", "runner/main.ts"], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        WORKSPACE_URL: `http://127.0.0.1:${appPort}`,
        RUNNER_TOKEN: config.runnerToken,
        RUNNER_DIR: directory,
        RUNNER_APP_ORIGIN: config.origin,
        RUNNER_ALLOW_PRIVATE_ADDRESSES: "true",
      },
      stdio: "ignore",
    });
    return runner;
  };
  const stop = async () => {
    // A killed process keeps a null exit code; its signal says it's gone.
    if (runner && runner.exitCode === null && runner.signalCode === null) {
      runner.kill("SIGKILL");
      await exited(runner);
    }
  };
  t.after(async () => {
    await stop();
    for (const res of fake.state.hung) res.destroy();
    await close(appServer);
    await close(fake.server);
    rmSync(directory, { recursive: true, force: true });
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
    return { status: r.status, body: await r.json() };
  };
  const batch = (id: string) => store.require("approvals", id);
  /** Enrolls a passkey through the application and the runner. */
  type RequestBody = {
    id: string;
    status: string;
    expiresAt: string;
    error?: string;
    newKey?: { credentialId: string; publicKey: string };
  };
  const verdict = (id: string) =>
    until("the runner's verdict", async () => {
      const v = await owned(`/api/passkeys/requests/${id}`);
      return v.body.status !== "queued" ? (v.body as RequestBody) : undefined;
    });
  const enroll = async (
    key: SoftwarePasskey,
    extra: { name?: string; transports?: string[] } = {},
  ) => {
    const r = passkeyRequest("register");
    const sent = await owned("/api/passkeys", "POST", {
      action: "register",
      requestId: r.requestId,
      expiresAt: r.expiresAt,
      name: extra.name ?? "Phone",
      registration: {
        ...key.register(r.statement),
        ...(extra.transports && { transports: extra.transports }),
      },
    });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    return verdict(r.requestId);
  };
  /**
   * What another device does for a passkey awaiting approval: sign for the
   * id and key the application shows, and send it.
   */
  const vouching = (r: RequestBody, key: SoftwarePasskey) => ({
    assertion: key.sign(
      passkeyRequest("enroll", {
        requestId: r.id,
        expiresAt: r.expiresAt,
        ...r.newKey,
      }).statement,
    ),
  });
  const vouch = (
    r: RequestBody,
    key: SoftwarePasskey,
    body = vouching(r, key),
  ) => owned(`/api/passkeys/requests/${r.id}/approve`, "POST", body);
  /**
   * Signs a batch as the owner's browser would, and applies it: each item's
   * input built exactly, its hash signed. Writes pass their inputs in.
   */
  const apply = (
    b: Pick<
      ConnectionApproval,
      | "id"
      | "baseUrl"
      | "queue"
      | "items"
      | "kind"
      | "connectionId"
      | "resourceId"
    >,
    key: SoftwarePasskey,
    expiresAt = new Date(Date.now() + 5 * 60_000).toISOString(),
    inputs: (Record<string, unknown> | null)[] = decisions(b),
    sealKey?: string,
  ) =>
    owned(`/api/operations/batches/${b.id}/apply`, "POST", {
      expiresAt,
      assertion: key.sign(
        statementOf({
          id: b.id,
          kind: b.kind,
          connectionId: b.connectionId,
          resourceId: b.resourceId,
          address: b.baseUrl,
          items: b.items.flatMap((item, index) =>
            item.action === "leave"
              ? []
              : [
                  {
                    index,
                    operation: itemOperation(b, item),
                    input: inputs[index] ?? {},
                  },
                ],
          ),
          ...(sealKey && { sealKey }),
          expiresAt,
          assertion: {} as never,
        }),
      ),
      inputs,
      ...(sealKey && { sealKey }),
    });
  const propose = (
    items: { itemId: string; action: string; reason?: string }[],
  ) =>
    owned(`/api/projects/${project.id}/operations/batches`, "POST", {
      queue: "duplicates",
      requestId: crypto.randomUUID(),
      items,
    });
  const finished = (id: string): Promise<ConnectionApproval> =>
    until(`batch ${id} to finish`, () =>
      ["done", "partial", "failed"].includes(batch(id).status)
        ? batch(id)
        : undefined,
    );
  const runnerCall = async (path: string, body: unknown) => {
    const r = await app.request(`${config.origin}/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.runnerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  return {
    store,
    domain,
    data,
    project,
    connection,
    fake,
    start,
    stop,
    owned,
    enroll,
    verdict,
    vouch,
    vouching,
    apply,
    propose,
    batch,
    finished,
    config,
    runnerCall,
  };
}

test("the checker never writes to production, and only named queue fields go further", async (t) => {
  const key = generateKey();
  const fake = queueApp(key);
  const port = await listen(fake.server);
  t.after(() => close(fake.server));
  fake.state.base = `http://127.0.0.1:${port}/ops`;
  fake.state.items = [
    { id: "a", title: "A" },
    { id: "b", title: "B" },
  ];
  const read = await checkContract({ base: fake.state.base, key });
  assert.deepEqual(read.problems, []);
  assert.equal(fake.state.posts.length, 0, "A production check sends no write");
  const written = await checkContract({
    base: fake.state.base,
    key,
    writes: true,
  });
  assert.deepEqual(written.problems, []);
  // Its three refusals never reached the action; the two valid sends share a key.
  assert.equal(fake.state.posts.length, 2);
  assert.equal(new Set(fake.state.posts.map((p) => p.key)).size, 1);
  assert.equal(fake.state.effects.get("a"), 1);
  const [item] = queueItems({
    items: [
      {
        id: "x",
        title: "\u001b[31mRed\u001b[0m",
        fields: [{ label: "L", value: "V", kind: "html" }],
        sections: [{ title: "S", fields: [] }],
        actions: [
          { id: "merge", label: "Merge", reversible: true, run: "rm -rf" },
          { id: "leave", label: "Sneaky" },
        ],
        secretField: "not-forwarded",
      },
    ],
  })!;
  assert.deepEqual(item, {
    id: "x",
    title: "Red",
    fields: [{ label: "L", value: "V" }],
    sections: [{ title: "S", fields: [] }],
    actions: [{ id: "merge", label: "Merge", reversible: true }],
  });
});

test("end to end: queues collect, a passkey approves a batch, and each action happens once", async (t) => {
  const w = await workbench(t);
  w.start();
  // The snapshot arrives with named fields only, and a credential withheld.
  await until(
    "the queue snapshot",
    () => w.store.require("resources", w.connection.id).queues?.okAt,
  );
  const listed = await w.owned(
    `/api/projects/${w.project.id}/operations/queues`,
  );
  assert.equal(listed.body.items.length, 8);
  const text = JSON.stringify(listed.body);
  assert.ok(!text.includes("not-forwarded"));
  assert.ok(!text.includes("sk-not-a-real-one"));
  assert.equal(listed.body.items[0].sections.length, 2);
  const overview = (await w.owned(`/api/projects/${w.project.id}/operations`))
    .body;
  assert.equal(overview.queues[0].state, "live");
  assert.deepEqual(overview.queues[0].queues, [
    { id: "duplicates", title: "Possible duplicates", open: 8, collected: 8 },
  ]);

  // What can't be proposed, by anyone.
  assert.equal(
    (await w.propose([{ itemId: "pair-1", action: "delete" }])).status,
    409,
  );
  assert.equal(
    (await w.propose([{ itemId: "pair-99", action: "merge" }])).status,
    409,
  );
  assert.equal(
    (await w.propose([{ itemId: "pair-1", action: "leave" }])).status,
    400,
  );

  // A proposal changes nothing, and can't be applied without a passkey.
  const proposed = await w.propose([
    { itemId: "pair-1", action: "merge", reason: "Same event" },
    { itemId: "pair-2", action: "leave" },
    { itemId: "pair-3", action: "reject", reason: "Different days" },
  ]);
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
  const first = proposed.body as ConnectionApproval;
  const phone = softwarePasskey(w.config.origin);
  const stranger = softwarePasskey(w.config.origin);
  assert.equal((await w.enroll(phone)).status, "verified");
  assert.equal(
    (await w.owned("/api/passkeys")).body.passkeys[0].credentialId,
    phone.credentialId,
  );
  // A second passkey waits for one already enrolled to vouch for it, on any
  // device: the application lists it with the id and key to sign for.
  const laptop = softwarePasskey(w.config.origin, "ed25519");
  const waiting = await w.enroll(laptop, {
    name: "Windows",
    transports: ["internal", "hybrid"],
  });
  assert.equal(waiting.status, "awaiting");
  const listing = (await w.owned("/api/passkeys")).body;
  assert.deepEqual(
    listing.requests.find((r: { id: string }) => r.id === waiting.id)?.newKey,
    { credentialId: laptop.credentialId, publicKey: laptop.publicKey },
  );
  assert.ok(!JSON.stringify(listing).includes("clientDataJSON"));
  // A voucher that isn't enrolled is refused by the runner, not here.
  assert.equal((await w.vouch(waiting, stranger)).status, 202);
  const refused = await w.verdict(waiting.id);
  assert.equal(refused.status, "refused");
  assert.match(refused.error ?? "", /isn't enrolled/);
  // Once refused, it can't be approved again.
  assert.equal((await w.vouch(waiting, phone)).status, 409);
  // Declined from another device, it never reaches the runner.
  const declined = await w.enroll(laptop, { name: "Windows" });
  assert.equal(declined.status, "awaiting");
  await w.owned(`/api/passkeys/requests/${declined.id}/decline`, "POST");
  assert.equal(
    (await w.owned(`/api/passkeys/requests/${declined.id}`)).body.status,
    "refused",
  );
  // Approved by the phone, the runner enrolls it, with how to reach it.
  const approved = await w.enroll(laptop, {
    name: "Windows",
    transports: ["internal", "hybrid"],
  });
  const approval = w.vouching(approved, phone);
  assert.equal((await w.vouch(approved, phone, approval)).status, 202);
  // The same approval sent again, after a lost reply, gets the same answer.
  assert.equal((await w.vouch(approved, phone, approval)).status, 202);
  assert.equal((await w.verdict(approved.id)).status, "verified");
  const enrolled = (await w.owned("/api/passkeys")).body.passkeys;
  assert.deepEqual(
    enrolled.map((p: { name: string; transports?: string[] }) => [
      p.name,
      p.transports,
    ]),
    [
      ["Phone", undefined],
      ["Windows", ["internal", "hybrid"]],
    ],
  );
  assert.equal(w.fake.state.posts.length, 0, "Nothing was sent yet");
  // An expired signature is refused here, before the runner sees it.
  assert.equal(
    (await w.apply(first, phone, new Date(Date.now() - 1000).toISOString()))
      .status,
    409,
  );
  // A push subscription, to see exactly one notice.
  w.store.put("pushSubscriptions", {
    ...entity(),
    ownerId: owner,
    endpoint: "https://push.example.com/x",
    keys: { p256dh: "x", auth: "y" },
    label: "Phone",
  } as never);
  const applied = await w.apply(first, phone);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(
    (await w.apply(first, phone)).status,
    409,
    "Applying twice is refused",
  );
  const done = await w.finished(first.id);
  assert.equal(done.status, "done");
  assert.deepEqual(
    done.items.map((i) => i.status),
    ["done", "left", "done"],
  );
  assert.equal(w.fake.state.effects.get("pair-1"), 1);
  assert.equal(w.fake.state.effects.get("pair-3"), 1);
  assert.equal(
    w.fake.state.effects.get("pair-2"),
    undefined,
    "Leave sends nothing",
  );
  // The workbench looks again at once: what was decided is gone.
  await until("the refreshed queue", async () => {
    const page = await w.owned(
      `/api/projects/${w.project.id}/operations/queues`,
    );
    return page.body.items.length === 6 && page;
  });
  const pushes = w.store
    .all("pushes")
    .filter((p) => p.tag.includes(`batch:${first.id}`));
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].body, /2 done, 1 left queued/);
  const activity = (await w.owned(`/api/projects/${w.project.id}/operations`))
    .body.activity;
  assert.equal(activity[0].kind, "batch.applied");
  // The application's view never shows the signature or the lease.
  const views = JSON.stringify(
    await w.owned(`/api/projects/${w.project.id}/operations/batches`),
  );
  assert.ok(!views.includes(done.approval!.signature));
  assert.ok(!views.includes("leaseToken"));

  // Its end was lost after every action was sent and reported: recovery
  // reports it again, and sends nothing.
  const sentBefore = w.fake.state.posts.length;
  // As it was before the application recorded the end: inputs and all.
  const bodies = () =>
    w.store.put("approvalInputs", {
      ...entity(done.id),
      ownerId: owner,
      approvalId: done.id,
      inputs: decisions(done),
    });
  bodies();
  w.store.put("approvals", {
    ...done,
    status: "running",
    finishedAt: undefined,
    leaseToken: "lost",
    leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const recovered = await w.finished(first.id);
  assert.equal(recovered.status, "done");
  assert.equal(recovered.error, undefined);
  assert.equal(w.fake.state.posts.length, sentBefore, "Nothing was sent again");

  // A finished batch the application presents again is refused by the runner.
  const posts = w.fake.state.posts.length;
  bodies();
  w.store.put("approvals", {
    ...done,
    status: "approved",
    items: done.items.map((i) =>
      i.action === "leave" ? i : { ...i, status: "pending" },
    ),
  });
  const replay = await w.finished(first.id);
  assert.equal(replay.status, "failed");
  assert.match(replay.error!, /already ran/);
  assert.equal(w.fake.state.posts.length, posts, "The replay sent nothing");

  // A batch changed after it was signed is refused, and sends nothing.
  await w.stop();
  const second = (
    await w.propose([{ itemId: "pair-4", action: "merge", reason: "Same" }])
  ).body as ConnectionApproval;
  assert.equal((await w.apply(second, phone)).status, 200);
  // What runs is what was signed, whatever the record says, so the change
  // has to be to the signed inputs themselves.
  const signed = w.store.require("approvalInputs", second.id);
  w.store.put("approvalInputs", {
    ...signed,
    inputs: signed.inputs.map((x) => x && { ...x, action: "reject" }),
  });
  // So is one the application marked approved with no signature at all.
  const third = (
    await w.propose([{ itemId: "pair-5", action: "merge", reason: "Same" }])
  ).body as ConnectionApproval;
  w.store.put("approvals", { ...w.batch(third.id), status: "approved" });
  // And one signed by a passkey that isn't enrolled.
  const fourth = (
    await w.propose([{ itemId: "pair-6", action: "merge", reason: "Same" }])
  ).body as ConnectionApproval;
  assert.equal((await w.apply(fourth, stranger)).status, 200);
  w.start();
  const tampered = await w.finished(second.id);
  assert.equal(tampered.status, "failed");
  assert.match(tampered.error!, /something else/);
  assert.equal((await w.finished(third.id)).status, "failed");
  assert.match((await w.finished(fourth.id)).error!, /isn't enrolled/);
  assert.equal(w.fake.state.posts.length, posts, "None of them sent anything");
});

test("end to end: a runner killed mid-batch resumes it, and nothing happens twice", async (t) => {
  const w = await workbench(t);
  w.start();
  await until(
    "the queue snapshot",
    () => w.store.require("resources", w.connection.id).queues?.okAt,
  );
  const phone = softwarePasskey(w.config.origin, "ed25519");
  assert.equal((await w.enroll(phone)).status, "verified");
  const b = (
    await w.propose([
      { itemId: "pair-1", action: "merge", reason: "Same" },
      { itemId: "pair-2", action: "reject", reason: "Different" },
      { itemId: "pair-3", action: "merge", reason: "Same" },
    ])
  ).body as ConnectionApproval;
  // The app applies the second action, and its answer is lost.
  w.fake.state.hang = "pair-2";
  assert.equal((await w.apply(b, phone)).status, 200);
  await until("the second action to arrive", () => w.fake.state.hung.length);
  assert.equal(w.batch(b.id).items[0].status, "done");
  assert.equal(w.batch(b.id).items[1].status, "pending");
  await w.stop();
  w.fake.state.hang = undefined;
  // Its lease runs out, as it would after the runner died.
  w.store.put("approvals", {
    ...w.batch(b.id),
    leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  w.start();
  const done = await w.finished(b.id);
  assert.equal(done.status, "done");
  assert.deepEqual(
    done.items.map((i) => i.status),
    ["done", "done", "done"],
  );
  // Each item changed once. The second was sent again with the same key.
  for (const item of ["pair-1", "pair-2", "pair-3"])
    assert.equal(w.fake.state.effects.get(item), 1, item);
  const sent = (key: string) =>
    w.fake.state.posts.filter((p) => p.key === key).length;
  assert.equal(sent(`${b.id}:0`), 1, "What was done isn't sent again");
  assert.equal(sent(`${b.id}:1`), 2, "The lost answer was asked for again");
  assert.equal(sent(`${b.id}:2`), 1);
});

test("a runner report can't record an action a batch doesn't have", async (t) => {
  const w = await workbench(t);
  w.start();
  await until(
    "the queue snapshot",
    () => w.store.require("resources", w.connection.id).queues?.okAt,
  );
  await w.stop();
  const b = (
    await w.propose([
      { itemId: "pair-1", action: "leave" },
      { itemId: "pair-2", action: "merge", reason: "Same" },
    ])
  ).body as ConnectionApproval;
  // Marked approved as if signed; this claim plays the runner.
  w.store.put("approvals", {
    ...w.batch(b.id),
    status: "approved",
    approval: {
      credentialId: "x",
      clientDataJSON: "x",
      authenticatorData: "x",
      signature: "x",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      approvedAt: new Date().toISOString(),
    },
  });
  w.store.put("approvalInputs", {
    ...entity(b.id),
    ownerId: owner,
    approvalId: b.id,
    inputs: decisions(b),
  });
  // While its connection is paused, nothing is sent.
  const connection = w.store.require("resources", w.connection.id);
  w.store.put("resources", {
    ...connection,
    status: "paused",
    resumeStatus: "connected",
  });
  const held = await w.runnerCall("/claim", {
    protocol: runnerProtocol,
    capacity: 8,
  });
  assert.ok(
    !held.body.jobs.some((x: { id: string }) => x.id === `batch:${b.id}`),
  );
  w.store.put("resources", {
    ...w.store.require("resources", w.connection.id),
    status: "connected",
  });
  const claimed = await w.runnerCall("/claim", {
    protocol: runnerProtocol,
    capacity: 8,
  });
  const job = claimed.body.jobs.find(
    (x: { id: string }) => x.id === `batch:${b.id}`,
  );
  const work = job?.input;
  assert.ok(work, JSON.stringify(claimed.body));
  // Only the decision is offered to the runner, with its place in the batch
  // and its exact input, under the approval it was signed with.
  assert.deepEqual(job.approval.items, [
    {
      index: 1,
      operation: "decide",
      input: {
        queue: "duplicates",
        item: "pair-2",
        action: "merge",
        reason: "Same",
      },
    },
  ]);
  assert.equal(job.approval.kind, "queue");
  assert.equal(job.approval.address, w.connection.baseUrl);
  assert.deepEqual(work, { pending: [1] });
  const report = (output: object, leaseToken = job.leaseToken) =>
    w.runnerCall(`/jobs/${job.id}/report`, {
      leaseToken,
      operation: "apply",
      output,
    });
  assert.equal(
    (await report({ kind: "item", index: 0, status: "done" })).status,
    400,
    "A left item sends nothing",
  );
  assert.equal(
    (await report({ kind: "item", index: 7, status: "done" })).status,
    400,
  );
  assert.equal(
    (await report({ kind: "item", index: 1, status: "done" }, "stale")).status,
    409,
  );
  assert.equal(w.batch(b.id).items[0].status, "left");
  assert.equal(
    (
      await report({
        kind: "item",
        index: 1,
        status: "conflict",
        message: "Merged elsewhere",
      })
    ).status,
    200,
  );
  assert.equal((await report({ kind: "finished", outcome: "ok" })).status, 200);
  assert.equal(w.batch(b.id).status, "partial");
  // A proposal past its time shows as expired, and can't be applied.
  const late = (await w.propose([{ itemId: "pair-3", action: "merge" }]))
    .body as ConnectionApproval;
  w.store.put("approvals", {
    ...w.batch(late.id),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const shown = (await w.owned(`/api/projects/${w.project.id}/operations`)).body
    .batches;
  assert.equal(
    shown.find((x: ConnectionApproval) => x.id === late.id).status,
    "expired",
  );
  const refused = await w.owned(
    `/api/operations/batches/${late.id}/apply`,
    "POST",
    {
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      assertion: {
        credentialId: "x",
        clientDataJSON: "x",
        authenticatorData: "x",
        signature: "x",
      },
      inputs: [{}],
    },
  );
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /expired/);
});

test("a batch recovery fails after a write's outcome was lost still shows that outcome as unknown", async (t) => {
  const w = await workbench(t);
  w.start();
  await until(
    "the queue snapshot",
    () => w.store.require("resources", w.connection.id).queues?.okAt,
  );
  await w.stop();
  const b = (
    await w.propose([
      { itemId: "pair-1", action: "merge", reason: "Same" },
      { itemId: "pair-2", action: "merge", reason: "Same" },
    ])
  ).body as ConnectionApproval;
  // A runner sent the first action and was lost before it answered; then the
  // owner removed the connection.
  const batch = w.batch(b.id);
  w.store.put("approvals", {
    ...batch,
    status: "running",
    items: batch.items.map((item, i) =>
      i === 0 ? { ...item, status: "unknown" } : item,
    ),
    approval: {
      credentialId: "x",
      clientDataJSON: "x",
      authenticatorData: "x",
      signature: "x",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      approvedAt: new Date().toISOString(),
    },
    leaseToken: "lost",
    leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  w.store.remove("resources", w.connection.id);
  w.store.put("pushSubscriptions", {
    ...entity(),
    ownerId: owner,
    endpoint: "https://push.example.com/x",
    keys: { p256dh: "x", auth: "y" },
    label: "Phone",
  } as never);
  const claimed = await w.runnerCall("/claim", {
    protocol: runnerProtocol,
    capacity: 8,
  });
  assert.ok(
    !claimed.body.jobs.some((x: { id: string }) => x.id === `batch:${b.id}`),
  );
  assert.equal(w.batch(b.id).status, "failed");
  // The second hadn't been answered for either, so it may have been sent too.
  assert.deepEqual(
    w.batch(b.id).items.map((i) => i.status),
    ["unknown", "unknown"],
  );
  // The inbox says the owner has a write to check, not merely a failure.
  const approval = (await w.owned(`/api/approvals/${b.id}`)).body;
  assert.equal(approval.status, "unknown");
  assert.ok(approval.decidedAt);
  assert.ok(
    (await w.owned("/api/approvals?status=decided")).body.some(
      (a: { id: string; status: string }) =>
        a.id === b.id && a.status === "unknown",
    ),
  );
  // Its activity and push say it stopped after sending, never "didn't run".
  const activity = (await w.owned(`/api/projects/${w.project.id}/operations`))
    .body.activity;
  const entry = activity.find(
    (a: { refs?: { batchId?: string } }) => a.refs?.batchId === b.id,
  );
  assert.equal(entry.kind, "batch.failed");
  assert.match(entry.title, /stopped: Its connection was removed/);
  assert.match(entry.title, /2 unknown: check before retrying/);
  assert.doesNotMatch(entry.title, /didn't run/);
  const pushes = w.store
    .all("pushes")
    .filter((p) => p.tag.includes(`batch:${b.id}`));
  assert.equal(pushes.length, 1);
  assert.match(pushes[0].body, /stopped: Its connection was removed/);
  assert.doesNotMatch(pushes[0].body, /didn't run/);
});

test("a running batch that stops before its runner answered for every item marks the rest unknown, never unsent", async (t) => {
  const w = await workbench(t);
  w.start();
  await until(
    "the queue snapshot",
    () => w.store.require("resources", w.connection.id).queues?.okAt,
  );
  await w.stop();
  const signature = {
    credentialId: "x",
    clientDataJSON: "x",
    authenticatorData: "x",
    signature: "x",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    approvedAt: new Date().toISOString(),
  };
  const running = async (inputs: boolean) => {
    const b = (
      await w.propose([
        { itemId: "pair-1", action: "merge", reason: "Same" },
        { itemId: "pair-2", action: "leave" },
        { itemId: "pair-3", action: "merge", reason: "Same" },
      ])
    ).body as ConnectionApproval;
    // A runner had it: the first was answered, the third was sent and its
    // answer lost when the runner stopped.
    const batch = w.batch(b.id);
    w.store.put("approvals", {
      ...batch,
      status: "running",
      proposedBy: { kind: "workspace", sessionId: "ws", executionId: "e" },
      items: batch.items.map((item, i) =>
        i === 0 ? { ...item, status: "done" } : item,
      ),
      approval: signature,
      leaseToken: "lost",
      leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
    } as ConnectionApproval);
    if (inputs)
      w.store.put("approvalInputs", {
        ...entity(b.id),
        ownerId: owner,
        approvalId: b.id,
        inputs: decisions(b),
      });
    return b;
  };
  const claim = () =>
    w.runnerCall("/claim", { protocol: runnerProtocol, capacity: 8 });

  // As migration 16 leaves one: running, with what was signed under
  // workbench-apply/2 gone.
  const migrated = await running(false);
  assert.ok(
    !(await claim()).body.jobs.some(
      (x: { id: string }) => x.id === `batch:${migrated.id}`,
    ),
  );
  const stopped = w.batch(migrated.id);
  assert.equal(stopped.status, "failed");
  assert.deepEqual(
    stopped.items.map((i) => i.status),
    ["done", "left", "unknown"],
  );
  assert.match(stopped.items[2].message!, /may have been sent/);
  assert.match(stopped.error!, /Check the app/);
  assert.doesNotMatch(stopped.error!, /Nothing was sent|propose the rest/i);
  const approval = (await w.owned(`/api/approvals/${migrated.id}`)).body;
  assert.equal(approval.status, "unknown");

  // A resumed one the runner refuses: this run sent nothing, an earlier one
  // may have.
  const resumed = await running(true);
  const job = (await claim()).body.jobs.find(
    (x: { id: string }) => x.id === `batch:${resumed.id}`,
  );
  assert.ok(job);
  assert.deepEqual(job.input.pending, [2]);
  assert.ok(w.batch(resumed.id).resumedAt);
  assert.equal(
    (
      await w.runnerCall(`/jobs/${job.id}/report`, {
        leaseToken: job.leaseToken,
        operation: "apply",
        output: {
          kind: "finished",
          outcome: "refused",
          message: "The app's sealing key changed",
        },
      })
    ).status,
    200,
  );
  assert.deepEqual(
    w.batch(resumed.id).items.map((i) => i.status),
    ["done", "left", "unknown"],
  );

  // One refused on its first run sent nothing: its items stay unsent.
  const fresh = (
    await w.propose([{ itemId: "pair-4", action: "merge", reason: "Same" }])
  ).body as ConnectionApproval;
  w.store.put("approvals", {
    ...w.batch(fresh.id),
    status: "approved",
    approval: signature,
  });
  w.store.put("approvalInputs", {
    ...entity(fresh.id),
    ownerId: owner,
    approvalId: fresh.id,
    inputs: decisions(fresh),
  });
  const first = (await claim()).body.jobs.find(
    (x: { id: string }) => x.id === `batch:${fresh.id}`,
  );
  await w.runnerCall(`/jobs/${first.id}/report`, {
    leaseToken: first.leaseToken,
    operation: "apply",
    output: { kind: "finished", outcome: "refused", message: "No" },
  });
  assert.equal(w.batch(fresh.id).items[0].status, "pending");
});

test("end to end: a write named decide goes to its operation, not to a queue", async (t) => {
  const w = await workbench(t);
  w.fake.state.operations = true;
  w.fake.state.decideWrite = true;
  w.store.put("resources", {
    ...w.store.require("resources", w.connection.id),
    capabilities: ["health", "queues", "operations"],
    operationsRequestedAt: new Date().toISOString(),
  });
  const phone = softwarePasskey(w.config.origin);
  w.start();
  assert.equal((await w.enroll(phone)).status, "verified");
  await until("the catalogue", async () => {
    const r = await w.owned(
      `/api/projects/${w.project.id}/operations/catalogue`,
    );
    return r.body.resources[0]?.operations.some(
      (o: OperationSpec) => o.id === "decide",
    );
  });
  const proposed = await w.owned(
    `/api/projects/${w.project.id}/operations/batches`,
    "POST",
    {
      requestId: crypto.randomUUID(),
      items: [{ operation: "decide", input: { note: "Keep both" } }],
    },
  );
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
  const b = proposed.body as ConnectionApproval;
  assert.equal(b.kind, "write");
  const body = { input: { note: "Keep both" } };
  const applied = await w.apply(
    b,
    phone,
    new Date(Date.now() + 5 * 60_000).toISOString(),
    [body],
  );
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const done = await w.finished(b.id);
  assert.equal(done.status, "done", JSON.stringify(done.items));
  assert.equal(done.items[0].message, "Recorded.");
  assert.equal(w.fake.state.opEffects.get("decide"), 1);
  assert.ok(w.fake.state.bodies.includes(canonicalJson(body)));
  assert.ok(
    !w.fake.state.posts.some((p) => p.path.includes("/queues/")),
    "Nothing went to a queue",
  );
});

test("end to end: operations read, and a passkey applies writes whose secrets only the app and the device can open", async (t) => {
  const w = await workbench(t);
  w.fake.state.operations = true;
  w.store.put("resources", {
    ...w.store.require("resources", w.connection.id),
    capabilities: ["health", "queues", "operations"],
    operationsRequestedAt: new Date().toISOString(),
  });
  const phone = softwarePasskey(w.config.origin);
  w.start();
  assert.equal((await w.enroll(phone)).status, "verified");
  const listed = await until("the catalogue", async () => {
    const r = await w.owned(
      `/api/projects/${w.project.id}/operations/catalogue`,
    );
    return r.body.resources[0]?.operations.length ? r.body : undefined;
  });
  const [app] = listed.resources;
  assert.equal(app.operations.length, 7);
  // Through the runner's report: a write that acts outside the app says so.
  assert.equal(
    app.operations.find((o: OperationSpec) => o.id === "mail.send").external,
    true,
  );
  assert.match(
    app.operations.find((o: OperationSpec) => o.id === "odd.shape").unavailable,
    /oneOf/,
  );
  assert.deepEqual(app.sealKey, {
    kty: "OKP",
    crv: "X25519",
    kid: "seal-test",
    x: w.fake.state.sealKey.x,
  });

  // Reads run at once, with their input as the query; outputs are kept.
  const asked = await w.owned(
    `/api/projects/${w.project.id}/operations/reads`,
    "POST",
    { operation: "notes.search", input: { q: "kant", page: 1 } },
  );
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  const answered = await until("the read", async () => {
    const r = await w.owned(`/api/operations/reads/${asked.body.id}`);
    return r.body.status === "done" ? r.body : undefined;
  });
  assert.deepEqual(answered.output.notes, ["Note about kant"]);
  assert.deepEqual(w.fake.state.reads.at(-1), {
    operation: "notes.search",
    query: "q=kant&page=1",
  });
  const wrong = await w.owned(
    `/api/projects/${w.project.id}/operations/reads`,
    "POST",
    { operation: "notes.search", input: { page: 0 } },
  );
  assert.equal(wrong.status, 422);
  assert.equal(wrong.body.fields[0].field, "page");
  assert.equal(
    (
      await w.owned(`/api/projects/${w.project.id}/operations/reads`, "POST", {
        operation: "settings.greeting",
        input: { greeting: "x" },
      })
    ).status,
    409,
    "A write isn't run as a read",
  );
  // The limit counts this connection's reads in the last minute, however
  // many another connection made after them.
  const kept = w.store.require("opsReads", asked.body.id);
  const read = (resourceId: string) =>
    w.store.put("opsReads", { ...kept, ...entity(), resourceId });
  for (let n = 0; n < 58; n++) read(w.connection.id);
  for (let n = 0; n < 70; n++) read("another-connection");
  const ask = () =>
    w.owned(`/api/projects/${w.project.id}/operations/reads`, "POST", {
      operation: "notes.search",
      input: { q: "kant" },
    });
  assert.equal((await ask()).status, 202, "The 60th read in a minute runs");
  assert.equal((await ask()).status, 429, "The 61st waits");
  const activity = (await w.owned(`/api/projects/${w.project.id}/operations`))
    .body.activity;
  assert.ok(activity.some((a: OpsActivity) => a.kind === "operation.read"));

  // Writes are proposed with their secret fields empty.
  const propose = (
    items: { operation: string; input: object; reason?: string }[],
  ) =>
    w.owned(`/api/projects/${w.project.id}/operations/batches`, "POST", {
      requestId: crypto.randomUUID(),
      items,
    });
  assert.equal(
    (
      await propose([
        {
          operation: "accounts.create",
          input: { username: "maria", password: "typed-by-an-agent" },
        },
      ])
    ).status,
    422,
    "Nobody but the owner, when applying, fills in a secret",
  );
  const proposed = await propose([
    { operation: "settings.greeting", input: { greeting: "Hej" } },
    {
      operation: "accounts.create",
      input: { username: "maria" },
      reason: "New moderator",
    },
    { operation: "tokens.mint", input: { account: 1 } },
  ]);
  assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
  const b = proposed.body as ConnectionApproval;
  assert.equal(b.kind, "write");
  assert.deepEqual(b.items[1].secretFields, ["password", "recovery"]);
  assert.deepEqual(b.items[1].optionalSecretFields, ["recovery"]);
  assert.deepEqual(b.items[2].secretOutputs, ["token"]);

  // The owner's browser: seals the password to the app, makes a one-time key
  // for the token, and builds each body exactly.
  const device = await outputKey();
  const password = "correct horse battery";
  const bodies = [
    { input: { greeting: "Hej" } },
    {
      input: {
        username: "maria",
        password: await seal(app.sealKey, password),
      },
      reason: "New moderator",
    },
    { input: { account: 1 }, seal: device.seal },
  ];
  const thumbprint = sealThumbprint(app.sealKey);
  const plaintext = [
    bodies[0],
    {
      input: { username: "maria", password },
      reason: "New moderator",
    },
    bodies[2],
  ];
  const changed = [{ input: { greeting: "Hello" } }, ...bodies.slice(1)];
  const expires = () => new Date(Date.now() + 5 * 60_000).toISOString();
  for (const [what, tried, key, status] of [
    ["a changed input", changed, thumbprint, 400],
    ["a plaintext secret", plaintext, thumbprint, 422],
    ["another sealing key", bodies, "y".repeat(43), 409],
  ] as const) {
    const r = await w.apply(b, phone, expires(), [...tried], key);
    assert.equal(r.status, status, `${what}: ${JSON.stringify(r.body)}`);
  }
  const applied = await w.apply(b, phone, expires(), bodies, thumbprint);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  const done = await w.finished(b.id);
  assert.equal(done.status, "done", JSON.stringify(done.items));
  assert.deepEqual(
    done.items.map((i) => i.status),
    ["done", "done", "done"],
  );
  // The app got exactly the signed bytes, and only it could open the password.
  for (const body of bodies)
    assert.ok(w.fake.state.bodies.includes(canonicalJson(body)));
  assert.equal(w.fake.state.greeting, "Hej");
  assert.equal(w.fake.state.accounts[0].password, password);
  assert.deepEqual(done.items[1].output, { id: 1 });
  // The token came back sealed to the device, and is kept apart from the batch.
  assert.deepEqual(done.items[2].output, { id: 1 });
  assert.deepEqual(done.items[2].sealedOutputs, ["token"]);
  assert.equal(w.store.get("approvalInputs", b.id), undefined);
  const everything = JSON.stringify(
    w.store.all("approvals").concat(w.store.all("opsActivity") as never[]),
  );
  assert.ok(!everything.includes(password));
  assert.ok(!everything.includes("tok_1_secret"));
  const views = JSON.stringify([
    (await w.owned(`/api/projects/${w.project.id}/operations`)).body,
    (await w.owned(`/api/projects/${w.project.id}/operations/batches`)).body,
  ]);
  assert.ok(!views.includes(password));
  assert.ok(!views.includes("tok_1_secret"));
  const sealed = await w.owned(`/api/operations/batches/${b.id}/sealed/2`);
  assert.equal(sealed.status, 200);
  assert.ok(!views.includes(sealed.body.values.token));
  assert.equal(
    await open(device.privateKey, sealed.body.values.token),
    "tok_1_secret",
  );
  // Shown once: then it's gone.
  await w.owned(`/api/operations/batches/${b.id}/sealed/2`, "DELETE");
  assert.equal(
    (await w.owned(`/api/operations/batches/${b.id}/sealed/2`)).status,
    404,
  );
  assert.equal(w.batch(b.id).items[2].sealedOutputs, undefined);

  // The app's sealing key changed after approval: the runner reads it before
  // sending, and sends nothing a secret was sealed to the old key in.
  await w.stop();
  const again = (
    await propose([
      { operation: "accounts.create", input: { username: "olle" } },
    ])
  ).body as ConnectionApproval;
  const sealedBody = {
    input: { username: "olle", password: await seal(app.sealKey, password) },
  };
  assert.equal(
    (await w.apply(again, phone, expires(), [sealedBody], thumbprint)).status,
    200,
  );
  w.fake.state.sealKey = generateSealKey("seal-rotated");
  const posts = w.fake.state.bodies.length;
  w.start();
  const stopped = await w.finished(again.id);
  assert.equal(stopped.status, "failed");
  assert.match(stopped.error!, /sealing key changed/);
  assert.equal(w.fake.state.bodies.length, posts, "Nothing was sent");
  assert.equal(w.fake.state.accounts.length, 1);

  // An app that answers a secret output in plaintext: it's dropped, not kept.
  w.fake.state.leakSecret = true;
  const leaky = (
    await propose([{ operation: "tokens.mint", input: { account: 1 } }])
  ).body as ConnectionApproval;
  const second = await outputKey();
  const leakBody = { input: { account: 1 }, seal: second.seal };
  assert.equal(
    (await w.apply(leaky, phone, expires(), [leakBody])).status,
    200,
  );
  const leaked = await w.finished(leaky.id);
  assert.equal(leaked.items[0].status, "done");
  assert.match(
    leaked.items[0].errors![0].message,
    /unsealed, so it was discarded/,
  );
  assert.deepEqual(leaked.items[0].output, { id: 2 });
  assert.equal(w.store.get("opsSealed", `${leaky.id}:0`), undefined);
  assert.ok(!JSON.stringify(w.batch(leaky.id)).includes("tok_2_secret"));

  // A long secret output, well under the 1 MB a write's output may hold,
  // reaches the device whole: the report carries it, and the batch finishes.
  w.fake.state.leakSecret = false;
  w.fake.state.tokenLength = 16 * 1024;
  const long = (
    await propose([{ operation: "tokens.mint", input: { account: 1 } }])
  ).body as ConnectionApproval;
  const third = await outputKey();
  const longBody = { input: { account: 1 }, seal: third.seal };
  assert.equal((await w.apply(long, phone, expires(), [longBody])).status, 200);
  const minted = await w.finished(long.id);
  assert.equal(minted.status, "done");
  assert.equal(minted.items[0].status, "done");
  assert.deepEqual(minted.items[0].sealedOutputs, ["token"]);
  const longSealed = await w.owned(
    `/api/operations/batches/${long.id}/sealed/0`,
  );
  assert.equal(longSealed.status, 200);
  assert.ok(longSealed.body.values.token.length > 20_000);
  assert.equal(
    await open(third.privateKey, longSealed.body.values.token),
    "t".repeat(16 * 1024),
  );
});

test("end to end: access the owner signed runs an automation's write with no passkey, once, and never a destructive or external one", async (t) => {
  const w = await workbench(t);
  w.fake.state.operations = true;
  w.store.put("resources", {
    ...w.store.require("resources", w.connection.id),
    capabilities: ["health", "queues", "operations"],
    operationsRequestedAt: new Date().toISOString(),
  });
  w.store.put("automations", {
    ...entity("nightly"),
    ownerId: owner,
    projectId: w.project.id,
    name: "Nightly",
    enabled: true,
    grant: "build",
  } as any);
  const phone = softwarePasskey(w.config.origin);
  w.start();
  assert.equal((await w.enroll(phone)).status, "verified");
  await until("the catalogue", async () => {
    const r = await w.owned(
      `/api/projects/${w.project.id}/operations/catalogue`,
    );
    return r.body.resources[0]?.operations.length;
  });
  const listed = await w.owned("/api/access");
  const conn = listed.body.connections.find(
    (c: { id: string }) => c.id === w.connection.connectionId,
  );
  assert.ok(conn, JSON.stringify(listed.body));
  assert.equal(
    conn.writes.find((o: { id: string }) => o.id === "accounts.delete")
      .alwaysAsks,
    "Destructive: always asks you",
  );
  assert.equal(
    conn.writes.find((o: { id: string }) => o.id === "mail.send").alwaysAsks,
    "Acts outside the app: always asks you",
  );
  /** Signs access as the owner's browser does, and waits for the runner. */
  const grant = async (scope: AccessScope) => {
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
    const sent = await w.owned(`/api/connections/${conn.id}/access`, "POST", {
      id,
      scope,
      expiresAt,
      assertion: phone.sign(
        accessStatement({
          accessId: id,
          connectionId: conn.id,
          credential: conn.credential,
          scope,
          expiresAt,
        }),
      ),
    });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    return until("the runner's verdict", async () => {
      const g = (await w.owned(`/api/access/${id}`)).body;
      return g.status !== "verifying" ? g : undefined;
    });
  };
  const scope: AccessScope = {
    resources: [{ id: w.connection.id, address: w.fake.state.base }],
    reads: "*",
    writes: ["settings.greeting", "accounts.delete"],
    autoApprove: ["settings.greeting"],
    to: { projects: [], automations: ["nightly"] },
  };
  // A destructive write never goes on its own: the workbench refuses to sign it.
  const refused = await w.owned(`/api/connections/${conn.id}/access`, "POST", {
    id: crypto.randomUUID(),
    scope: { ...scope, autoApprove: ["accounts.delete"] },
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    assertion: phone.sign("anything"),
  });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Destructive/);
  const outside = await w.owned(`/api/connections/${conn.id}/access`, "POST", {
    id: crypto.randomUUID(),
    scope: {
      ...scope,
      writes: ["mail.send", "settings.greeting"],
      autoApprove: ["mail.send"],
    },
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
    assertion: phone.sign("anything"),
  });
  assert.equal(outside.status, 409);
  assert.match(outside.body.error, /outside the app/);
  const g = await grant(scope);
  assert.equal(g.status, "active", JSON.stringify(g));

  // The automation's run proposes a write its access lets run on its own.
  const module = createConnections(connectionsHost(w.store, w.domain), w.data);
  const nightly = {
    kind: "automation",
    automationId: "nightly",
    runId: "run-1",
    grant: "build",
    depth: 0,
  };
  const principal = { projectId: w.project.id, automationId: "nightly" };
  const proposed = module.batches.proposeOperations(
    owner,
    w.project.id,
    {
      requestId: crypto.randomUUID(),
      items: [
        {
          operation: "settings.greeting",
          input: { greeting: "Hej" },
          reason: "Nightly greeting",
        },
      ],
    },
    nightly,
    principal,
  );
  assert.equal(proposed.status, "approved");
  const done = await w.finished(proposed.id);
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.equal(w.fake.state.opEffects.get("settings.greeting"), 1);

  // The workbench's records are changed to call a destructive write safe, and
  // access signed for it: the runner asks the app itself, and refuses.
  const catalogue = w.data.catalogues.get(w.connection.id)!;
  w.data.catalogues.replace(
    w.connection.id,
    {
      ...catalogue,
      operations: catalogue.operations.map((o) =>
        o.id === "accounts.delete" ? { ...o, destructive: false } : o,
      ),
    },
    new Date().toISOString(),
  );
  const tricked = await grant({
    ...scope,
    autoApprove: ["settings.greeting", "accounts.delete"],
  });
  assert.equal(tricked.status, "active");
  const wipe = module.batches.proposeOperations(
    owner,
    w.project.id,
    {
      requestId: crypto.randomUUID(),
      items: [
        { operation: "accounts.delete", input: { account: 1 }, reason: "Old" },
      ],
    },
    nightly,
    principal,
  );
  assert.equal(wipe.status, "approved");
  const stopped = await w.finished(wipe.id);
  assert.equal(stopped.status, "failed");
  assert.match(stopped.error ?? "", /destructive/);
  assert.equal(stopped.items[0].status, "pending", "Nothing was sent");
  assert.equal(w.fake.state.opEffects.get("accounts.delete") ?? 0, 0);

  // The same for an external write the workbench's records call internal.
  const latest = w.data.catalogues.get(w.connection.id)!;
  w.data.catalogues.replace(
    w.connection.id,
    {
      ...latest,
      operations: latest.operations.map((o) =>
        o.id === "mail.send" ? { ...o, external: false } : o,
      ),
    },
    new Date().toISOString(),
  );
  const mailing = await grant({
    ...scope,
    writes: ["mail.send", "settings.greeting"],
    autoApprove: ["mail.send", "settings.greeting"],
  });
  assert.equal(mailing.status, "active");
  const mail = module.batches.proposeOperations(
    owner,
    w.project.id,
    {
      requestId: crypto.randomUUID(),
      items: [
        { operation: "mail.send", input: { account: 1 }, reason: "Welcome" },
      ],
    },
    nightly,
    principal,
  );
  assert.equal(mail.status, "approved");
  const unsent = await w.finished(mail.id);
  assert.equal(unsent.status, "failed");
  assert.match(unsent.error ?? "", /outside the app/);
  assert.equal(unsent.items[0].status, "pending", "Nothing was sent");
  assert.equal(w.fake.state.opEffects.get("mail.send") ?? 0, 0);

  // Revoked: the runner is told, and nothing more runs on its own.
  await w.owned(`/api/access/${g.id}/revoke`, "POST");
  await w.owned(`/api/access/${tricked.id}/revoke`, "POST");
  await w.owned(`/api/access/${mailing.id}/revoke`, "POST");
  await until("the runner to hear of the revocations", async () => {
    const a = (await w.owned(`/api/access/${g.id}`)).body;
    const b = (await w.owned(`/api/access/${tricked.id}`)).body;
    return !a.syncing && !b.syncing;
  });
  const after = module.batches.proposeOperations(
    owner,
    w.project.id,
    {
      requestId: crypto.randomUUID(),
      items: [
        {
          operation: "settings.greeting",
          input: { greeting: "Again" },
          reason: "Nightly greeting",
        },
      ],
    },
    nightly,
    principal,
  );
  assert.equal(after.status, "proposed");
});
