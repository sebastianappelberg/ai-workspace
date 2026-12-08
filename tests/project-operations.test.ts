import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Config } from "../server/auth.ts";
import { runnerProtocol, type Job } from "../contract/runner-protocol.ts";
import {
  observeCheck,
  operationsHealth,
  operationsNotification,
  signalState,
  type Resource,
  type OperationsCheck,
} from "../contract/operations.ts";

/** The resource a job is about. */
const resourceOf = (job: Job) => job.id.replace(/^resource:/, "");
const config: Config = {
  origin: "http://localhost:3080",
  previewOrigin: "http://preview.localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  runnerToken: "runner-test-secret",
  dataDir: "/tmp/test",
};
const owner = "local-owner";
const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
const model = {
  harness: "claude" as const,
  model: "test-model",
  effort: "high" as const,
};
const publicKey = "A".repeat(43);

function setup() {
  const domain = new Domain(new Store()),
    store = domain.store;
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      codex: { ...model, harness: "codex" },
      claude: model,
      antigravity: { ...model, harness: "antigravity" },
    },
    review: model,
    capacity: 16,
  });
  const app = createApp(store, config, { call: async () => ({}) });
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
      {
        authorization: `Bearer ${config.runnerToken}`,
      },
      body,
    );
  const claim = async (capacity = 4): Promise<Job[]> => {
    const r = await runner("/claim", { protocol: runnerProtocol, capacity });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.jobs;
  };
  const report = (job: Job, output: object) =>
    runner(`/jobs/${job.id}/report`, {
      leaseToken: job.leaseToken,
      operation: job.operation,
      output,
    });
  const project = domain.createProject(owner, "Garden");
  store.put("projects", {
    ...store.require("projects", project.id),
    sources: [
      {
        id: crypto.randomUUID(),
        profile: "git_source",
        remote: "acme/garden",
        name: "acme/garden",
      },
    ],
  });
  /** Makes everything due now, in place of waiting out its interval. */
  const due = () => {
    for (const c of store.all("resources"))
      store.put("resources", {
        ...c,
        nextDueAt: new Date(0).toISOString(),
      });
  };
  return {
    domain,
    store,
    owned,
    send,
    runner,
    claim,
    report,
    due,
    project,
    app,
  };
}
const addProbe = async (
  t: ReturnType<typeof setup>,
  url = "https://example.com/healthz",
) => {
  const r = await t.owned(
    `/api/projects/${t.project.id}/operations/probes`,
    "POST",
    { url },
  );
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
};
const reportProbe = async (t: ReturnType<typeof setup>, ok: boolean) => {
  t.due();
  const [work] = await t.claim();
  assert.equal(work.operation, "probe");
  const r = await t.report(work, {
    ok,
    ...(ok ? { status: 200, latencyMs: 12 } : { message: "refused" }),
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
/** A contract app through its key and deploy, ready to answer health. */
async function connected(t: ReturnType<typeof setup>) {
  const made = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { baseUrl: "https://example.com/ops/", requestId: "operable-1" },
  );
  assert.equal(made.status, 202, JSON.stringify(made.body));
  const [key] = await t.claim();
  await t.report(key, { publicKey, keyId: "kid-1" });
  const [check] = await t.claim();
  assert.equal(check.operation, "conformance");
  await t.report(check, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { format: "workbench-ops/1", app: "garden", build: "b1" },
  });
  return made.body.id as string;
}
const healthy = {
  outcome: "ok",
  status: "pass",
  version: "b1",
  latencyMs: 9,
  checks: [{ id: "database", status: "pass", value: 3, unit: "ms" }],
};

test("each process's token reaches only its own routes", async () => {
  const t = setup();
  const claim = { protocol: runnerProtocol, capacity: 1 };
  const asWorker = await t.send(
    "/api/runner/claim",
    "POST",
    {
      authorization: `Bearer ${config.workerToken}`,
    },
    claim,
  );
  assert.equal(asWorker.status, 401);
  const asRunner = await t.send(
    "/api/worker/claim",
    "POST",
    {
      authorization: `Bearer ${config.runnerToken}`,
    },
    {},
  );
  assert.equal(asRunner.status, 401);
  const anonymous = await t.send("/api/runner/claim", "POST", {}, claim);
  assert.equal(anonymous.status, 401);
  const asOwner = await t.send("/api/runner/claim", "POST", { cookie }, claim);
  assert.equal(asOwner.status, 401);
  // Nor does it reach owner routes.
  const owned = await t.send("/api/state", "GET", {
    authorization: `Bearer ${config.runnerToken}`,
  });
  assert.equal(owned.status, 401);
});

test("a site goes down after two failures, recovers after one success from down twice, and alerts once each way", async () => {
  const t = setup();
  t.store.put("pushSubscriptions", {
    id: "device",
    createdAt: "",
    updatedAt: "",
    ownerId: owner,
    endpoint: "https://push.example/x",
    p256dh: "k",
    auth: "a",
    label: "Phone",
  });
  const c = await addProbe(t);
  const state = () => t.store.require("resources", c.id).checks.reachable.state;
  const pushes = () => t.store.all("pushes").map((p) => p.body);
  await reportProbe(t, true);
  assert.equal(state(), "ok");
  await reportProbe(t, false);
  assert.equal(state(), "ok", "One failure is a blip");
  assert.deepEqual(pushes(), []);
  await reportProbe(t, false);
  assert.equal(state(), "down");
  assert.deepEqual(pushes(), ["Reachable is down on example.com."]);
  await reportProbe(t, false);
  assert.equal(pushes().length, 1, "Staying down doesn't alert again");
  await reportProbe(t, true);
  assert.equal(state(), "down", "One success isn't recovery");
  await reportProbe(t, true);
  assert.equal(state(), "ok");
  assert.equal(pushes().at(-1), "Reachable recovered on example.com.");
  const notice = t.store.all("pushes").at(-1)!;
  assert.equal(notice.sessionId, undefined);
  assert.equal(notice.url, `/?project=${t.project.id}&panel=operations`);
});

test("checks go stale, and the owner is told when the runner stops reporting", async () => {
  const t = setup();
  const c = await addProbe(t);
  await reportProbe(t, true);
  const overview = async () =>
    (await t.owned(`/api/projects/${t.project.id}/operations`)).body;
  assert.equal((await overview()).runner.status, "online");
  assert.equal((await overview()).signals[0].state, "ok");
  assert.equal(
    (await overview()).signals[0].uptime24h,
    1,
    "The sample reaches the rollup",
  );
  // Silence: nothing has reported for ten minutes.
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  const stored = t.store.require("resources", c.id);
  t.store.put("resources", {
    ...stored,
    checks: {
      ...stored.checks,
      reachable: { ...stored.checks.reachable, observedAt: stale },
    },
  });
  t.store.put("meta", {
    ...t.store.require("meta", "runner:status"),
    value: JSON.stringify({ seenAt: stale, protocol: runnerProtocol }),
  });
  const after = await overview();
  assert.equal(after.runner.status, "offline");
  assert.equal(after.runner.seenAt, stale);
  assert.equal(after.signals[0].state, "stale");
  assert.equal(
    t.store.require("resources", c.id).checks.reachable.state,
    "ok",
    "Staleness says nothing about the site",
  );
  // And it comes back by itself.
  await t.claim();
  assert.equal((await overview()).runner.status, "online");
});

test("a runner of another protocol gets no work and the owner is told", async () => {
  const t = setup();
  await addProbe(t);
  const r = await t.runner("/claim", { protocol: 999, capacity: 4 });
  assert.equal(r.status, 409);
  const { runner } = (await t.owned(`/api/projects/${t.project.id}/operations`))
    .body;
  assert.equal(runner.status, "outdated");
});

test("a lease fences reports, and claiming respects capacity and expiry", async () => {
  const t = setup();
  await addProbe(t, "https://a.example/");
  await addProbe(t, "https://b.example/");
  const first = await t.claim(1);
  assert.equal(first.length, 1);
  const second = await t.claim(4);
  assert.equal(second.length, 1, "The leased one isn't handed out twice");
  const stale = await t.report(
    { ...first[0], leaseToken: "not-the-lease" },
    { ok: true },
  );
  assert.equal(stale.status, 409);
  // An expired lease frees the connection for the next claim.
  const c = t.store.require("resources", resourceOf(first[0]));
  t.store.put("resources", {
    ...c,
    leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const again = await t.claim(4);
  assert.deepEqual(
    again.map((w) => resourceOf(w)),
    [resourceOf(first[0])],
  );
  const late = await t.report(first[0], { ok: true });
  assert.equal(late.status, 409, "The first runner lost it");
});

test("the owner's view never shows leases or schedules, and a removed connection forgets its history", async () => {
  const t = setup();
  const c = await addProbe(t);
  await t.claim();
  const view = (await t.owned(`/api/projects/${t.project.id}/operations`)).body;
  const text = JSON.stringify(view);
  assert.ok(!text.includes("leaseToken") && !text.includes("nextDueAt"));
  assert.equal(
    (
      await t.owned(
        `/api/projects/${t.project.id}/operations/resources/${c.id}`,
        "DELETE",
      )
    ).status,
    200,
  );
  const gone = (await t.owned(`/api/projects/${t.project.id}/operations`)).body;
  assert.deepEqual(gone.resources, []);
  assert.deepEqual(await t.claim(), []);
});

test("connections belong to their owner's project and refuse unusable addresses", async () => {
  const t = setup();
  const bad = await t.owned(
    `/api/projects/${t.project.id}/operations/probes`,
    "POST",
    { url: "https://user:pass@example.com/" },
  );
  assert.equal(bad.status, 400);
  const workspace = t.domain.workspace(owner);
  const refused = await t.owned(
    `/api/projects/${workspace.id}/operations/probes`,
    "POST",
    { url: "https://example.com/" },
  );
  assert.equal(refused.status, 409);
});

test("make operable waits for the key, then starts a Build session holding the kit", async () => {
  const t = setup();
  const made = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "operable-1" },
  );
  assert.equal(made.status, 202, JSON.stringify(made.body));
  assert.equal(made.body.status, "awaiting_key");
  const before = t.store.all("sessions", { ownerId: owner }).length;
  assert.equal(before, 0, "No session before the key exists");
  // A retried request changes nothing.
  const retried = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "operable-1" },
  );
  assert.equal(retried.body.id, made.body.id);
  const [work] = await t.claim();
  assert.equal(work.operation, "key");
  assert.equal(
    (await t.report(work, { publicKey, keyId: "kid-1" })).status,
    200,
  );
  const c = t.store.require("resources", made.body.id);
  assert.equal(c.status, "awaiting_deploy");
  assert.equal(
    t.store.require("connections", c.connectionId).publicKey,
    publicKey,
    "The key is the project's app connection's",
  );
  const s = t.store.require("sessions", c.sessionId!);
  assert.equal(s.projectId, t.project.id);
  const message = t.store
    .list("messages", { sessionId: s.id })
    .find((m) => m.role === "user")!;
  assert.equal(message.mode, "build");
  assert.equal(message.intent, "edit");
  assert.ok(message.content.includes(publicKey));
  const attached = message.attachments.map((id) =>
    t.store.require("artifacts", id),
  );
  assert.deepEqual(attached.map((a) => a.name).sort(), [
    "check.mjs",
    "workbench-ops-contract.md",
  ]);
  const contract = Buffer.from(
    attached.find((a) => a.name.endsWith(".md"))!.content,
    "base64",
  ).toString();
  assert.match(contract, /workbench-ops\/1/);
  assert.match(contract, /schemas\/health\.json/);
  assert.match(contract, /reference\/server\.ts/);
  // Without an address there's nothing to check yet.
  assert.deepEqual(await t.claim(), []);
  // A second app connection for the project isn't offered.
  const second = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "operable-2" },
  );
  assert.equal(second.status, 409);
});

test("a Make operable session never merges automatically; the owner's own Build turn there does", async () => {
  const t = setup();
  t.store.put("projects", {
    ...t.store.require("projects", t.project.id),
    autoMerge: true,
  });
  const made = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "operable-1" },
  );
  const [work] = await t.claim();
  await t.report(work, { publicKey, keyId: "kid-1" });
  const sessionId = t.store.require("resources", made.body.id).sessionId!;
  const finish = (revision: string) => {
    const job = t.domain.claim()!;
    assert.equal(job.session.id, sessionId);
    assert.equal(job.execution.editable, true);
    t.domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: "Done",
      revision,
      differs: true,
    });
  };
  // The kit's Build turn changes code, and leaves merging to the owner.
  finish("a".repeat(40));
  assert.deepEqual(t.store.all("deliveries", { sessionId }), []);
  const sent = await t.owned(`/api/sessions/${sessionId}/messages`, "POST", {
    content: "Tighten the health check",
    attachments: [],
    requestId: "owner-edit",
    mode: "build",
  });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  finish("b".repeat(40));
  assert.deepEqual(
    t.store.all("deliveries", { sessionId }).map((d) => d.mode),
    ["merge_main"],
  );
});

test("a session that can no longer start says why instead of retrying", async () => {
  const t = setup();
  const made = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "operable-1" },
  );
  t.store.put("projects", {
    ...t.store.require("projects", t.project.id),
    sources: [],
  });
  const [work] = await t.claim();
  assert.equal(
    (await t.report(work, { publicKey, keyId: "kid-1" })).status,
    200,
  );
  const c = t.store.require("resources", made.body.id);
  assert.equal(c.status, "awaiting_deploy");
  assert.equal(c.sessionId, undefined);
  assert.match(c.lastError!, /couldn't start/);
});

test("make operable needs a repository", async () => {
  const t = setup();
  const empty = t.domain.createProject(owner, "Empty");
  const r = await t.owned(
    `/api/projects/${empty.id}/operations/make-operable`,
    "POST",
    { requestId: "x" },
  );
  assert.equal(r.status, 409);
  assert.match(r.body.error, /repository/);
});

test("an app connects by itself once it answers correctly, and not before", async () => {
  const t = setup();
  const made = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { baseUrl: "https://example.com/ops/", requestId: "operable-1" },
  );
  const [key] = await t.claim();
  await t.report(key, { publicKey, keyId: "kid-1" });
  const id = made.body.id;
  // Not deployed yet.
  const [first] = await t.claim();
  assert.equal(first.operation, "conformance");
  assert.equal(
    (first.input as { baseUrl: string }).baseUrl,
    "https://example.com/ops",
    "Tokens name the address exactly, so its slash is normalized",
  );
  await t.report(first, {
    outcome: "unreachable",
    reachable: false,
    problems: ["answered HTTP 404"],
  });
  assert.equal(t.store.require("resources", id).status, "awaiting_deploy");
  assert.deepEqual(await t.claim(), [], "It waits before checking again");
  // Deployed, but accepting a token it should refuse.
  t.due();
  const [broken] = await t.claim();
  await t.report(broken, {
    outcome: "ok",
    reachable: true,
    problems: ["answered HTTP 200 to an expired token"],
    contract: { format: "workbench-ops/1" },
  });
  let c = t.store.require("resources", id);
  assert.equal(c.status, "awaiting_deploy");
  assert.deepEqual(c.contract?.problems, [
    "answered HTTP 200 to an expired token",
  ]);
  // Fixed: connects with no owner step, and health checks begin.
  t.due();
  const [fixed] = await t.claim();
  await t.report(fixed, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { format: "workbench-ops/1", app: "garden", build: "b2" },
  });
  c = t.store.require("resources", id);
  assert.equal(c.status, "connected");
  assert.equal(c.contract?.conformance, "pass");
  assert.equal(c.contract?.problems, undefined);
  const [health] = await t.claim();
  assert.equal(health.operation, "health");
  await t.report(health, healthy);
  c = t.store.require("resources", id);
  assert.equal(c.checks.service.state, "ok");
  assert.equal(c.checks["app:database"].state, "ok");
  assert.equal(c.checks["app:database"].value, 3);
});

test("a refused signature and a wrong clock are separate states, each alerting once, while a probe continues", async () => {
  const t = setup();
  t.store.put("pushSubscriptions", {
    id: "device",
    createdAt: "",
    updatedAt: "",
    ownerId: owner,
    endpoint: "https://push.example/x",
    p256dh: "k",
    auth: "a",
    label: "Phone",
  });
  const id = await connected(t);
  const nextHealth = async (body: object) => {
    t.due();
    const work = await t.claim();
    const health = work.find((w) => w.operation === "health")!;
    for (const other of work)
      if (other !== health) await t.report(other, { ok: true, status: 200 });
    await t.report(health, body);
    return t.store.require("resources", id);
  };
  const healthyState = await nextHealth(healthy);
  assert.equal(healthyState.status, "connected");
  const probe = await addProbe(t);
  let c = await nextHealth({ outcome: "unauthorized", message: "No such key" });
  assert.equal(c.status, "needs_sign_in");
  assert.equal(c.lastError, "No such key");
  const view = (await t.owned(`/api/projects/${t.project.id}/operations`)).body;
  const signal = (name: string) =>
    view.signals.find((s: { checkId: string }) => s.checkId === name);
  assert.equal(signal("service").state, "blocked");
  assert.equal(signal("reachable").state, "ok", "The probe keeps reporting");
  c = await nextHealth({ outcome: "unauthorized" });
  const bodies = t.store.all("pushes").map((p) => p.body);
  assert.equal(
    bodies.filter((b) => /signature/.test(b)).length,
    1,
    "Still refused doesn't alert again",
  );
  c = await nextHealth({ outcome: "clock_skew", message: "Clock is off" });
  assert.equal(c.status, "clock_skew");
  assert.ok(
    t.store.all("pushes").some((p) => /clock/.test(p.body)),
    "A wrong clock has its own message",
  );
  c = await nextHealth(healthy);
  assert.equal(c.status, "connected", "It recovers by itself");
  assert.equal(c.lastError, undefined);
  assert.ok(t.store.get("resources", probe.id));
});

test("a failing app backs off, and a contract failure after a deploy shows its problems", async () => {
  const t = setup();
  const id = await connected(t);
  const [first] = await t.claim();
  await t.report(first, healthy);
  const gap = () =>
    Date.parse(t.store.require("resources", id).nextDueAt!) - Date.now();
  t.due();
  await t.report((await t.claim())[0], {
    outcome: "unreachable",
    message: "refused",
  });
  const once = gap();
  t.due();
  await t.report((await t.claim())[0], {
    outcome: "unreachable",
    message: "refused",
  });
  const twice = gap();
  assert.ok(twice > once * 1.5, `Backed off: ${once} then ${twice}`);
  let c = t.store.require("resources", id);
  assert.equal(c.status, "failing");
  assert.equal(c.checks.service.state, "down");
  t.due();
  await t.report((await t.claim())[0], healthy);
  c = t.store.require("resources", id);
  assert.equal(c.status, "connected");
  assert.equal(c.checks.service.state, "down", "Recovery needs two successes");
  // The hourly check finds the deploy broke the contract.
  t.store.put("resources", {
    ...t.store.require("resources", id),
    nextConformanceAt: new Date(0).toISOString(),
  });
  const [conformance] = await t.claim();
  assert.equal(conformance.operation, "conformance");
  await t.report(conformance, {
    outcome: "ok",
    reachable: true,
    problems: ["Discovery needs an app name."],
  });
  c = t.store.require("resources", id);
  assert.equal(c.status, "failing");
  assert.match(c.lastError!, /Contract problems: Discovery/);
  // Answering health doesn't hide that it still breaks the contract.
  t.due();
  await t.report((await t.claim())[0], healthy);
  assert.equal(t.store.require("resources", id).status, "failing");
});

test("Test connection runs the check now, and pausing stops all work", async () => {
  const t = setup();
  const id = await connected(t);
  const [health] = await t.claim();
  await t.report(health, healthy);
  assert.deepEqual(await t.claim(), []);
  const tested = await t.owned(`/api/resources/${id}/test`, "POST");
  assert.equal(tested.body.testing, true);
  const [now] = await t.claim();
  assert.equal(now.operation, "conformance");
  await t.report(now, { outcome: "ok", reachable: true, problems: [] });
  assert.equal(
    (await t.owned(`/api/projects/${t.project.id}/operations`)).body
      .resources[0].testing,
    false,
  );
  await t.owned(`/api/resources/${id}/paused`, "PUT", { paused: true });
  t.due();
  assert.deepEqual(await t.claim(), []);
  await t.owned(`/api/resources/${id}/paused`, "PUT", { paused: false });
  assert.equal(t.store.require("resources", id).status, "connected");
  assert.equal((await t.claim())[0].operation, "health");
});

test("a lost vault is told apart from a site failure", async () => {
  const t = setup();
  const id = await connected(t);
  const [health] = await t.claim();
  await t.report(health, { outcome: "credential_missing" });
  const c = t.store.require("resources", id);
  assert.equal(c.status, "needs_sign_in");
  assert.match(c.lastError!, /no longer has this project's key/);
  assert.equal(c.checks.service, undefined, "No false outage");
});

test("the owner's state carries each project's health dot", async () => {
  const t = setup();
  const before = (await t.owned("/api/state")).body;
  assert.deepEqual(before.operationsHealth, {});
  await addProbe(t);
  await reportProbe(t, false);
  await reportProbe(t, false);
  const after = (await t.owned("/api/state")).body;
  assert.equal(after.operationsHealth[t.project.id], "attention");
});

test("a check's debounce and signals follow the plan's rules", () => {
  const start: OperationsCheck = {
    id: "x",
    label: "X",
    state: "unknown",
    intervalMs: 60_000,
  };
  const at = new Date().toISOString();
  assert.equal(observeCheck(start, "ok", at).state, "ok");
  const once = observeCheck(start, "down", at);
  assert.equal(once.state, "unknown");
  assert.equal(observeCheck(once, "down", at).state, "down");
  // A change of mind restarts the count.
  const flip = observeCheck(observeCheck(once, "degraded", at), "down", at);
  assert.equal(flip.state, "unknown");
  const connection = (status: Resource["status"]) => ({
    status,
    provider: "ops-contract",
  });
  const fresh = { ...start, state: "ok" as const, observedAt: at };
  assert.equal(signalState(connection("connected"), fresh), "ok");
  assert.equal(signalState(connection("needs_sign_in"), fresh), "blocked");
  assert.equal(signalState(connection("paused"), fresh), "unknown");
  assert.equal(
    signalState(connection("connected"), start),
    "unknown",
    "Never observed",
  );
  assert.equal(
    signalState(connection("connected"), {
      ...fresh,
      observedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    }),
    "stale",
  );
  const c = (status: Resource["status"], checks = {}) => ({
    status,
    provider: "probe",
    checks,
  });
  assert.equal(operationsHealth([]), undefined);
  assert.equal(
    operationsHealth([c("awaiting_deploy")]),
    undefined,
    "Waiting for a deploy needs nothing from the owner",
  );
  assert.equal(operationsHealth([c("connected", { x: fresh })]), "ok");
  assert.equal(
    operationsHealth([c("connected", { x: { ...fresh, state: "down" } })]),
    "attention",
  );
  assert.equal(
    operationsHealth([
      c("connected", {
        x: {
          ...fresh,
          observedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
        },
      }),
    ]),
    "stale",
  );
  const named = { name: "Site" } as Resource;
  assert.deepEqual(
    operationsNotification(
      {
        ...named,
        status: "connected",
        checks: { x: { ...fresh, state: "degraded" } },
      },
      {
        ...named,
        status: "paused",
        checks: { x: { ...fresh, state: "down" } },
      },
    ),
    [],
    "A paused connection stays quiet",
  );
});

test("a session's tool records the address only for the session making it operable", async () => {
  const t = setup();
  const made = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "operable-1" },
  );
  const [key] = await t.claim();
  await t.report(key, { publicKey, keyId: "kid-1" });
  const c = t.store.require("resources", made.body.id);
  const worker = (path: string, body: unknown) =>
    t.send(
      `/api/worker${path}`,
      "POST",
      {
        authorization: `Bearer ${config.workerToken}`,
      },
      body,
    );
  const claimTurn = (await worker("/claim", {})).body;
  assert.equal(claimTurn.kind, "turn");
  const e = claimTurn.job.execution;
  assert.equal(e.sessionId, c.sessionId);
  const recorded = await worker(`/executions/${e.id}/operations-url`, {
    leaseToken: e.leaseToken,
    url: "https://example.com/ops/",
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(
    t.store.require("resources", c.id).baseUrl,
    "https://example.com/ops",
  );
  // Another session of the project can't redirect it.
  const other = t.domain.createSession(owner, {
    projectId: t.project.id,
    prompt: "Unrelated",
    requestId: "other",
    mode: "build",
    intent: "edit",
  });
  const second = (await worker("/claim", {})).body;
  assert.equal(second.job.execution.sessionId, other.id);
  const refused = await worker(
    `/executions/${second.job.execution.id}/operations-url`,
    {
      leaseToken: second.job.execution.leaseToken,
      url: "https://elsewhere.example/ops",
    },
  );
  assert.equal(refused.status, 403);
});

test("a new address has to pass the checker itself, whatever work was already out", async () => {
  const t = setup();
  const id = await connected(t);
  const [health] = await t.claim();
  await t.report(health, healthy);
  await t.owned(`/api/resources/${id}/test`, "POST");
  const [old] = await t.claim();
  assert.equal(old.operation, "conformance");
  // The owner points it elsewhere while the check of the old address runs.
  const moved = await t.owned(`/api/resources/${id}/url`, "PUT", {
    url: "https://new.example/ops/",
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.status, "awaiting_deploy");
  assert.equal(moved.body.contract, undefined);
  const late = await t.report(old, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { format: "workbench-ops/1", app: "garden" },
  });
  assert.equal(late.status, 409, "The old address's result no longer counts");
  assert.equal(t.store.require("resources", id).status, "awaiting_deploy");
  const [next] = await t.claim();
  assert.equal(next.operation, "conformance");
  assert.equal(
    (next.input as { baseUrl: string }).baseUrl,
    "https://new.example/ops",
  );
  await t.report(next, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { format: "workbench-ops/1", app: "garden" },
  });
  assert.equal(t.store.require("resources", id).status, "connected");
});

test("a new address set while paused still has to pass the checker after resuming", async () => {
  const t = setup();
  const id = await connected(t);
  await t.owned(`/api/resources/${id}/paused`, "PUT", { paused: true });
  const moved = await t.owned(`/api/resources/${id}/url`, "PUT", {
    url: "https://new.example/ops",
  });
  assert.equal(moved.body.status, "paused");
  assert.deepEqual(await t.claim(), [], "Paused means no work");
  const resumed = await t.owned(`/api/resources/${id}/paused`, "PUT", {
    paused: false,
  });
  assert.equal(resumed.body.status, "awaiting_deploy");
  assert.equal((await t.claim())[0].operation, "conformance");
});

test("a site check's new address also ignores a report for the old one", async () => {
  const t = setup();
  const c = await addProbe(t, "https://old.example/");
  const [old] = await t.claim();
  await t.owned(`/api/resources/${c.id}/url`, "PUT", {
    url: "https://new.example/",
  });
  assert.equal((await t.report(old, { ok: true, status: 200 })).status, 409);
  const [next] = await t.claim();
  assert.equal((next.input as { url: string }).url, "https://new.example/");
});

test("a long check keeps its lease by renewing, only while it holds it", async () => {
  const t = setup();
  const c = await addProbe(t);
  const [work] = await t.claim();
  const renew = (leaseToken: string) =>
    t.runner(`/jobs/${work.id}/renew`, { leaseToken });
  const before = t.store.require("resources", c.id);
  t.store.put("resources", {
    ...before,
    leaseExpiresAt: new Date(Date.now() + 1000).toISOString(),
  });
  assert.equal((await renew(work.leaseToken)).status, 200);
  assert.ok(
    Date.parse(t.store.require("resources", c.id).leaseExpiresAt!) >
      Date.now() + 60_000,
  );
  assert.equal((await renew("not-the-lease")).status, 409);
  // Past its lease, it can't take it back.
  t.store.put("resources", {
    ...t.store.require("resources", c.id),
    leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  assert.equal((await renew(work.leaseToken)).status, 409);
  // A removed connection has nothing left to renew, and that isn't an error.
  const other = await addProbe(t, "https://other.example/");
  const held = (await t.claim()).find((w) => resourceOf(w) === other.id)!;
  await t.owned(
    `/api/projects/${t.project.id}/operations/resources/${other.id}`,
    "DELETE",
  );
  const gone = await t.runner(`/jobs/${held.id}/renew`, {
    leaseToken: held.leaseToken,
  });
  assert.equal(gone.status, 200);
});

test("a new address from the session also has to pass the checker itself", async () => {
  const t = setup();
  const made = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { baseUrl: "https://old.example/ops", requestId: "operable-1" },
  );
  const [key] = await t.claim();
  await t.report(key, { publicKey, keyId: "kid-1" });
  const worker = (path: string, body: unknown) =>
    t.send(
      `/api/worker${path}`,
      "POST",
      { authorization: `Bearer ${config.workerToken}` },
      body,
    );
  const turn = (await worker("/claim", {})).body;
  const e = turn.job.execution;
  // A check of the old address is running when the session corrects it.
  const [old] = await t.claim();
  assert.equal(old.operation, "conformance");
  await t.report(old, {
    outcome: "ok",
    reachable: true,
    problems: ["Discovery needs an app name."],
    contract: { format: "workbench-ops/1" },
  });
  t.due();
  const [running] = await t.claim();
  assert.equal(running.operation, "conformance");
  const recorded = await worker(`/executions/${e.id}/operations-url`, {
    leaseToken: e.leaseToken,
    url: "https://new.example/ops",
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  const moved = t.store.require("resources", made.body.id);
  assert.equal(moved.contract, undefined, "The old address's result is gone");
  const late = await t.report(running, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { format: "workbench-ops/1", app: "garden" },
  });
  assert.equal(late.status, 409, "The old address's report no longer counts");
  assert.equal(
    t.store.require("resources", made.body.id).status,
    "awaiting_deploy",
  );
  const [next] = await t.claim();
  assert.equal(next.operation, "conformance");
  assert.equal(
    (next.input as { baseUrl: string }).baseUrl,
    "https://new.example/ops",
  );
});

test("a connection in trouble needs attention even when its only check looks fine", async () => {
  const t = setup();
  const id = await connected(t);
  t.due();
  const [health] = await t.claim();
  // Only the service check: the app reports nothing else.
  await t.report(health, { outcome: "ok", status: "pass" });
  const dot = async () =>
    (await t.owned("/api/state")).body.operationsHealth[t.project.id];
  assert.equal(await dot(), "ok");
  // The hourly check finds the contract broken, while health still answers.
  t.store.put("resources", {
    ...t.store.require("resources", id),
    nextConformanceAt: new Date(0).toISOString(),
  });
  const [conformance] = await t.claim();
  assert.equal(conformance.operation, "conformance");
  await t.report(conformance, {
    outcome: "ok",
    reachable: true,
    problems: ["Discovery needs an app name."],
  });
  const c = t.store.require("resources", id);
  assert.equal(c.status, "failing");
  assert.equal(c.checks.service.state, "ok");
  assert.equal(await dot(), "attention");
  const fresh = {
    id: "x",
    label: "X",
    state: "ok" as const,
    intervalMs: 60_000,
    observedAt: new Date().toISOString(),
  };
  for (const status of ["failing", "needs_sign_in", "clock_skew"] as const)
    assert.equal(
      operationsHealth([{ status, checks: { x: fresh } }]),
      "attention",
      status,
    );
  // Waiting for a deploy or paused still needs nothing from the owner.
  for (const status of ["awaiting_deploy", "paused"] as const)
    assert.equal(
      operationsHealth([{ status, checks: { x: fresh } }]),
      undefined,
      status,
    );
});

/** An app connected with logs on offer, and its health just reported. */
async function connectedWithLogs(
  t: ReturnType<typeof setup>,
  capabilities = ["health", "logs"],
) {
  const id = await connected(t);
  t.store.put("resources", {
    ...t.store.require("resources", id),
    testRequestedAt: new Date().toISOString(),
  });
  const [check] = await t.claim();
  assert.equal(check.operation, "conformance");
  await t.report(check, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: {
      format: "workbench-ops/1",
      app: "garden",
      build: "b2",
      capabilities,
    },
  });
  const [health] = await t.claim();
  assert.equal(health.operation, "health");
  await t.report(health, healthy);
  return id;
}
const logsDue = (t: ReturnType<typeof setup>, id: string) =>
  t.store.put("resources", {
    ...t.store.require("resources", id),
    nextLogsAt: new Date(0).toISOString(),
  });
const logLine = (n: number, extra: object = {}) => ({
  cursor: String(n),
  time: new Date(Date.parse("2026-11-01T00:00:00Z") + n * 1000).toISOString(),
  severity: 9,
  severityText: "INFO",
  body: `line ${n}`,
  ...extra,
});
const logsOf = async (
  t: ReturnType<typeof setup>,
  query = "",
  projectId = t.project.id,
) => {
  const r = await t.owned(`/api/projects/${projectId}/operations/logs${query}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { lines: any[]; more: boolean };
};
const overviewOf = async (t: ReturnType<typeof setup>) =>
  (await t.owned(`/api/projects/${t.project.id}/operations`)).body;

test("logs are collected only from an app that offers them, resuming from the cursor", async () => {
  const t = setup();
  const without = await connected(t);
  const [health] = await t.claim();
  await t.report(health, healthy);
  assert.deepEqual(await t.claim(), [], "No logs asked of an app without them");
  assert.deepEqual((await overviewOf(t)).logs, []);
  // A deploy adds them: the hourly check, or Test connection, notices.
  await t.owned(`/api/resources/${without}/test`, "POST");
  const [check] = await t.claim();
  await t.report(check, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { app: "garden", capabilities: ["health", "logs", "invented"] },
  });
  assert.deepEqual(t.store.require("resources", without).capabilities, [
    "health",
    "logs",
  ]);
  const [checked] = await t.claim();
  assert.equal(
    checked.operation,
    "health",
    "Test connection also checks health",
  );
  await t.report(checked, healthy);
  const [first] = await t.claim();
  assert.equal(first.operation, "logs");
  assert.ok(first.operation === "logs" && first.input.after === undefined);
  assert.deepEqual(await t.claim(), [], "One piece of work per connection");
  assert.equal(
    (
      await t.report(first, {
        outcome: "ok",
        lines: [logLine(1), logLine(2)],
      })
    ).status,
    200,
  );
  assert.deepEqual(
    (await logsOf(t)).lines.map((l) => l.body),
    ["line 1", "line 2"],
  );
  // Not due again for a while, then from where it stopped.
  assert.deepEqual(await t.claim(), []);
  logsDue(t, without);
  const [next] = await t.claim();
  assert.ok(next.operation === "logs" && next.input.after === "2");
  // An app with more waiting is asked again straight away.
  await t.report(next, { outcome: "ok", lines: [logLine(3)], more: true });
  const [more] = await t.claim();
  assert.ok(more.operation === "logs" && more.input.after === "3");
  await t.report(more, { outcome: "ok", lines: [] });
  assert.equal((await logsOf(t)).lines.length, 3);
  // Health stays first: logs never make it wait.
  t.due();
  logsDue(t, without);
  const [first_] = await t.claim();
  assert.equal(first_.operation, "health");
});

test("a lost report repeats nothing and skips nothing, and a stale one is refused", async () => {
  const t = setup();
  const id = await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, { outcome: "ok", lines: [logLine(1)] });
  // Reported twice, such as when the first response was lost.
  const again = await t.report(work, { outcome: "ok", lines: [logLine(1)] });
  assert.equal(again.status, 409);
  assert.equal((await logsOf(t)).lines.length, 1);
  // An expired claim: whoever held it can't move the cursor any more.
  logsDue(t, id);
  const [held] = await t.claim();
  t.store.put("resources", {
    ...t.store.require("resources", id),
    leaseExpiresAt: new Date(0).toISOString(),
  });
  const [newer] = await t.claim();
  assert.ok(newer.operation === "logs" && newer.input.after === "1");
  assert.equal(
    (await t.report(held, { outcome: "ok", lines: [logLine(99)] })).status,
    409,
  );
  await t.report(newer, { outcome: "ok", lines: [logLine(2)] });
  assert.deepEqual(
    (await logsOf(t)).lines.map((l) => l.body),
    ["line 1", "line 2"],
  );
});

test("while an app is down logs say since when, earlier lines stay, and only health alerts", async () => {
  const t = setup();
  t.store.put("pushSubscriptions", {
    id: "device",
    createdAt: "",
    updatedAt: "",
    ownerId: owner,
    endpoint: "https://push.example/x",
    p256dh: "k",
    auth: "a",
    label: "Phone",
  });
  const id = await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, { outcome: "ok", lines: [logLine(1)] });
  const source = async () => (await overviewOf(t)).logs[0];
  assert.equal((await source()).state, "live");
  const signal = async () =>
    (await overviewOf(t)).signals.find(
      (s: { checkId: string }) => s.checkId === "logs",
    );
  assert.equal((await signal()).state, "ok");

  // One failure is a blip.
  const fail = async () => {
    logsDue(t, id);
    const [w] = await t.claim();
    assert.equal(w.operation, "logs");
    await t.report(w, {
      outcome: "unreachable",
      message: "connect ECONNREFUSED",
    });
  };
  await fail();
  assert.equal((await source()).state, "live");
  const failedAt = t.store.require("resources", id).logs!.failedAt!;
  const spaced = t.store.require("resources", id).nextLogsAt!;
  await fail();
  const down = await source();
  assert.equal(down.state, "unavailable");
  assert.equal(down.since, failedAt, "Since the first failure");
  assert.match(down.message, /ECONNREFUSED/);
  assert.equal((await signal()).state, "down");
  assert.ok(
    t.store.require("resources", id).nextLogsAt! > spaced,
    "Failures space out",
  );
  assert.deepEqual(
    (await logsOf(t)).lines.map((l) => l.body),
    ["line 1"],
    "Earlier lines stay browsable",
  );
  assert.equal(
    (await t.owned("/api/state")).body.operationsHealth[t.project.id],
    "attention",
  );
  assert.deepEqual(
    t.store.all("pushes").map((p) => p.body),
    [],
    "Logs don't alert by themselves",
  );

  // Health sees the app back: its last lines are fetched at once, whatever the
  // backoff had reached.
  t.store.put("resources", {
    ...t.store.require("resources", id),
    status: "failing",
    nextDueAt: new Date(0).toISOString(),
  });
  const [health] = await t.claim();
  assert.equal(health.operation, "health");
  await t.report(health, healthy);
  const [resumed] = await t.claim();
  assert.ok(resumed.operation === "logs" && resumed.input.after === "1");
  await t.report(resumed, {
    outcome: "ok",
    lines: [logLine(2, { severity: 21, body: "fatal: out of memory" })],
  });
  assert.equal((await source()).state, "live");
  assert.equal(t.store.require("resources", id).logs?.failedAt, undefined);
  assert.equal(
    (await logsOf(t)).lines.at(-1).body,
    "fatal: out of memory",
    "The last lines before the crash arrive after the restart",
  );
});

test("logs show why they aren't current: refused, a wrong clock, paused or stale", async () => {
  const t = setup();
  const id = await connectedWithLogs(t);
  assert.equal((await overviewOf(t)).logs[0].state, "waiting");
  const [work] = await t.claim();
  await t.report(work, { outcome: "ok", lines: [] });
  // The runner went away: nothing claims that they're current.
  t.store.put("resources", {
    ...t.store.require("resources", id),
    logs: { okAt: new Date(Date.now() - 5 * 60_000).toISOString() },
  });
  assert.equal((await overviewOf(t)).logs[0].state, "stale");
  assert.equal(
    (await t.owned("/api/state")).body.operationsHealth[t.project.id],
    "stale",
  );
  for (const [status, state] of [
    ["needs_sign_in", "blocked"],
    ["clock_skew", "blocked"],
    ["paused", "paused"],
  ] as const) {
    t.store.put("resources", {
      ...t.store.require("resources", id),
      status,
    });
    assert.equal((await overviewOf(t)).logs[0].state, state);
    logsDue(t, id);
    assert.ok(
      !(await t.claim()).some((w) => w.operation === "logs"),
      `No logs asked for while ${status}`,
    );
  }
});

test("a refused page is reported the same way, without changing the connection", async () => {
  const t = setup();
  const id = await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, { outcome: "invalid", message: "Not the contract." });
  const c = t.store.require("resources", id);
  assert.equal(c.status, "connected", "Health decides about the connection");
  assert.equal(c.logs?.error, "Not the contract.");
  assert.equal(c.lastError, undefined);
  logsDue(t, id);
  const [unauthorized] = await t.claim();
  await t.report(unauthorized, { outcome: "unauthorized" });
  assert.match(
    t.store.require("resources", id).logs!.error!,
    /refused the workbench/,
  );
});

test("a gap arrives as a marker, and a new address starts from a new cursor", async () => {
  const t = setup();
  const id = await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, { outcome: "ok", lines: [logLine(1)] });
  logsDue(t, id);
  const [lost] = await t.claim();
  await t.report(lost, { outcome: "ok", gap: true, lines: [logLine(900)] });
  const { lines } = await logsOf(t);
  assert.deepEqual(
    lines.map((l) => !!l.gap),
    [false, true, false],
  );
  assert.equal(lines[1].gapFrom, logLine(1).time);
  // Another address is another log, and a page for the old one no longer counts.
  logsDue(t, id);
  const [old] = await t.claim();
  assert.equal(old.operation, "logs");
  const moved = await t.owned(`/api/resources/${id}/url`, "PUT", {
    url: "https://other.example/ops",
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(
    (await t.report(old, { outcome: "ok", lines: [logLine(901)] })).status,
    409,
  );
  const [check] = await t.claim();
  await t.report(check, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { app: "garden", capabilities: ["health", "logs"] },
  });
  const [health] = await t.claim();
  await t.report(health, healthy);
  const [fresh] = await t.claim();
  assert.ok(fresh.operation === "logs" && fresh.input.after === undefined);
  assert.equal(
    t.store.require("resources", id).logs,
    undefined,
    "What was known about the old address went with it",
  );
});

test("each project reads only its own logs, and a removed connection's are gone", async () => {
  const t = setup();
  const id = await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, {
    outcome: "ok",
    lines: [logLine(1, { body: "garden secret", attributes: { job: "a" } })],
  });
  // A second, unrelated project on the same runner, with its own lines.
  const other = t.domain.createProject(owner, "Almanac");
  t.store.put("projects", {
    ...t.store.require("projects", other.id),
    sources: [
      {
        id: "almanac",
        profile: "git_source",
        remote: "acme/almanac",
        name: "acme/almanac",
      },
    ],
  });
  await t.owned(`/api/projects/${other.id}/operations/make-operable`, "POST", {
    baseUrl: "https://almanac.example/v2/ops",
    requestId: "operable-almanac",
  });
  const [key] = await t.claim();
  await t.report(key, { publicKey: "B".repeat(43), keyId: "kid-2" });
  const [check] = await t.claim();
  await t.report(check, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { app: "almanac", capabilities: ["logs", "health"] },
  });
  const [health] = await t.claim();
  await t.report(health, { outcome: "ok", status: "warn" });
  const [almanac] = await t.claim();
  assert.equal(almanac.operation, "logs");
  await t.report(almanac, {
    outcome: "ok",
    lines: [
      {
        cursor: "2026-11-01/a",
        time: logLine(2).time,
        severity: 17,
        body: "almanac error",
      },
    ],
  });

  assert.deepEqual(
    (await logsOf(t)).lines.map((l) => l.body),
    ["garden secret"],
  );
  assert.deepEqual(
    (await logsOf(t, "", other.id)).lines.map((l) => l.body),
    ["almanac error"],
  );
  assert.deepEqual((await logsOf(t, "?q=almanac")).lines, []);
  assert.deepEqual((await logsOf(t, "?q=garden", other.id)).lines, []);
  // Filters reach the store through the API, and bad ones say why.
  assert.equal((await logsOf(t, "?severity=error", other.id)).lines.length, 1);
  assert.equal((await logsOf(t, "?severity=error")).lines.length, 0);
  assert.equal(
    (await t.owned(`/api/projects/${t.project.id}/operations/logs?from=soon`))
      .status,
    400,
  );
  assert.equal(
    (
      await t.owned(
        `/api/projects/${t.project.id}/operations/logs?severity=everything`,
      )
    ).status,
    400,
  );
  // Another owner's project, or none, isn't readable.
  assert.equal(
    (await t.owned("/api/projects/nobody/operations/logs")).status,
    404,
  );
  // The runner's token reaches nothing of this.
  assert.equal(
    (
      await t.send(`/api/projects/${t.project.id}/operations/logs`, "GET", {
        authorization: `Bearer ${config.runnerToken}`,
      })
    ).status,
    401,
  );
  // Removing a resource forgets its logs for good.
  await t.owned(
    `/api/projects/${t.project.id}/operations/resources/${id}`,
    "DELETE",
  );
  assert.deepEqual((await logsOf(t)).lines, []);
  assert.equal((await logsOf(t, "", other.id)).lines.length, 1);
});

test("a line with a sensitive attribute name stays readable through the API", async () => {
  const t = setup();
  await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, {
    outcome: "ok",
    lines: [logLine(1, { attributes: { password: "test-value", job: "a" } })],
  });
  const { lines } = await logsOf(t);
  assert.deepEqual(lines[0].attributes, { password: "[redacted]", job: "a" });
});

test("development logs never reach a project's logs", async () => {
  const t = setup();
  await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, {
    outcome: "ok",
    lines: [logLine(1, { body: "production line" })],
  });
  // A session running in the project, writing to its development logs.
  const s = t.domain.createSession(owner, {
    projectId: t.project.id,
    prompt: "Work",
    requestId: "dev",
  });
  t.store.event("worker.log", { text: "development line" }, t.project.id, s.id);
  t.store.put("environments", {
    ...entity(s.id),
    projectId: t.project.id,
    status: "ready",
    logs: "development line",
  } as any);
  assert.deepEqual(
    (await logsOf(t)).lines.map((l) => l.body),
    ["production line"],
  );
  assert.deepEqual((await logsOf(t, "?q=development")).lines, []);
});

test("an app without logs can gain them through a session, keeping its connection", async () => {
  const t = setup();
  const id = await connectedWithLogs(t, ["health"]);
  const before = t.store.require("resources", id);
  const add = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "add-logs" },
  );
  assert.equal(add.status, 202, JSON.stringify(add.body));
  assert.equal(add.body.id, id, "The same connection");
  const c = t.store.require("resources", id);
  assert.equal(c.status, "connected", "Monitoring carries on meanwhile");
  assert.equal(
    c.connectionId,
    before.connectionId,
    "With the key it already has",
  );
  assert.notEqual(c.sessionId, before.sessionId);
  const message = t.store
    .list("messages", { sessionId: c.sessionId! })
    .find((m) => m.role === "user")!;
  assert.match(message.content, /Add production logs/);
  assert.equal(message.mode, "build");
  const attached = message.attachments.map(
    (a) => t.store.require("artifacts", a).name,
  );
  assert.ok(attached.includes("check.mjs"));
  const contract = Buffer.from(
    message.attachments
      .map((a) => t.store.require("artifacts", a))
      .find((a) => a.name.endsWith(".md"))!.content,
    "base64",
  ).toString();
  assert.match(contract, /schemas\/logs\.json/);
  // A retry starts nothing more.
  const retried = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "add-logs" },
  );
  assert.equal(retried.body.id, id);
  assert.equal(t.store.require("resources", id).sessionId, c.sessionId);
  // Once it offers them, there's nothing to add.
  await t.owned(`/api/resources/${id}/test`, "POST");
  const [check] = await t.claim();
  await t.report(check, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { app: "garden", capabilities: ["health", "logs"] },
  });
  const again = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "add-logs-2", adding: "logs" },
  );
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already provides its logs/);
  // What's missing now is queues, which the same button adds next.
  const queues = await t.owned(
    `/api/projects/${t.project.id}/operations/make-operable`,
    "POST",
    { requestId: "add-queues" },
  );
  assert.equal(queues.status, 202, JSON.stringify(queues.body));
  assert.equal(queues.body.id, id, "The same connection");
  const started = t.store.require("resources", id).sessionId!;
  const [asked] = t.store.list("messages", { sessionId: started });
  assert.match(asked.content, /Add queues/);
  assert.match(asked.content, /--writes/);
});

test("the owner's view shows how logs stand, never their schedule", async () => {
  const t = setup();
  const id = await connectedWithLogs(t);
  const [work] = await t.claim();
  await t.report(work, { outcome: "unreachable", message: "no" });
  assert.ok(t.store.require("resources", id).nextLogsAt);
  const view = JSON.stringify(await overviewOf(t));
  assert.ok(!view.includes("nextLogsAt"));
  assert.ok(!view.includes("logErrors"));
  assert.ok(view.includes('"failedAt"'));
});

test("production health that goes stale with no record changing is announced on a quiet stream", async (t) => {
  const s = setup();
  await addProbe(s);
  await reportProbe(s, true);
  await reportProbe(s, true);
  const health = async () =>
    (await s.owned("/api/state")).body.operationsHealth[s.project.id];
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  assert.equal(await health(), "ok");
  const response = await s.app.request(config.origin + "/api/events", {
    headers: { origin: config.origin, cookie },
  });
  const reader = response.body!.getReader();
  void reader.read().catch(() => {});
  const announced = () =>
    s.store.events(0, 1000).filter((e) => e.type === "operations.health")
      .length;
  const interval = async () => {
    t.mock.timers.tick(15_000);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  // The runner stops reporting: only time passes, so no record changes.
  const { intervalMs } = Object.values(
    s.store.all("resources")[0].checks,
  )[0] as { intervalMs: number };
  let waited = 0;
  while (waited <= intervalMs * 3 + 5_000) {
    assert.equal(announced(), 0, "announced before it went stale");
    await interval();
    waited += 15_000;
  }
  await interval();
  assert.equal(announced(), 1);
  assert.equal(await health(), "stale");
  // Once told, nothing more while it stays stale.
  await interval();
  assert.equal(announced(), 1);
  await reader.cancel();
});
