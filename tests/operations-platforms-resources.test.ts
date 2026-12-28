// Discovery that connects each project's Pages projects and Workers by itself,
// linking and removing them, and their domains and hosting on the Overview.
import { putResource } from "./resource-fixture.ts";
import { linkedProjects } from "../server/connections/links.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  githubRepository,
  type ProductionSummary,
} from "../contract/platforms.ts";
import { cfToken, neverCollected } from "./cloudflare-fixture.ts";
import {
  owner,
  workbench,
  cloudflareOf,
  connected,
  platformOf,
  connectAll,
} from "./operations-platforms-fixture.ts";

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
