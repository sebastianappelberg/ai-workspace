// Platform deployments as each project's Overview shows them: what's live, what
// failed, their build logs, and failures pushed once.
import test from "node:test";
import assert from "node:assert/strict";
import { runnerProtocol, type Job } from "../contract/runner-protocol.ts";
import type {
  DeploymentView,
  ProductionSummary,
} from "../contract/platforms.ts";
import { entity } from "../server/store.ts";
import { cfToken, commits } from "./cloudflare-fixture.ts";
import {
  owner,
  workbench,
  type Workbench,
  platformOf,
  connectAll,
} from "./operations-platforms-fixture.ts";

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

/** The api Worker's production check, and its recoveries in the activity feed. */
const apiProduction = async (w: Workbench, projectId: string) =>
  (await w.owned(`/api/projects/${projectId}/operations`)).body.signals.find(
    (s: any) => s.checkId === "production",
  );

const recoveries = (w: Workbench) =>
  w.store.all("opsActivity").filter((a) => a.kind === "deployment.recovered")
    .length;

test("a failure older than the build list is read stays until something newer deploys", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const { api } = await connectAll(w);
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  const before = recoveries(w);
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
  assert.equal(recoveries(w), before, "No false recovery");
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
  assert.equal(recoveries(w), before + 1);
});

test("losing builds access keeps a failed production build failed", async (t) => {
  const w = await workbench(t);
  w.subscribe();
  const { api } = await connectAll(w);
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  const before = recoveries(w);
  w.cf.refuse.add("builds");
  w.due();
  await w.pump();
  const [worker] = platformOf(w, api.id);
  assert.deepEqual(worker.platform?.missing, ["builds"]);
  assert.equal((await apiProduction(w, api.id))?.state, "degraded");
  assert.equal(recoveries(w), before, "No false recovery");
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
  // A later build that goes live recovers it, which alerts nobody.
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
    after.activity.some((a: any) =>
      /production deployment is live again on site/.test(a.title),
    ),
  );
  assert.ok(!pushes().some((p) => /live again/.test(p)));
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
