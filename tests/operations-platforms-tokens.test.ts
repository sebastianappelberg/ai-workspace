// A platform token's life: sealed in the browser for the runner, replaced,
// refused or removed, and never held by the application.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { OperationsData } from "../server/connections/data.ts";
import { createVault } from "../runner/vault.ts";
import { runnerProtocol, type Job } from "../contract/runner-protocol.ts";
import { sealContext, sealSecret, openSecret } from "../contract/seal.ts";
import type { DeploymentView } from "../contract/platforms.ts";
import {
  cfToken,
  cloudflareApi,
  cloudflareState,
  close,
  listen,
  neverCollected,
} from "./cloudflare-fixture.ts";
import {
  owner,
  config,
  cookie,
  egress,
  fakeCloudflare,
  run,
  workbench,
  cloudflareOf,
  connected,
  platformOf,
  connectAll,
} from "./operations-platforms-fixture.ts";

test("a sealed token opens only in the runner, for its own request and platform", async () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "ops-seal-"));
  const vault = createVault(dir.path);
  const intake = await vault.intake();
  assert.deepEqual(
    (await vault.intake()).publicKey,
    intake.publicKey,
    "The intake key is made once",
  );
  const sealed = await sealSecret(
    intake.publicKey,
    cfToken,
    "req-1",
    "cloudflare",
  );
  assert.ok(!JSON.stringify(sealed).includes(cfToken));
  assert.equal(
    await openSecret(intake.privateJwk, sealed, "req-1", "cloudflare"),
    cfToken,
  );
  // Moved to another request, another platform, or changed on the way: refused.
  await assert.rejects(
    openSecret(intake.privateJwk, sealed, "req-2", "cloudflare"),
  );
  await assert.rejects(openSecret(intake.privateJwk, sealed, "req-1", "other"));
  const parts = sealed.split(".");
  const data = Buffer.from(parts[3], "base64url");
  data[0] ^= 1;
  parts[3] = data.toString("base64url");
  await assert.rejects(
    openSecret(intake.privateJwk, parts.join("."), "req-1", "cloudflare"),
  );
  // Its header names the request, but rewriting that header breaks the seal.
  const header = JSON.parse(
    Buffer.from(sealed.split(".")[0], "base64url").toString(),
  );
  const moved = [
    Buffer.from(
      JSON.stringify({ ...header, ctx: sealContext("req-2", "cloudflare") }),
    ).toString("base64url"),
    ...sealed.split(".").slice(1),
  ].join(".");
  await assert.rejects(
    openSecret(intake.privateJwk, moved, "req-2", "cloudflare"),
    /doesn't open/,
  );
  using otherDir = mkdtempDisposableSync(resolve(tmpdir(), "ops-seal-"));
  const other = await createVault(otherDir.path).intake();
  await assert.rejects(
    openSecret(other.privateJwk, sealed, "req-1", "cloudflare"),
  );
});

test("a revoked token blocks every site it watched, with one push, and probes go on", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const { site, api } = await connectAll(w);
  const before = w.store.all("pushes").length;
  w.cf.revoked = true;
  const [account] = cloudflareOf(w);
  await w.owned(`/api/connections/${account.id}/refresh`, "POST");
  await w.pump();
  assert.equal(
    w.store.require("connections", account.id).status,
    "needs_sign_in",
  );
  for (const id of [site.id, api.id])
    assert.ok(platformOf(w, id).every((c) => c.status === "needs_sign_in"));
  const fresh = w.store
    .all("pushes")
    .slice(before)
    .map((p) => p.body);
  assert.equal(fresh.length, 1, JSON.stringify(fresh));
  assert.match(
    fresh[0],
    /no longer accepts the workbench's token, so 3 sites aren't being watched/,
  );
  // Nothing is claimed for blocked resources, while site checks continue.
  w.due();
  for (const c of w.store.all("resources"))
    w.store.put("resources", { ...c, nextDueAt: new Date(0).toISOString() });
  const kinds = await w.pump();
  assert.ok(!kinds.includes("deployments"));
  assert.ok(kinds.includes("probe"));
  // Last-known deployments stay visible.
  assert.ok(
    (await w.owned(`/api/projects/${site.id}/operations/deployments`)).body
      .deployments.length,
  );
  // A replaced token brings them back.
  w.cf.revoked = false;
  const replaced = await w.addToken(cfToken, account.id);
  assert.equal(replaced.status, 202);
  await w.pump();
  assert.equal(w.store.require("connections", account.id).status, "connected");
  assert.ok(platformOf(w, site.id).every((c) => c.status === "connected"));
  // A refused replacement keeps the token in use.
  const bad = await w.addToken("not-a-valid-token-at-all", account.id);
  assert.equal(bad.status, 202);
  await w.pump();
  const r = (await w.owned(`/api/connections/requests/${bad.requestId}`)).body;
  assert.equal(r.status, "refused");
  assert.equal(w.vault.credential(account.id)?.token, cfToken);
  assert.equal(w.store.require("connections", account.id).status, "connected");
});

test("disconnecting forgets the token in the runner and what it found", async (t) => {
  const w = await workbench(t);
  const { site } = await connectAll(w);
  const [account] = cloudflareOf(w);
  assert.equal(
    (await w.owned(`/api/connections/${account.id}`, "DELETE")).status,
    202,
  );
  await w.pump();
  assert.equal(w.vault.credential(account.id), undefined);
  assert.deepEqual(cloudflareOf(w), []);
  assert.deepEqual(
    w.store.all("resources").filter((r) => r.platform),
    [],
  );
  assert.deepEqual(platformOf(w, site.id), []);
  // Its site checks stay, as the owner's to remove.
  assert.ok(connected(w, site.id).some((c) => c.adapter === "site"));
});

test("one account's token changes run in order, and nothing brings back a removed token", async (t) => {
  const { state, vault, platformConfig } = await fakeCloudflare(t);
  const intake = await vault.intake();
  const add = async (
    connectionId: string,
    requestId: string,
    version: number,
  ) =>
    ({
      adapter: "cloudflare",
      operation: "connect",
      credential: connectionId,
      input: {
        requestId,
        credentialVersion: version,
        sealed: await sealSecret(
          intake.publicKey,
          cfToken,
          requestId,
          "cloudflare",
        ),
      },
    }) as const;
  const remove = (connectionId: string) =>
    ({
      adapter: "cloudflare",
      operation: "disconnect",
      credential: connectionId,
      input: { requestId: randomUUID(), credentialVersion: 2 },
    }) as const;
  let release!: () => void;
  state.verifyGate = new Promise<void>((done) => (release = done));
  // A disconnect arriving while a replacement is still being checked waits.
  const replacing = run(
    await add("acct", "r1", 2),
    vault,
    egress,
    platformConfig,
  );
  let removed = false;
  const removing = run(remove("acct"), vault, egress, platformConfig);
  removing.then(() => (removed = true));
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(removed, false, "The removal waits for the check");
  release();
  assert.equal((await replacing).ok, true);
  assert.equal((await removing).ok, true);
  assert.equal(vault.credential("acct"), undefined);
  // A check that ends after a removal can't store its token again.
  state.verifyGate = new Promise<void>((done) => (release = done));
  const slow = run(await add("other", "r2", 2), vault, egress, platformConfig);
  await new Promise((done) => setTimeout(done, 20));
  vault.forgetCredential("other");
  release();
  const late = await slow;
  assert.equal(late.ok, false);
  assert.match(late.error!, /disconnect came first/);
  assert.equal(vault.credential("other"), undefined);
  // Nor can an older token replace a newer one.
  state.verifyGate = undefined;
  vault.storeCredential("newer", {
    platform: "cloudflare",
    token: "newer-token-value",
    version: 3,
    storedAt: new Date().toISOString(),
  });
  assert.equal(
    (await run(await add("newer", "r3", 2), vault, egress, platformConfig)).ok,
    false,
  );
  assert.equal(vault.credential("newer")?.token, "newer-token-value");
});

test("a disconnect waits for a replacement being checked, and the token stays gone", async (t) => {
  const w = await workbench(t);
  await connectAll(w);
  const [account] = cloudflareOf(w);
  assert.equal((await w.addToken(cfToken, account.id)).status, 202);
  assert.equal(
    (await w.addToken(cfToken, account.id)).status,
    409,
    "One change at a time",
  );
  let release!: () => void;
  w.cf.verifyGate = new Promise<void>((done) => (release = done));
  await w.owned(`/api/connections/${account.id}/refresh`, "POST");
  const first = (
    await w.runner("/claim", { protocol: runnerProtocol, capacity: 8 })
  ).body.jobs as Job[];
  const checking = first.find((x) => x.operation === "connect");
  assert.ok(checking);
  assert.ok(
    !first.some((x) => x.operation === "resources"),
    "No discovery while the token changes",
  );
  const running = run(checking, w.vault, egress, w.platformConfig);
  assert.equal(
    (await w.owned(`/api/connections/${account.id}`, "DELETE")).status,
    202,
  );
  assert.equal(
    (await w.addToken(cfToken, account.id)).status,
    409,
    "Not while it's being disconnected",
  );
  const second = (
    await w.runner("/claim", { protocol: runnerProtocol, capacity: 8 })
  ).body.jobs as Job[];
  assert.ok(
    !second.some((x) => x.operation === "disconnect"),
    "The disconnect waits for the check",
  );
  release();
  const answered = await w.runner(`/jobs/${checking.id}/report`, {
    leaseToken: checking.leaseToken,
    operation: checking.operation,
    output: await running,
  });
  assert.equal(answered.status, 200);
  await w.pump();
  assert.equal(w.vault.credential(account.id), undefined);
  assert.deepEqual(cloudflareOf(w), []);
  // A token the runner hasn't started on is dropped by a disconnect.
  const sent = await w.addToken();
  assert.equal(sent.status, 202);
  const [fresh] = cloudflareOf(w);
  assert.equal(
    (await w.owned(`/api/connections/${fresh.id}`, "DELETE")).status,
    202,
  );
  const dropped = w.store.require("credentialRequests", sent.requestId);
  assert.equal(dropped.status, "refused");
  assert.equal(dropped.sealed, undefined, "Its sealed copy goes too");
  await w.pump();
  assert.equal(w.vault.credential(fresh.id), undefined);
  assert.deepEqual(cloudflareOf(w), []);
});

test("a runner without an account's token asks to sign in again, hourly", async (t) => {
  const w = await workbench(t);
  const { site } = await connectAll(w);
  const [account] = cloudflareOf(w);
  // The runner's vault lost it, as after moving it without its files.
  rmSync(resolve(w.directory, "credentials", `${account.id}.json`));
  await w.owned(`/api/connections/${account.id}/refresh`, "POST");
  const kinds = await w.pump();
  assert.equal(
    kinds.filter((k) => k === "resources").length,
    1,
    "Not asked again straight away",
  );
  const after = w.store.require("connections", account.id);
  assert.equal(after.status, "needs_sign_in");
  assert.match(after.lastError!, /doesn't have this connection's token/);
  assert.equal(after.discoverRequestedAt, undefined);
  assert.ok(Date.parse(after.nextCheckAt!) > Date.now() + 30 * 60_000);
  assert.ok(platformOf(w, site.id).length);
  assert.ok(platformOf(w, site.id).every((c) => c.status === "needs_sign_in"));
  // A new token brings it back.
  assert.equal((await w.addToken(cfToken, account.id)).status, 202);
  await w.pump();
  assert.equal(w.store.require("connections", account.id).status, "connected");
});

test("reports about a replaced token are ignored, and the protocol must match", async (t) => {
  const w = await workbench(t);
  await connectAll(w);
  const [account] = cloudflareOf(w);
  w.store.put("connections", {
    ...account,
    credentialVersion: account.credentialVersion + 1,
    discoverRequestedAt: new Date().toISOString(),
  });
  const claim = await w.runner("/claim", {
    protocol: runnerProtocol,
    capacity: 8,
  });
  const work = (claim.body.jobs as Job[]).find(
    (x) => x.operation === "resources",
  )!;
  const stale = await w.runner(`/jobs/${work.id}/report`, {
    leaseToken: work.leaseToken,
    operation: "resources",
    output: {
      credentialVersion: account.credentialVersion,
      outcome: "unauthorized",
      accounts: [],
      proven: [],
      missing: [],
      resources: [],
      complete: [],
    },
  });
  assert.equal(stale.status, 200);
  assert.equal(w.store.require("connections", account.id).status, "connected");
  assert.equal(
    (await w.runner("/claim", { protocol: runnerProtocol - 1, capacity: 4 }))
      .status,
    409,
  );
});

test("end to end: a real runner takes a sealed token, and no application file ever holds it", async (t) => {
  const { spawn } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const { readdirSync, readFileSync } = await import("node:fs");
  const { getRequestListener } = await import("@hono/node-server");
  const state = cloudflareState();
  const api = cloudflareApi(state);
  const apiPort = await listen(api);
  const home = mkdtempSync(resolve(tmpdir(), "ops-platforms-home-"));
  const vaultDir = mkdtempSync(resolve(tmpdir(), "ops-platforms-vault-"));
  const domain = new Domain(new Store(resolve(home, "workspace.sqlite")));
  const { store } = domain;
  const data = new OperationsData(resolve(home, "operations.sqlite"));
  const app = createApp(
    store,
    config,
    { call: async () => ({}) },
    undefined,
    () => true,
    fetch,
    data,
  );
  const server = createServer((req, res) =>
    getRequestListener(app.fetch)(req, res),
  );
  const appPort = await listen(server);
  const runner = spawn(process.execPath, ["runner/main.ts"], {
    cwd: resolve(import.meta.dirname, ".."),
    env: {
      PATH: process.env.PATH,
      WORKSPACE_URL: `http://127.0.0.1:${appPort}`,
      RUNNER_TOKEN: config.runnerToken,
      RUNNER_DIR: vaultDir,
      RUNNER_APP_ORIGIN: config.origin,
      RUNNER_ALLOW_PRIVATE_ADDRESSES: "true",
      RUNNER_API_CLOUDFLARE: `http://127.0.0.1:${apiPort}/client/v4`,
    },
    stdio: "ignore",
  });
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      runner.kill("SIGKILL");
      await new Promise((done) => runner.once("exit", done));
    }
    await close(server);
    await close(api);
    data.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(vaultDir, { recursive: true, force: true });
  });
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
  const until = async <T>(
    what: string,
    ready: () => Promise<T> | T,
    ms = 30_000,
  ) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await ready();
      if (value) return value;
      assert.ok(Date.now() < deadline, `Timed out waiting: ${what}`);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  const site = domain.createProject(owner, "Site");
  store.put("projects", {
    ...store.require("projects", site.id),
    sources: [
      {
        id: "r",
        profile: "git_source",
        remote: "https://github.com/acme/site",
        name: "acme/site",
      },
    ],
  });
  // The browser's part: the runner's intake key, then the token sealed to it.
  const intakeKey = await until(
    "the runner's intake key",
    async () => (await owned("/api/connections")).body.intakeKey,
  );
  const requestId = randomUUID();
  const sealed = await sealSecret(intakeKey, cfToken, requestId, "cloudflare");
  const sent = await owned("/api/connections", "POST", {
    requestId,
    adapter: "cloudflare",
    sealed,
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  // No owner step after that: the site is found, connected and collected.
  const deployments = await until("its deployments", async () => {
    const r = await owned(`/api/projects/${site.id}/operations/deployments`);
    return r.body.deployments?.length ? r.body.deployments : undefined;
  });
  assert.ok(deployments.some((d: DeploymentView) => d.id === "dep-live"));
  const request = store.require("credentialRequests", requestId);
  assert.equal(request.status, "done");
  assert.equal(
    request.sealed,
    undefined,
    "The sealed copy is gone once answered",
  );
  runner.kill("SIGTERM");
  await new Promise((done) => runner.once("exit", done));
  // Every file the application wrote, the WAL included: never the token.
  for (const name of readdirSync(home)) {
    const bytes = readFileSync(resolve(home, name));
    assert.ok(!bytes.includes(cfToken), `${name} holds the token`);
    for (const secret of neverCollected)
      assert.ok(!bytes.includes(secret), `${name} holds ${secret}`);
  }
  // The runner's vault holds it, and only there.
  assert.ok(
    readdirSync(resolve(vaultDir, "credentials")).some((name) =>
      readFileSync(resolve(vaultDir, "credentials", name), "utf8").includes(
        cfToken,
      ),
    ),
  );
});
