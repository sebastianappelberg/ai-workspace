// Queues and batches end to end: a real runner process, the real application
// over HTTP, and a fake app that counts every effect per Idempotency-Key.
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
import { OperationsData } from "../server/operations-data.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import {
  checkContract,
  generateKey,
  queueItems,
  type ContractKey,
} from "../docs/operations/check.mjs";
import {
  applyStatement,
  batchActions,
  type OpsBatch,
} from "../shared/operations.ts";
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
  };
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
  const server = createServer((req, res) => {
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
        token.idk !== idempotency
      )
        return json(401, { error: { code: "unauthorized", message: "No." } });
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
        capabilities: ["health", "queues"],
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
    json(404, { error: { code: "not_found", message: "No." } });
  });
  return { server, state };
}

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
  const connection = store.put("connections", {
    ...entity(),
    ownerId: owner,
    projectId: project.id,
    name: "Agora",
    provider: "ops-contract",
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
    runner = spawn(process.execPath, ["--import", "tsx", "server/runner.ts"], {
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
  const batch = (id: string) => store.require("opsBatches", id);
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
  /** Signs a batch as the owner's browser would, and applies it. */
  const apply = (
    b: Pick<OpsBatch, "id" | "baseUrl" | "queue" | "items">,
    key: SoftwarePasskey,
    expiresAt = new Date(Date.now() + 5 * 60_000).toISOString(),
  ) =>
    owned(`/api/operations/batches/${b.id}/apply`, "POST", {
      expiresAt,
      assertion: key.sign(
        applyStatement({
          batchId: b.id,
          baseUrl: b.baseUrl,
          queue: b.queue,
          items: batchActions(b.items),
          expiresAt,
        }),
      ),
    });
  const propose = (
    items: { itemId: string; action: string; reason?: string }[],
  ) =>
    owned(`/api/projects/${project.id}/operations/batches`, "POST", {
      queue: "duplicates",
      requestId: crypto.randomUUID(),
      items,
    });
  const finished = (id: string): Promise<OpsBatch> =>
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
    () => w.store.require("connections", w.connection.id).queues?.okAt,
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
  const first = proposed.body as OpsBatch;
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
  w.store.put("opsBatches", {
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
  w.store.put("opsBatches", {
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
  ).body as OpsBatch;
  assert.equal((await w.apply(second, phone)).status, 200);
  const signed = w.batch(second.id);
  w.store.put("opsBatches", {
    ...signed,
    items: signed.items.map((i) => ({ ...i, action: "reject" })),
  });
  // So is one the application marked approved with no signature at all.
  const third = (
    await w.propose([{ itemId: "pair-5", action: "merge", reason: "Same" }])
  ).body as OpsBatch;
  w.store.put("opsBatches", { ...w.batch(third.id), status: "approved" });
  // And one signed by a passkey that isn't enrolled.
  const fourth = (
    await w.propose([{ itemId: "pair-6", action: "merge", reason: "Same" }])
  ).body as OpsBatch;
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
    () => w.store.require("connections", w.connection.id).queues?.okAt,
  );
  const phone = softwarePasskey(w.config.origin, "ed25519");
  assert.equal((await w.enroll(phone)).status, "verified");
  const b = (
    await w.propose([
      { itemId: "pair-1", action: "merge", reason: "Same" },
      { itemId: "pair-2", action: "reject", reason: "Different" },
      { itemId: "pair-3", action: "merge", reason: "Same" },
    ])
  ).body as OpsBatch;
  // The app applies the second action, and its answer is lost.
  w.fake.state.hang = "pair-2";
  assert.equal((await w.apply(b, phone)).status, 200);
  await until("the second action to arrive", () => w.fake.state.hung.length);
  assert.equal(w.batch(b.id).items[0].status, "done");
  assert.equal(w.batch(b.id).items[1].status, "pending");
  await w.stop();
  w.fake.state.hang = undefined;
  // Its lease runs out, as it would after the runner died.
  w.store.put("opsBatches", {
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
    () => w.store.require("connections", w.connection.id).queues?.okAt,
  );
  await w.stop();
  const b = (
    await w.propose([
      { itemId: "pair-1", action: "leave" },
      { itemId: "pair-2", action: "merge", reason: "Same" },
    ])
  ).body as OpsBatch;
  // Marked approved as if signed; this claim plays the runner.
  w.store.put("opsBatches", {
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
  // While its connection is paused, nothing is sent.
  const connection = w.store.require("connections", w.connection.id);
  w.store.put("connections", {
    ...connection,
    status: "paused",
    resumeStatus: "connected",
  });
  const held = await w.runnerCall("/claim", { protocol: 3, capacity: 8 });
  assert.ok(
    !held.body.work.some((x: { batchId?: string }) => x.batchId === b.id),
  );
  w.store.put("connections", {
    ...w.store.require("connections", w.connection.id),
    status: "connected",
  });
  const claimed = await w.runnerCall("/claim", { protocol: 3, capacity: 8 });
  const work = claimed.body.work.find(
    (x: { batchId?: string }) => x.batchId === b.id,
  );
  assert.ok(work, JSON.stringify(claimed.body));
  // Only the action is offered to the runner, with its place in the batch.
  assert.deepEqual(work.actions, [
    { index: 1, itemId: "pair-2", action: "merge", reason: "Same" },
  ]);
  assert.deepEqual(work.pending, [1]);
  const report = (body: object) =>
    w.runnerCall(`/batches/${b.id}/report`, {
      leaseToken: work.leaseToken,
      ...body,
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
    (
      await w.runnerCall(`/batches/${b.id}/report`, {
        leaseToken: "stale",
        kind: "item",
        index: 1,
        status: "done",
      })
    ).status,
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
    .body as OpsBatch;
  w.store.put("opsBatches", {
    ...w.batch(late.id),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const shown = (await w.owned(`/api/projects/${w.project.id}/operations`)).body
    .batches;
  assert.equal(shown.find((x: OpsBatch) => x.id === late.id).status, "expired");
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
    },
  );
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /expired/);
});
