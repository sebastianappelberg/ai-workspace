// Hosting platforms: a Cloudflare token sealed in the browser for the runner,
// discovery that connects each project's Pages projects and Workers by itself,
// deployments and domains on the Overview, and named fields only throughout.
import { putResource } from "./resource-fixture.ts";
import {
  linkedProjects,
  projectResources,
} from "../server/connections/links.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, mkdtempSync, rmSync } from "node:fs";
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
import { tokenAdapter, type Platform } from "../integrations/shared/token.ts";
import { fakeIntegration } from "./integration-fake.ts";
import { sealContext, sealSecret, openSecret } from "../contract/seal.ts";
import {
  githubRepository,
  type DeploymentView,
  type ProductionSummary,
} from "../contract/platforms.ts";
import {
  cfToken,
  cloudflareApi,
  cloudflareState,
  close,
  commits,
  listen,
  neverCollected,
} from "./cloudflare-fixture.ts";

const owner = "local-owner";
const config: Config = {
  origin: "http://localhost:3080",
  previewOrigin: "http://preview.localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  runnerToken: "runner-platforms-secret",
  dataDir: "/tmp/test",
};
const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
const egress = { allowPrivate: true };

async function fakeCloudflare(t: test.TestContext) {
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
const storeToken = (vault: ReturnType<typeof createVault>, id = "acct") =>
  vault.storeCredential(id, {
    platform: "cloudflare",
    token: cfToken,
    version: 1,
    storedAt: new Date().toISOString(),
  });
/** Runs one job as the runner would, without an application. */
const run = (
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
const address = (
  resourceType: string,
  name: string,
  extra: Record<string, string> = {},
) => ({
  resourceType,
  externalAccountId: "acc1",
  name,
  ...extra,
});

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

test("the runner lists Pages projects and Workers with named fields only", async (t) => {
  const { state, vault, platformConfig } = await fakeCloudflare(t);
  storeToken(vault);
  const found = await run(
    {
      adapter: "cloudflare",
      operation: "resources",
      credential: "acct",
      input: { credentialVersion: 1 },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(found.outcome, "ok", found.message);
  assert.deepEqual(found.accounts, [{ id: "acc1", name: "Acme" }]);
  assert.deepEqual(found.proven.sort(), ["builds", "pages", "workers"]);
  assert.deepEqual(found.missing, []);
  const byName = Object.fromEntries(
    found.resources.map((r: any) => [r.name, r]),
  );
  assert.deepEqual(byName.site.repository, {
    provider: "github",
    owner: "acme",
    name: "site",
  });
  assert.equal(byName.site.productionBranch, "main");
  assert.deepEqual(
    byName.site.domains.map((d: any) => [d.host, d.kind]),
    [
      ["site.example", "custom"],
      ["site.pages.dev", "platform"],
    ],
  );
  assert.equal(byName.site.details.framework, "astro");
  assert.equal(byName.loose.repository, undefined, "A direct upload has none");
  // A Worker's repository comes from the build of its live version.
  assert.deepEqual(byName.api.repository, {
    provider: "github",
    owner: "acme",
    name: "api",
  });
  assert.equal(byName.api.tag, "tag-api");
  assert.deepEqual(byName.api.domains.map((d: any) => d.host).sort(), [
    "api.acme.workers.dev",
    "api.example",
  ]);
  assert.equal(byName.docs.repository, undefined, "Deployed with wrangler");
  assert.equal(byName.docs.details.deployedFrom, "wrangler");
  const sent = JSON.stringify(found);
  for (const secret of [...neverCollected, cfToken])
    assert.ok(!sent.includes(secret), `${secret} stayed in the runner`);
  // Only Cloudflare's API was asked, and only to read.
  assert.ok(state.requests.length > 5);
});

test("a token without builds access still lists Pages and Workers", async (t) => {
  const { state, vault, platformConfig } = await fakeCloudflare(t);
  storeToken(vault);
  state.refuse.add("builds");
  const found = await run(
    {
      adapter: "cloudflare",
      operation: "resources",
      credential: "acct",
      input: { credentialVersion: 1 },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(found.outcome, "ok");
  assert.deepEqual(found.missing, ["builds"]);
  assert.ok(found.complete.includes("workers"));
  assert.ok(
    found.resources.some((r: any) => r.name === "api" && !r.repository),
  );
  const collected = await run(
    {
      adapter: "cloudflare",
      operation: "deployments",
      credential: "acct",
      input: { ...address("worker", "api", { tag: "tag-api" }) },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal((collected as any).outcome, "ok");
  assert.deepEqual((collected as any).missing, ["builds"]);
  assert.equal((collected as any).deployments[0].status, "live");
  // A revoked token is refused everywhere.
  state.revoked = true;
  const refused = await run(
    {
      adapter: "cloudflare",
      operation: "resources",
      credential: "acct",
      input: { credentialVersion: 1 },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(refused.outcome, "unauthorized");
  assert.deepEqual(refused.resources, []);
});

test("the runner collects Pages and Workers deployments, domains and build logs", async (t) => {
  const { vault, platformConfig } = await fakeCloudflare(t);
  storeToken(vault);
  const pages: any = await run(
    {
      adapter: "cloudflare",
      operation: "deployments",
      credential: "acct",
      input: { ...address("pages-project", "site") },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(pages.outcome, "ok", pages.message);
  assert.equal(pages.live, "dep-live");
  const status = Object.fromEntries(
    pages.deployments.map((d: any) => [d.id, [d.environment, d.status]]),
  );
  assert.deepEqual(status, {
    "dep-new": ["production", "failed"],
    "dep-live": ["production", "live"],
    "dep-old": ["production", "superseded"],
    "dep-prev": ["preview", "live"],
  });
  const failed = pages.deployments.find((d: any) => d.id === "dep-new");
  assert.equal(failed.commit, commits.failed);
  assert.equal(failed.branch, "main");
  assert.equal(failed.build, "dep-new");
  assert.deepEqual(pages.domains, [
    {
      host: "site.example",
      kind: "custom",
      status: "active",
      zone: "Cloudflare",
    },
    { host: "site.pages.dev", kind: "platform", status: "active" },
  ]);
  const worker: any = await run(
    {
      adapter: "cloudflare",
      operation: "deployments",
      credential: "acct",
      input: {
        ...address("worker", "api", {
          tag: "tag-api",
          productionBranch: "main",
        }),
      },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(worker.outcome, "ok", worker.message);
  assert.equal(worker.live, "wd-2");
  const live = worker.deployments.find((d: any) => d.id === "wd-2");
  assert.equal(live.status, "live");
  assert.equal(
    live.commit,
    commits.api2,
    "The commit of the version with most traffic",
  );
  assert.deepEqual(live.versions, [
    { id: "v2", percentage: 90, commit: commits.api2, build: "b2" },
    { id: "v1", percentage: 10, commit: commits.api1, build: "b1" },
  ]);
  assert.equal(
    worker.deployments.find((d: any) => d.id === "wd-1").status,
    "superseded",
  );
  // A failed production build that never deployed, and a preview version.
  const b3 = worker.deployments.find((d: any) => d.build === "b3");
  assert.deepEqual([b3.environment, b3.status], ["production", "failed"]);
  const b4 = worker.deployments.find((d: any) => d.build === "b4");
  assert.deepEqual([b4.environment, b4.status], ["preview", "live"]);
  assert.ok(!worker.deployments.some((d: any) => d.id === "build-b2"));
  assert.deepEqual(worker.domains.map((d: any) => d.host).sort(), [
    "api.acme.workers.dev",
    "api.example",
  ]);
  for (const secret of [...neverCollected, cfToken]) {
    assert.ok(!JSON.stringify(pages).includes(secret), secret);
    assert.ok(!JSON.stringify(worker).includes(secret), secret);
  }
  // Build logs, with the token taken out even where a build printed it.
  const pagesLog: any = await run(
    {
      adapter: "cloudflare",
      operation: "build-log",
      credential: "acct",
      input: {
        deploymentId: "dep-new",
        build: "dep-new",
        ...address("pages-project", "site"),
      },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(pagesLog.outcome, "ok");
  assert.equal(pagesLog.lines.length, 2);
  assert.ok(!JSON.stringify(pagesLog).includes(cfToken));
  const workerLog: any = await run(
    {
      adapter: "cloudflare",
      operation: "build-log",
      credential: "acct",
      input: {
        deploymentId: "build-b3",
        build: "b3",
        ...address("worker", "api", { tag: "tag-api" }),
      },
    },
    vault,
    egress,
    platformConfig,
  );
  // Every page is read, so the failure at the end is there.
  assert.deepEqual(
    workerLog.lines.map((l: any) => l.line),
    ["Installing dependencies", "npm ERR! missing script: build"],
  );
  assert.equal(workerLog.truncated, undefined);
  assert.equal(workerLog.incomplete, undefined);
  // A resource gone from the platform says so.
  const gone: any = await run(
    {
      adapter: "cloudflare",
      operation: "deployments",
      credential: "acct",
      input: { ...address("pages-project", "nope") },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(gone.outcome, "not_found");
});

test("Workers builds are tied to versions by the documented map's keys", async (t) => {
  const { state, vault, platformConfig } = await fakeCloudflare(t);
  storeToken(vault);
  for (const b of Object.values(state.buildsByVersion))
    assert.equal(b.version_id, undefined, "The fixture has no embedded id");
  // Without a build list to fall back on, only the map ties them.
  const worker: any = await run(
    {
      adapter: "cloudflare",
      operation: "deployments",
      credential: "acct",
      input: { ...address("worker", "api", { productionBranch: "main" }) },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(worker.outcome, "ok", worker.message);
  const live = worker.deployments.find((d: any) => d.id === "wd-2");
  assert.equal(live.commit, commits.api2);
  assert.equal(live.build, "b2", "Its build log can be fetched");
  assert.deepEqual(
    live.versions.map((v: any) => v.commit),
    [commits.api2, commits.api1],
  );
  assert.equal(
    worker.deployments.find((d: any) => d.id === "wd-1").build,
    "b1",
  );
});

test("a paged Workers build log is read to its end, with the last lines kept", async (t) => {
  const { state, vault, platformConfig } = await fakeCloudflare(t);
  storeToken(vault);
  const log = (build: string) =>
    run(
      {
        adapter: "cloudflare",
        operation: "build-log",
        credential: "acct",
        input: {
          deploymentId: `build-${build}`,
          build,
          ...address("worker", "api", { tag: "tag-api" }),
        },
      },
      vault,
      egress,
      platformConfig,
    ) as Promise<any>;
  // Longer than is kept: the start goes, the failure stays.
  state.buildLogs.long = Array.from({ length: 5 }, (_, page) => ({
    lines: Array.from({ length: 600 }, (_, n) => [
      Date.now(),
      page === 4 && n === 599 ? "Error: the real failure" : `line ${page}.${n}`,
    ]),
  }));
  const long = await log("long");
  assert.equal(long.outcome, "ok", long.message);
  assert.equal(long.lines.length, 2000);
  assert.equal(long.lines.at(-1).line, "Error: the real failure");
  assert.equal(long.lines[0].line, "line 1.400");
  assert.equal(long.truncated, true);
  assert.equal(long.incomplete, undefined);
  // More pages than are read: said to be incomplete, not taken as whole.
  state.buildLogs.endless = Array.from({ length: 80 }, (_, page) => ({
    lines: [[Date.now(), `page ${page}`]],
  }));
  const endless = await log("endless");
  assert.equal(endless.outcome, "ok");
  assert.equal(endless.incomplete, true);
  assert.equal(endless.lines.length, 50);
  // A platform that says it cut the log but gives no way on.
  state.buildLogs.cut = [
    { lines: [[Date.now(), "start"]], answer: { truncated: true } },
  ];
  const cut = await log("cut");
  assert.deepEqual(
    cut.lines.map((l: any) => l.line),
    ["start"],
  );
  assert.equal(cut.incomplete, true);
});

test("a second platform plugs in through its own module only", async (t) => {
  // Its own auth header and its own words for states.
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    res.writeHead(req.headers["x-api-key"] === "other-token-123" ? 200 : 401, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listen(server);
  t.after(() => close(server));
  const other: Platform = {
    name: "Other",
    areaOf: () => undefined,
    async verify(api) {
      await api.get("/me");
      return [{ id: "team", name: "Team" }];
    },
    async resources(api) {
      return {
        accounts: await this.verify(api),
        proven: ["pages"],
        missing: [],
        complete: ["pages"],
        resources: [
          {
            type: "pages-project",
            externalAccountId: "team",
            name: "blog",
            repository: { provider: "github", owner: "acme", name: "blog" },
            domains: [
              { host: "blog.example", kind: "custom", status: "active" },
            ],
            details: {},
          },
        ],
      };
    },
    async collect(api) {
      await api.get("/deploys");
      return {
        deployments: [
          {
            id: "d1",
            environment: "production",
            // "READY" on its own API, mapped by its module.
            status: "live",
            stage: "READY",
            createdOn: new Date().toISOString(),
          },
        ],
        live: "d1",
        missing: [],
      };
    },
    async buildLog() {
      return { lines: [] };
    },
  };
  const directory = mkdtempSync(resolve(tmpdir(), "ops-other-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = createVault(directory);
  const intake = await vault.intake();
  const platformConfig: RunnerConfig = {
    integrations: [
      fakeIntegration(tokenAdapter("other", other), {
        name: "Other",
        auth: {
          type: "token",
          header: "X-API-Key",
          setup: {
            steps: [{ text: "Make a token." }],
            field: { label: "Token", placeholder: "Paste it" },
          },
        },
        api: `http://127.0.0.1:${port}`,
        hosts: ["127.0.0.1"],
        builtIn: "*",
      }),
    ],
  };
  const requestId = randomUUID();
  const added = await run(
    {
      adapter: "other",
      operation: "connect",
      credential: "acct",
      input: {
        requestId,
        credentialVersion: 1,
        sealed: await sealSecret(
          intake.publicKey,
          "other-token-123",
          requestId,
          "other",
        ),
      },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.deepEqual(added, {
    ok: true,
    accounts: [{ id: "team", name: "Team" }],
  });
  const found = await run(
    {
      adapter: "other",
      operation: "resources",
      credential: "acct",
      input: { credentialVersion: 1 },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(found.resources[0].name, "blog");
  const collected: any = await run(
    {
      adapter: "other",
      operation: "deployments",
      credential: "acct",
      input: {
        resourceType: "pages-project",
        externalAccountId: "team",
        name: "blog",
      },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(collected.outcome, "ok");
  assert.equal(collected.live, "d1");
  // A wrong token is refused before anything is stored.
  const wrong = randomUUID();
  const refused = await run(
    {
      adapter: "other",
      operation: "connect",
      credential: "acct2",
      input: {
        requestId: wrong,
        credentialVersion: 1,
        sealed: await sealSecret(
          intake.publicKey,
          "not-the-token",
          wrong,
          "other",
        ),
      },
    },
    vault,
    egress,
    platformConfig,
  );
  assert.equal(refused.ok, false);
  assert.equal(vault.credential("acct2"), undefined);
});

/** The application, with the runner's side played in-process against the fake. */
async function workbench(t: test.TestContext) {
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
type Workbench = Awaited<ReturnType<typeof workbench>>;
/** The owner's Cloudflare connections, not their site checks' connection. */
const cloudflareOf = (w: Workbench) =>
  w.store.all("connections").filter((a) => a.adapter === "cloudflare");
/** A project's resources, each with how it came to the project. */
const connected = (w: Workbench, projectId: string) =>
  projectResources(w.store, projectId).map((x) => ({
    ...x.resource,
    origin: x.link.origin,
  }));
const platformOf = (w: Workbench, projectId: string) =>
  connected(w, projectId).filter((c) => !!c.platform);

/** Five projects: two by repository, one by a domain, two sharing a repository. */
async function connectAll(w: Workbench) {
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

test("one token connects each project's sites by itself, and nothing else holds it", async (t) => {
  const w = await workbench(t);
  // Nowhere to seal a token until the runner has reported its intake key.
  const early = await w.owned("/api/connections", "POST", {
    requestId: randomUUID(),
    adapter: "cloudflare",
    sealed: `${"A".repeat(40)}..${"A".repeat(16)}.AAAA.${"A".repeat(22)}`,
  });
  assert.equal(early.status, 409);
  const { site, api, docs, sharedA, sharedB } = await connectAll(w);
  const listed = (await w.owned("/api/connections")).body;
  assert.equal(listed.connections.length, 1);
  assert.equal(listed.connections[0].status, "connected");
  assert.deepEqual(listed.connections[0].accounts, [
    { id: "acc1", name: "Acme" },
  ]);
  assert.deepEqual(listed.connections[0].proven.sort(), [
    "builds",
    "pages",
    "workers",
  ]);
  // The token went only to the runner's vault; the sealed copy is gone.
  assert.equal(w.vault.credential(listed.connections[0].id)?.token, cfToken);
  const request = w.store.all("credentialRequests")[0];
  assert.equal(request.status, "done");
  assert.equal(request.sealed, undefined);
  const site1 = platformOf(w, site.id);
  assert.deepEqual(
    site1.map((c) => [c.type, c.name, c.origin]),
    [["pages-project", "site", "discovered"]],
  );
  assert.deepEqual(
    platformOf(w, api.id).map((c) => [c.type, c.name]),
    [["worker", "api"]],
    "Matched by the repository its builds name, whatever its case",
  );
  assert.deepEqual(
    platformOf(w, docs.id).map((c) => c.name),
    ["docs"],
    "Matched by a domain the owner already checks",
  );
  assert.deepEqual(platformOf(w, sharedA.id), []);
  assert.deepEqual(platformOf(w, sharedB.id), []);
  // Site checks on each one's domains, the custom ones first.
  const probes = (id: string) =>
    connected(w, id)
      .filter((c) => c.adapter === "site")
      .map((c) => [c.baseUrl, c.origin]);
  assert.deepEqual(probes(site.id), [["https://site.example/", "discovered"]]);
  assert.deepEqual(probes(api.id), [["https://api.example/", "discovered"]]);
  assert.deepEqual(probes(docs.id), [["https://docs.example/", "owner"]]);
  const placed = Object.fromEntries(
    listed.resources.map((r: any) => [r.name, r]),
  );
  assert.match(placed.shared.reason, /More than one project uses acme\/shared/);
  assert.match(placed.loose.reason, /names no repository/);
  assert.equal(placed.site.reason, undefined);
  assert.equal(placed.site.projects[0].name, "Site");
  // Activity says what was found.
  const activity = (await w.owned(`/api/projects/${site.id}/operations`)).body
    .activity;
  assert.ok(
    activity.some((a: any) =>
      /Found site \(Pages project\) · Acme \(acc1\) on Cloudflare/.test(
        a.title,
      ),
    ),
    JSON.stringify(activity),
  );
  // The token is nowhere in the application: not records, events or answers.
  const everywhere = JSON.stringify({
    records: w.store.db.prepare("SELECT data FROM records").all(),
    events: w.store.db.prepare("SELECT data FROM events").all(),
    deployments: w.data.db.prepare("SELECT * FROM deployments").all(),
    logs: w.data.db.prepare("SELECT * FROM build_logs").all(),
    listed,
    state: (await w.owned("/api/state")).body,
    site: (await w.owned(`/api/projects/${site.id}/operations`)).body,
    deploys: (await w.owned(`/api/projects/${site.id}/operations/deployments`))
      .body,
  });
  for (const secret of [cfToken, ...neverCollected])
    assert.ok(
      !everywhere.includes(secret),
      `${secret} reached the application`,
    );
});

test("a run of newer previews can't hide a failed production build or what's live", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const minutes = (n: number) =>
    new Date(Date.now() - n * 60_000).toISOString();
  const [failed, live, , preview] = w.cf.pagesDeployments.site;
  // Thirty previews newer than both, and the live one older still.
  w.cf.pagesDeployments.site = [
    ...Array.from({ length: 30 }, (_, n) => ({
      ...preview,
      id: `dep-preview-${n}`,
      created_on: minutes(n),
    })),
    { ...failed, created_on: minutes(40) },
    ...Array.from({ length: 30 }, (_, n) => ({
      ...live,
      id: `dep-superseded-${n}`,
      created_on: minutes(50 + n),
    })),
    { ...live, created_on: minutes(200) },
  ];
  const { site } = await connectAll(w);
  const overview = (await w.owned(`/api/projects/${site.id}/operations`)).body;
  const production = overview.signals.find(
    (s: any) => s.checkId === "production",
  );
  assert.equal(production?.state, "degraded", JSON.stringify(production));
  assert.ok(
    w.store.all("pushes").some((p) => /production build failed/.test(p.body)),
  );
  const listed = (
    await w.owned(`/api/projects/${site.id}/operations/deployments`)
  ).body.deployments as DeploymentView[];
  const status = (id: string) => listed.find((d) => d.id === id)?.status;
  assert.equal(status("dep-new"), "failed");
  assert.equal(status("dep-live"), "live", "The canonical one, though older");
  assert.equal(status("dep-preview-0"), "live");
  assert.ok(w.cf.requests.some((p) => /deployments\?.*env=production/.test(p)));
});

test("a run of newer preview builds can't hide a Worker's failed production build", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const builds = w.cf.workerBuilds["tag-api"];
  const preview = builds.find((b) => b.build_uuid === "b4");
  // Sixty previews after the failed main build: it's on the second page.
  w.cf.workerBuilds["tag-api"] = [
    ...Array.from({ length: 60 }, (_, n) => ({
      ...preview,
      build_uuid: `preview-${n}`,
      created_on: new Date(Date.now() - n * 1_000).toISOString(),
    })),
    ...builds.filter((b) => b.build_uuid !== "b4"),
  ];
  const { api } = await connectAll(w);
  const overview = (await w.owned(`/api/projects/${api.id}/operations`)).body;
  const production = overview.signals.find(
    (s: any) => s.checkId === "production",
  );
  assert.equal(production?.state, "degraded", JSON.stringify(production));
  const listed = (
    await w.owned(`/api/projects/${api.id}/operations/deployments`)
  ).body.deployments as DeploymentView[];
  assert.equal(listed.find((d) => d.build === "b3")?.status, "failed");
  assert.equal(listed.find((d) => d.id === "wd-2")?.status, "live");
  assert.ok(
    w.cf.requests.some((p) => /tag-api\/builds\?.*page=2/.test(p)),
    "The list is paged",
  );
  assert.ok(
    !w.cf.requests.some((p) => /tag-api\/builds\?.*page=3/.test(p)),
    "and stops at the production outcome",
  );
});

/** The api Worker's production check, and pushes since a point. */
const apiProduction = async (w: Workbench, projectId: string) =>
  (await w.owned(`/api/projects/${projectId}/operations`)).body.signals.find(
    (s: any) => s.checkId === "production",
  );
const recoveries = (w: Workbench, from: number) =>
  w.store
    .all("pushes")
    .slice(from)
    .filter((p) => !/failed/.test(p.body));

test("a failure older than the build list is read stays until something newer deploys", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const { api } = await connectAll(w);
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  const before = w.store.all("pushes").length;
  // More newer previews than the runner reads: the failure is out of reach.
  const preview = w.cf.workerBuilds["tag-api"].find(
    (b) => b.build_uuid === "b4",
  );
  w.cf.workerBuilds["tag-api"] = [
    ...Array.from({ length: 260 }, (_, n) => ({
      ...preview,
      build_uuid: `preview-${n}`,
      created_on: new Date(Date.now() - n * 1_000).toISOString(),
    })),
    ...w.cf.workerBuilds["tag-api"],
  ];
  w.due();
  await w.pump();
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  assert.deepEqual(recoveries(w, before), [], "No false recovery");
  // A newer production deployment is what recovers it.
  w.cf.workerDeployments.api.unshift({
    id: "wd-3",
    created_on: new Date().toISOString(),
    source: "wrangler",
    versions: [{ version_id: "v3", percentage: 100 }],
  });
  w.due();
  await w.pump();
  assert.equal((await apiProduction(w, api.id))?.state, "ok");
  assert.equal(recoveries(w, before).length, 1);
});

test("losing builds access keeps a failed production build failed", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const { api } = await connectAll(w);
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  const before = w.store.all("pushes").length;
  w.cf.refuse.add("builds");
  w.due();
  await w.pump();
  const [worker] = platformOf(w, api.id);
  assert.deepEqual(worker.platform?.missing, ["builds"]);
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  assert.deepEqual(recoveries(w, before), [], "No false recovery");
});

test("a backlog of queued production builds still fits one report", async (t) => {
  const w = await workbench(t);
  const builds = w.cf.workerBuilds["tag-api"];
  const failed = builds.find((b) => b.build_uuid === "b3");
  w.cf.workerBuilds["tag-api"] = [
    ...Array.from({ length: 60 }, (_, n) => ({
      ...failed,
      build_uuid: `queued-${n}`,
      status: "queued",
      build_outcome: null,
      created_on: new Date(Date.now() - n * 1_000).toISOString(),
    })),
    ...builds,
  ];
  // Every report is accepted (pump checks each answer).
  const { api } = await connectAll(w);
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  const listed = (
    await w.owned(`/api/projects/${api.id}/operations/deployments?limit=200`)
  ).body.deployments as DeploymentView[];
  assert.ok(listed.length <= 50, String(listed.length));
  assert.equal(listed.find((d) => d.build === "b3")?.status, "failed");
  assert.equal(listed.find((d) => d.id === "wd-2")?.status, "live");
  assert.ok(listed.some((d) => d.status === "queued"));
});

for (const percentage of [100, 10])
  test(`a Worker build deployed at ${percentage}% leaves no stale active entry`, async (t) => {
    const w = await workbench(t);
    const build = w.cf.workerBuilds["tag-api"][0];
    const failed = { ...build, build_uuid: "older-failure" };
    build.status = "queued";
    build.build_outcome = null;
    w.cf.workerBuilds["tag-api"].splice(1, 0, failed);
    const { api } = await connectAll(w);
    const [worker] = platformOf(w, api.id);
    const list = async () =>
      (await w.owned(`/api/projects/${api.id}/operations/deployments`)).body
        .deployments as DeploymentView[];
    const queued = (await list()).find((d) => d.id === "build-b3")!;
    assert.equal(queued.status, "queued");
    // Matching ids on another connection never take part in reconciliation.
    w.data.deployments.record("other-connection", [queued]);
    build.status = "running";
    w.due();
    await w.pump();
    assert.equal(
      (await list()).find((d) => d.id === "build-b3")?.status,
      "building",
    );
    build.status = "stopped";
    build.build_outcome = "success";
    w.cf.buildsByVersion.v3 = build;
    w.cf.workerDeployments.api.unshift({
      id: "wd-3",
      created_on: new Date().toISOString(),
      source: "workersci",
      versions: [
        { version_id: "v3", percentage },
        ...(percentage < 100
          ? [{ version_id: "v2", percentage: 100 - percentage }]
          : []),
      ],
    });
    w.due();
    await w.pump();
    const deployed = await list();
    assert.deepEqual(
      deployed
        .filter(
          (d) => d.build === "b3" || d.versions?.some((v) => v.build === "b3"),
        )
        .map((d) => [d.id, d.status]),
      [["wd-3", "live"]],
    );
    assert.equal(w.data.deployments.get(worker.id, "build-b3"), undefined);
    assert.equal(
      w.data.deployments.get("other-connection", "build-b3")?.status,
      "queued",
    );
    assert.equal(
      deployed.find((d) => d.id === "build-older-failure")?.status,
      "failed",
      "An unrelated failure remains in history",
    );
  });

test("a failed build log is retried by the next deployment collection", async (t) => {
  const w = await workbench(t);
  const { site } = await connectAll(w);
  const [pages] = platformOf(w, site.id);
  const path = `/api/projects/${site.id}/operations/deployments/${pages.id}/dep-new/log`;
  assert.equal((await w.owned(path, "POST")).status, 202);
  const claimed = await w.runner("/claim", {
    protocol: runnerProtocol,
    capacity: 8,
  });
  const log = (claimed.body.jobs as Job[]).find(
    (x) => x.operation === "build-log",
  )!;
  assert.ok(log);
  assert.equal(
    (
      await w.runner(`/jobs/${log.id}/report`, {
        leaseToken: log.leaseToken,
        operation: "build-log",
        output: {
          deploymentId: "dep-new",
          outcome: "unreachable",
          message: "Temporary upstream timeout",
        },
      })
    ).status,
    200,
  );
  const failed = (await w.owned(path)).body;
  assert.equal(failed.requested, false);
  assert.equal(failed.log.error, "Temporary upstream timeout");
  w.due();
  const work = await w.pump();
  assert.equal(work.filter((kind) => kind === "build-log").length, 1);
  const retried = (await w.owned(path)).body;
  assert.equal(retried.log.error, undefined);
  assert.equal(retried.log.lines.length, 2);
  assert.equal(retried.requested, false);
  w.due();
  assert.ok(!(await w.pump()).includes("build-log"), "A good log stays cached");
});

test("what's live stays known however much history comes after it", async (t) => {
  const w = await workbench(t);
  const { site } = await connectAll(w);
  const [pages] = platformOf(w, site.id);
  const live = w.data.deployments.get(pages.id, "dep-live")!;
  assert.equal(live.status, "live");
  // A second connection in the project, with more history than is listed.
  const resource = w.store
    .all("resources")
    .find((r) => r.platform && r.name === "api")!;
  const linked = await w.owned(`/api/resources/${resource.id}/link`, "POST", {
    projectId: site.id,
  });
  assert.equal(linked.status, 201, JSON.stringify(linked.body));
  w.due();
  await w.pump();
  const worker = platformOf(w, site.id).find((c) => c.id !== pages.id)!;
  assert.equal(w.data.deployments.live(worker.id)?.id, "wd-2");
  // Every collection lists the live one, among more newer previews than are kept.
  const newer = (n: number) => ({
    ...live,
    id: `preview-${n}`,
    environment: "preview" as const,
    createdOn: new Date(Date.now() - n * 1_000).toISOString(),
  });
  for (let round = 0; round < 3; round++)
    w.data.deployments.record(pages.id, [
      ...Array.from({ length: 50 }, (_, n) => newer(round * 50 + n)),
      live,
    ]);
  assert.equal(
    w.data.deployments.get(pages.id, "dep-live")?.status,
    "live",
    "Not pruned",
  );
  // The newest 100, what's live, and the latest production outcome.
  assert.ok(w.data.deployments.list([pages.id], 200).length <= 102);
  assert.equal(w.data.deployments.get(pages.id, "dep-new")?.status, "failed");
  const summary: ProductionSummary = (
    await w.owned(`/api/projects/${site.id}/operations`)
  ).body.production;
  const hosting = new Map(summary.hosting.map((h) => [h.resourceId, h]));
  assert.equal(hosting.get(pages.id)?.live?.id, "dep-live");
  assert.equal(hosting.get(pages.id)?.live?.commit, commits.live);
  assert.equal(
    hosting.get(worker.id)?.live?.id,
    "wd-2",
    "Another connection's history doesn't hide it",
  );
});

test("deployments and domains show per project, with failures pushed once", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const { site, api } = await connectAll(w);
  const pushes = () => w.store.all("pushes").map((p) => p.body);
  // The newest production build failed while the previous one is still live.
  const overview = (await w.owned(`/api/projects/${site.id}/operations`)).body;
  const production = overview.signals.find(
    (s: any) => s.checkId === "production",
  );
  assert.equal(production.state, "degraded");
  assert.match(
    production.output,
    /Latest production build failed.*previous still live/,
  );
  assert.equal(
    (await w.owned("/api/state")).body.operationsHealth[site.id],
    "attention",
  );
  assert.ok(
    pushes().some((p) =>
      /^site: Latest production build failed \(build · failure\) at bbbbbbb · previous still live\.$/.test(
        p,
      ),
    ),
    JSON.stringify(pushes()),
  );
  assert.ok(overview.activity.some((a: any) => a.kind === "deployment.failed"));
  // Its build log was fetched without being asked for.
  const site1 = platformOf(w, site.id)[0];
  const log = await w.owned(
    `/api/projects/${site.id}/operations/deployments/${site1.id}/dep-new/log`,
  );
  assert.equal(log.status, 200);
  assert.equal(log.body.untrusted, true);
  assert.equal(log.body.log.lines.length, 2);
  assert.ok(!JSON.stringify(log.body).includes(cfToken));
  // Each project sees only its own deployments.
  const siteDeploys = (
    await w.owned(`/api/projects/${site.id}/operations/deployments`)
  ).body;
  assert.deepEqual(
    [
      ...new Set(
        siteDeploys.deployments.map((d: DeploymentView) => d.resourceName),
      ),
    ],
    ["site"],
  );
  const apiDeploys = (
    await w.owned(`/api/projects/${api.id}/operations/deployments`)
  ).body;
  assert.ok(
    apiDeploys.deployments.every(
      (d: DeploymentView) => d.resourceName === "api",
    ),
  );
  const split = apiDeploys.deployments.find(
    (d: DeploymentView) => d.id === "wd-2",
  );
  assert.equal(split.versions.length, 2);
  // Another project's log isn't reachable through this one.
  assert.equal(
    (
      await w.owned(
        `/api/projects/${api.id}/operations/deployments/${site1.id}/dep-new/log`,
      )
    ).status,
    404,
  );
  // The runner only ever named the resources it was given.
  assert.ok(
    w.cf.requests
      .filter((p) => p.includes("/pages/projects/") || p.includes("/scripts/"))
      .every((p) => /\/(site|shared|loose|api|docs)(\/|\?|$)/.test(p)),
  );
  // A merge from the workbench links to its delivery.
  const session = w.domain.createSession(owner, {
    projectId: site.id,
    prompt: "Ship it",
    mode: "build",
    requestId: "ship",
  });
  w.store.put("deliveries", {
    ...entity(),
    projectId: site.id,
    sessionId: session.id,
    requestedBy: owner,
    mode: "merge_main",
    status: "merged",
    findings: [],
    repairs: 0,
    maxRepairs: 2,
    squash: {
      revision: commits.live,
      mainRevision: commits.old,
      reviewedRevision: commits.live,
      date: new Date().toISOString(),
      message: "Ship it",
    },
  } as any);
  const linked = (
    await w.owned(`/api/projects/${site.id}/operations/deployments`)
  ).body;
  assert.equal(
    linked.deployments.find((d: DeploymentView) => d.id === "dep-live").delivery
      .sessionId,
    session.id,
  );
  // A later build that goes live recovers it, with one push.
  w.cf.pagesDeployments.site.unshift({
    ...w.cf.pagesDeployments.site[1],
    id: "dep-fixed",
    created_on: new Date().toISOString(),
  });
  w.cf.pages[0].canonical_deployment = { id: "dep-fixed" };
  w.due();
  await w.pump();
  const after = (await w.owned(`/api/projects/${site.id}/operations`)).body;
  assert.equal(
    after.signals.find((s: any) => s.checkId === "production").state,
    "ok",
  );
  assert.ok(
    pushes().some((p) => /production deployment is live again on site/.test(p)),
  );
  assert.equal(
    pushes().filter((p) => p.startsWith("site: Latest production build failed"))
      .length,
    1,
  );
  // A preview failure never pushes.
  const before = pushes().length;
  w.cf.pagesDeployments.site.unshift({
    ...w.cf.pagesDeployments.site[0],
    id: "dep-preview-bad",
    environment: "preview",
    latest_stage: { name: "build", status: "failure" },
    created_on: new Date().toISOString(),
  });
  w.due();
  await w.pump();
  assert.equal(pushes().length, before);
});

test("a domain in error alerts once; pending is shown without one", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const { site } = await connectAll(w);
  const pushes = () => w.store.all("pushes").map((p) => p.body);
  w.cf.pagesDomains.site[0] = {
    ...w.cf.pagesDomains.site[0],
    status: "error",
    validation_data: {
      status: "error",
      error_message: "CNAME record not found",
    },
  };
  w.due();
  await w.pump();
  const summary: ProductionSummary = (
    await w.owned(`/api/projects/${site.id}/operations`)
  ).body.production;
  const row = summary.domains.find((d) => d.host === "site.example")!;
  assert.equal(row.status, "error");
  assert.equal(row.problem, "CNAME record not found");
  assert.ok(
    pushes().some((p) =>
      /site\.example has a problem on site: error: CNAME record not found/.test(
        p,
      ),
    ),
  );
  // Pending: shown, no alert, no check.
  const count = pushes().length;
  w.cf.pagesDomains.site[0] = { name: "site.example", status: "pending" };
  w.due();
  await w.pump();
  const site1 = platformOf(w, site.id)[0];
  assert.equal(site1.checks["domain:site.example"], undefined);
  assert.equal(pushes().length, count);
  const pending = (await w.owned(`/api/projects/${site.id}/operations`)).body
    .production;
  assert.equal(
    pending.domains.find((d: any) => d.host === "site.example").status,
    "pending",
  );
});

test("the Production card lists domains, hosting and what's live, and the main domain can change", async (t) => {
  const w = await workbench(t);
  const { site, docs } = await connectAll(w);
  // A contract app's address shows as a domain too.
  putResource(w.store, {
    ownerId: owner,
    projectId: site.id,
    name: "App",
    adapter: "ops-app",
    baseUrl: "https://app.site.example/ops",
    origin: "owner",
    capabilities: ["health"],
    status: "connected",
    checks: {},
    // Not checked during this test: only its address matters here.
    nextDueAt: new Date(Date.now() + 3600_000).toISOString(),
    nextConformanceAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  await w.pump();
  const summary: ProductionSummary = (
    await w.owned(`/api/projects/${site.id}/operations`)
  ).body.production;
  assert.equal(summary.primaryHost, "site.example");
  assert.deepEqual(
    summary.domains.map((d: any) => [
      d.host,
      d.servedBy.map((s: any) => s.kind).join(","),
    ]),
    [
      ["site.example", "pages-project"],
      ["app.site.example", "app"],
      ["site.pages.dev", "pages-project"],
    ],
  );
  const main = summary.domains[0];
  assert.equal(main.reachable, "ok");
  assert.match(main.tls!.output!, /Expires in/);
  assert.equal(main.zone, "Cloudflare");
  const hosting = summary.hosting[0];
  assert.equal(hosting.repository, "acme/site");
  assert.equal(hosting.productionBranch, "main");
  assert.equal(hosting.details.framework, "astro");
  assert.equal(hosting.live?.id, "dep-live");
  assert.match(
    hosting.dashboardUrl!,
    /dash\.cloudflare\.com\/acc1\/pages\/view\/site/,
  );
  // A host that isn't the project's can't be chosen.
  assert.equal(
    (
      await w.owned(`/api/projects/${site.id}/operations/primary-host`, "PUT", {
        host: "evil.example",
      })
    ).status,
    400,
  );
  const chosen = await w.owned(
    `/api/projects/${site.id}/operations/primary-host`,
    "PUT",
    {
      host: "app.site.example",
    },
  );
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.equal(chosen.body.primaryHost, "app.site.example");
  assert.equal(chosen.body.domains[0].host, "app.site.example");
  // A Worker's domains and its traffic split.
  const docsSummary = (await w.owned(`/api/projects/${docs.id}/operations`))
    .body.production;
  assert.equal(docsSummary.primaryHost, "docs.example");
  assert.equal(docsSummary.hosting[0].details.deployedFrom, "wrangler");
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

test("a removed discovered site stays removed until linked, and suggestions can be linked", async (t) => {
  const w = await workbench(t);
  const { site, sharedA } = await connectAll(w);
  const [c] = platformOf(w, site.id);
  assert.equal(
    (
      await w.owned(
        `/api/projects/${site.id}/operations/resources/${c.id}`,
        "DELETE",
      )
    ).status,
    200,
  );
  const [account] = cloudflareOf(w);
  await w.owned(`/api/connections/${account.id}/refresh`, "POST");
  await w.pump();
  assert.deepEqual(platformOf(w, site.id), [], "Discovery doesn't add it back");
  const resources = (await w.owned("/api/connections")).body.resources;
  const siteResource = resources.find((r: any) => r.name === "site");
  assert.match(siteResource.reason, /Removed from Site/);
  // The owner links it again, and a suggestion too.
  const relinked = await w.owned(
    `/api/resources/${siteResource.resourceId}/link`,
    "POST",
    {
      projectId: site.id,
    },
  );
  assert.equal(relinked.status, 201, JSON.stringify(relinked.body));
  assert.equal(platformOf(w, site.id)[0].origin, "owner");
  const shared = resources.find((r: any) => r.name === "shared");
  assert.equal(
    (
      await w.owned(`/api/resources/${shared.resourceId}/link`, "POST", {
        projectId: sharedA.id,
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await w.owned(`/api/resources/${shared.resourceId}/link`, "POST", {
        projectId: sharedA.id,
      })
    ).status,
    409,
    "Not twice",
  );
  // A resource gone from Cloudflare leaves its connection failing, not "ok".
  w.cf.pages = w.cf.pages.filter((p) => p.name !== "shared");
  w.due();
  await w.pump();
  const gone = platformOf(w, sharedA.id)[0];
  assert.equal(gone.status, "failing");
  assert.match(gone.lastError!, /Not found/);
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

test("GitHub remotes name their repository however they're written", () => {
  for (const remote of [
    "https://github.com/Acme/Site",
    "https://github.com/acme/site.git",
    "git@github.com:acme/site.git",
    "ssh://git@github.com/acme/site",
    "https://x-access-token@github.com/acme/site/",
  ])
    assert.equal(githubRepository(remote), "acme/site", remote);
  assert.equal(githubRepository("https://gitlab.com/acme/site"), undefined);
  assert.equal(githubRepository("acme/site"), undefined);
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

test("a resource two projects use is collected once and shown in both, until the last one removes it", async (t) => {
  const w = await workbench(t);
  const { sharedA, sharedB } = await connectAll(w);
  const shared = w.store
    .all("resources")
    .find((r) => r.platform && r.name === "shared")!;
  assert.deepEqual(platformOf(w, sharedA.id), [], "Ambiguous: not linked");
  for (const p of [sharedA, sharedB])
    assert.equal(
      (
        await w.owned(`/api/resources/${shared.id}/link`, "POST", {
          projectId: p.id,
        })
      ).status,
      201,
    );
  assert.equal(
    (
      await w.owned(`/api/resources/${shared.id}/link`, "POST", {
        projectId: sharedA.id,
      })
    ).status,
    409,
    "Linked once per project",
  );
  // Its site check is one resource as well, whichever project asked first.
  const sites = (id: string) =>
    connected(w, id)
      .filter((c) => c.adapter === "site")
      .map((c) => c.id);
  assert.deepEqual(sites(sharedA.id), sites(sharedB.id));
  assert.equal(sites(sharedA.id).length, 1);
  const used = w.store
    .all("resources")
    .filter((r) => r.platform && linkedProjects(w.store, r.id).length);
  const links = w.store
    .all("projectLinks")
    .filter((l) => used.some((r) => r.id === l.resourceId));
  assert.ok(links.length > used.length, "One resource has two projects");
  w.due();
  const kinds = await w.pump();
  assert.equal(
    kinds.filter((k) => k === "deployments").length,
    used.length,
    "Collected once per resource, not once per project",
  );
  for (const p of [sharedA, sharedB]) {
    const view = (await w.owned(`/api/projects/${p.id}/operations`)).body;
    assert.deepEqual(
      view.resources.filter((r: any) => r.platform).map((r: any) => r.id),
      [shared.id],
    );
  }
  const placed = (await w.owned("/api/connections")).body.resources.find(
    (r: any) => r.resourceId === shared.id,
  );
  assert.deepEqual(placed.projects.map((p: any) => p.name).sort(), [
    "Shared A",
    "Shared B",
  ]);
  // Removing it from one project leaves the other's untouched.
  assert.equal(
    (
      await w.owned(
        `/api/projects/${sharedA.id}/operations/resources/${shared.id}`,
        "DELETE",
      )
    ).status,
    200,
  );
  assert.deepEqual(platformOf(w, sharedA.id), []);
  assert.deepEqual(
    platformOf(w, sharedB.id).map((c) => c.id),
    [shared.id],
  );
  const site = sites(sharedB.id)[0];
  await w.owned(
    `/api/projects/${sharedA.id}/operations/resources/${site}`,
    "DELETE",
  );
  assert.ok(w.store.get("resources", site), "Still checked for Shared B");
  await w.owned(
    `/api/projects/${sharedB.id}/operations/resources/${site}`,
    "DELETE",
  );
  assert.equal(
    w.store.get("resources", site),
    undefined,
    "A site check no project uses is gone",
  );
});
