// What the hosting platform tests, split by area into
// operations-platforms-*.test.ts, start from: a fake Cloudflare, and the
// application with the runner's side played against it.
import { projectResources } from "../server/connections/links.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { OperationsData } from "../server/connections/data.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import { integrationsFor, runJob, type RunnerConfig } from "../runner/core.ts";
import type { Passkeys } from "../runner/passkeys.ts";
import { createVault } from "../runner/vault.ts";
import { runnerProtocol, type Job } from "../contract/runner-protocol.ts";
import { sealSecret } from "../contract/seal.ts";
import {
  cfToken,
  cloudflareApi,
  cloudflareState,
  close,
  listen,
} from "./cloudflare-fixture.ts";

export const owner = "local-owner";

export const config: Config = {
  origin: "http://localhost:3080",
  previewOrigin: "http://preview.localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  runnerToken: "runner-platforms-secret",
  dataDir: "/tmp/test",
};

export const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;

export const egress = { allowPrivate: true };

export async function fakeCloudflare(t: TestContext) {
  const state = cloudflareState();
  const server = cloudflareApi(state);
  const port = await listen(server);
  t.after(() => close(server));
  const directory = mkdtempSync(resolve(tmpdir(), "ops-platforms-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = createVault(directory);
  const platformConfig: RunnerConfig = {
    apiBases: { cloudflare: `http://127.0.0.1:${port}/client/v4` },
  };
  return { state, vault, platformConfig, directory };
}

/** A stored token, as the runner keeps one after accepting it. */
export const storeToken = (
  vault: ReturnType<typeof createVault>,
  id = "acct",
) =>
  vault.storeCredential(id, {
    platform: "cloudflare",
    token: cfToken,
    version: 1,
    storedAt: new Date().toISOString(),
  });

/** Runs one job as the runner would, without an application. */
export const run = (
  job: Omit<Job, "id" | "leaseToken"> & { id?: string; leaseToken?: string },
  vault: ReturnType<typeof createVault>,
  egress: { allowPrivate?: boolean },
  platformConfig: RunnerConfig,
): Promise<any> =>
  runJob({ id: "job", leaseToken: "l", ...job } as Job, {
    vault,
    passkeys: {} as Passkeys,
    egress,
    integrations: integrationsFor(platformConfig),
    apiBases: platformConfig.apiBases,
  });

/** The application, with the runner's side played in-process against the fake. */
export async function workbench(t: TestContext) {
  const cf = await fakeCloudflare(t);
  const domain = new Domain(new Store());
  const { store } = domain;
  const data = new OperationsData();
  const app = createApp(
    store,
    config,
    { call: async () => ({}) },
    undefined,
    () => true,
    async () => new Response(null, { status: 201 }),
    data,
  );
  const send = async (
    path: string,
    method: string,
    headers: Record<string, string>,
    body?: unknown,
  ) => {
    const r = await app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const owned = (path: string, method = "GET", body?: unknown) =>
    send(path, method, { cookie }, body);
  const runner = (path: string, body: unknown) =>
    send(
      `/api/runner${path}`,
      "POST",
      { authorization: `Bearer ${config.runnerToken}` },
      body,
    );
  const intakeKey = (await cf.vault.intake()).publicKey;
  /** Claims and answers work until there's none, as the runner would. */
  async function pump(rounds = 20) {
    const kinds: string[] = [];
    for (let i = 0; i < rounds; i++) {
      const r = await runner("/claim", {
        protocol: runnerProtocol,
        capacity: 8,
        intakeKey,
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const jobs = r.body.jobs as Job[];
      if (!jobs.length) return kinds;
      for (const job of jobs) {
        kinds.push(job.operation);
        const output =
          job.operation === "probe"
            ? {
                ok: true,
                status: 200,
                latencyMs: 5,
                tlsExpiresAt: new Date(
                  Date.now() + 90 * 86_400_000,
                ).toISOString(),
              }
            : [
                  "connect",
                  "disconnect",
                  "resources",
                  "deployments",
                  "build-log",
                ].includes(job.operation)
              ? await run(job, cf.vault, egress, cf.platformConfig)
              : assert.fail(`Unexpected job ${job.operation}`);
        const answered = await runner(`/jobs/${job.id}/report`, {
          leaseToken: job.leaseToken,
          operation: job.operation,
          output,
        });
        assert.equal(answered.status, 200, JSON.stringify(answered.body));
      }
    }
    return kinds;
  }
  const project = (name: string, remotes: string[] = []) => {
    const p = domain.createProject(owner, name);
    return store.put("projects", {
      ...store.require("projects", p.id),
      sources: remotes.map((remote) => ({
        id: randomUUID(),
        profile: "git_source" as const,
        remote,
        name: remote,
      })),
    });
  };
  /** Seals and sends a token as the browser does. */
  async function addToken(token = cfToken, connectionId?: string) {
    const requestId = randomUUID();
    const sealed = await sealSecret(intakeKey, token, requestId, "cloudflare");
    const r = await owned("/api/connections", "POST", {
      requestId,
      adapter: "cloudflare",
      sealed,
      ...(connectionId && { connectionId }),
    });
    return { ...r, requestId, sealed };
  }
  const subscribe = () =>
    store.put("pushSubscriptions", {
      ...entity(),
      ownerId: owner,
      endpoint: "https://push.example/x",
      p256dh: "k",
      auth: "a",
      label: "Phone",
    });
  /** Makes every platform resource due now. */
  const due = () => {
    for (const c of store.all("resources"))
      if (c.platform)
        store.put("resources", {
          ...c,
          nextDeploymentsAt: new Date(0).toISOString(),
        });
  };
  return {
    ...cf,
    cf: cf.state,
    domain,
    store,
    data,
    owned,
    runner,
    pump,
    project,
    addToken,
    subscribe,
    due,
  };
}

export type Workbench = Awaited<ReturnType<typeof workbench>>;

/** The owner's Cloudflare connections, not their site checks' connection. */
export const cloudflareOf = (w: Workbench) =>
  w.store.all("connections").filter((a) => a.adapter === "cloudflare");

/** A project's resources, each with how it came to the project. */
export const connected = (w: Workbench, projectId: string) =>
  projectResources(w.store, projectId).map((x) => ({
    ...x.resource,
    origin: x.link.origin,
  }));

export const platformOf = (w: Workbench, projectId: string) =>
  connected(w, projectId).filter((c) => !!c.platform);

/** Five projects: two by repository, one by a domain, two sharing a repository. */
export async function connectAll(w: Workbench) {
  const site = w.project("Site", ["https://github.com/acme/site"]);
  const api = w.project("Api", ["git@github.com:Acme/API.git"]);
  const docs = w.project("Docs");
  const sharedA = w.project("Shared A", ["https://github.com/acme/shared"]);
  const sharedB = w.project("Shared B", ["https://github.com/acme/shared.git"]);
  // The owner already checks the docs site: that's how its Worker is placed.
  const probe = await w.owned(
    `/api/projects/${docs.id}/operations/probes`,
    "POST",
    {
      url: "https://docs.example/",
    },
  );
  assert.equal(probe.status, 201, JSON.stringify(probe.body));
  await w.pump();
  const sent = await w.addToken();
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await w.pump();
  return { site, api, docs, sharedA, sharedB };
}
