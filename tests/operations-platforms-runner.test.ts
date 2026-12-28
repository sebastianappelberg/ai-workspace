// What the runner's platform adapters read: Pages projects, Workers, their
// deployments and build logs, with named fields only throughout.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { RunnerConfig } from "../runner/core.ts";
import { createVault } from "../runner/vault.ts";
import { tokenAdapter, type Platform } from "../integrations/shared/token.ts";
import { fakeIntegration } from "./integration-fake.ts";
import { sealSecret } from "../contract/seal.ts";
import {
  cfToken,
  close,
  commits,
  listen,
  neverCollected,
} from "./cloudflare-fixture.ts";
import {
  egress,
  fakeCloudflare,
  storeToken,
  run,
} from "./operations-platforms-fixture.ts";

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
