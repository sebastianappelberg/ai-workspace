import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import {
  createMonitor,
  report,
  checkHttpMonitors,
  evaluateMonitors,
  recordStartupGap,
  recordTick,
} from "../server/monitoring.ts";

const initial = new Date("2026-03-28T10:00:00Z");
const after = (seconds: number) => new Date(+initial + seconds * 1000);
function setup() {
  const store = new Store();
  store.put("projects", {
    ...entity("project"),
    name: "Test",
    description: "",
    direction: "",
    color: "",
    links: [],
  });
  return store;
}
const incidents = (store: Store) =>
  store.list("attention").filter((a) => a.kind === "incident" && !a.resolvedAt);

test("HTTP monitoring requires two failures, preserves one incident, and recovers", async () => {
  const store = setup();
  const { monitor } = createMonitor(
    store,
    {
      projectId: "project",
      name: "Web",
      kind: "http",
      url: "http://localhost:3000/health",
    },
    initial,
  );
  let checks = 0;
  let status = 503;
  const fetcher = (async (_url: unknown, options: RequestInit) => {
    checks++;
    assert.equal(options.redirect, "manual");
    return new Response("", { status });
  }) as typeof fetch;
  await checkHttpMonitors(store, initial, fetcher);
  assert.equal(incidents(store).length, 0);
  await checkHttpMonitors(store, after(299), fetcher);
  assert.equal(checks, 1);
  await checkHttpMonitors(store, after(300), fetcher);
  assert.equal(store.require("monitors", monitor.id).status, "failing");
  const incidentId = incidents(store)[0].id;
  await checkHttpMonitors(store, after(600), fetcher);
  assert.equal(incidents(store)[0].id, incidentId);
  evaluateMonitors(store, after(1500));
  assert.equal(store.require("monitors", monitor.id).status, "stale");
  assert.equal(incidents(store)[0].id, incidentId);
  status = 200;
  await checkHttpMonitors(store, after(1500), fetcher);
  assert.equal(store.require("monitors", monitor.id).status, "healthy");
  assert.equal(incidents(store).length, 0);
  store.close();
});

test("HTTP checks reject redirects and concurrent duplicate execution", async () => {
  const store = setup();
  createMonitor(
    store,
    {
      projectId: "project",
      name: "Web",
      kind: "http",
      url: "https://example.com",
    },
    initial,
  );
  let checks = 0;
  let unblock!: () => void;
  const held = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const fetcher = (async () => {
    checks++;
    await held;
    return new Response("", {
      status: 302,
      headers: { location: "http://169.254.169.254" },
    });
  }) as typeof fetch;
  const first = checkHttpMonitors(store, initial, fetcher);
  await checkHttpMonitors(store, initial, fetcher);
  unblock();
  await first;
  assert.equal(checks, 1);
  assert.equal(store.list("observations")[0].event, "failure");
  store.close();
});

test("monitor validation scopes tokens and rejects invalid configuration", () => {
  const store = setup();
  for (const url of [
    "file:///etc/passwd",
    "http://name:secret@example.com",
    "http://169.254.169.254/latest",
    "http://2852039166",
    "http://metadata.google.internal",
    "http://[fe80::1]",
  ]) {
    assert.throws(() =>
      createMonitor(
        store,
        { projectId: "project", name: "Web", kind: "http", url },
        initial,
      ),
    );
  }
  assert.throws(() =>
    createMonitor(
      store,
      { projectId: "missing", name: "Web", kind: "heartbeat" },
      initial,
    ),
  );
  assert.throws(() =>
    createMonitor(
      store,
      { projectId: "project", name: "Job", kind: "job", schedule: "invalid" },
      initial,
    ),
  );
  assert.throws(() =>
    createMonitor(
      store,
      {
        projectId: "project",
        name: "Job",
        kind: "job",
        schedule: "* * * * *",
        timezone: "Mars/Base",
      },
      initial,
    ),
  );
  const a = createMonitor(
    store,
    { projectId: "project", name: "A", kind: "heartbeat" },
    initial,
  );
  const b = createMonitor(
    store,
    { projectId: "project", name: "B", kind: "heartbeat" },
    initial,
  );
  assert.equal(a.monitor.tokenHash, undefined);
  assert.notEqual(store.require("monitors", a.monitor.id).tokenHash, a.token);
  assert.throws(() =>
    report(store, a.monitor.id, b.token!, { event: "heartbeat" }, initial),
  );
  assert.throws(() =>
    report(
      store,
      a.monitor.id,
      a.token!,
      { event: "heartbeat", output: "a".repeat(65537) },
      initial,
    ),
  );
  store.close();
});

test("heartbeats distinguish unknown, missing, failing, stale, and recovery", () => {
  const store = setup();
  const { monitor, token } = createMonitor(
    store,
    {
      projectId: "project",
      name: "Process",
      kind: "heartbeat",
      intervalSeconds: 60,
      graceSeconds: 10,
    },
    initial,
  );
  assert.equal(monitor.status, "unknown");
  evaluateMonitors(store, after(71));
  assert.equal(store.require("monitors", monitor.id).status, "missing");
  report(
    store,
    monitor.id,
    token!,
    { event: "failure", output: "Process error" },
    after(80),
  );
  assert.equal(store.require("monitors", monitor.id).status, "failing");
  const incidentId = incidents(store)[0].id;
  evaluateMonitors(store, after(151));
  assert.equal(store.require("monitors", monitor.id).status, "stale");
  report(
    store,
    monitor.id,
    token!,
    { event: "heartbeat", occurredAt: after(81).toISOString() },
    after(200),
  );
  assert.equal(store.require("monitors", monitor.id).status, "stale");
  assert.equal(incidents(store)[0].id, incidentId);
  report(store, monitor.id, token!, { event: "heartbeat" }, after(201));
  assert.equal(incidents(store).length, 0);
  assert.equal(store.require("monitors", monitor.id).status, "healthy");
  store.close();
});

test("jobs enforce grace and runtime while keeping one incident until recovery", () => {
  const store = setup();
  const { monitor, token } = createMonitor(
    store,
    {
      projectId: "project",
      name: "Job",
      kind: "job",
      schedule: "*/5 * * * *",
      graceSeconds: 10,
      maxRuntimeSeconds: 30,
    },
    initial,
  );
  evaluateMonitors(store, after(310));
  assert.equal(incidents(store).length, 0);
  evaluateMonitors(store, after(311));
  assert.equal(store.require("monitors", monitor.id).status, "missing");
  const id = incidents(store)[0].id;
  report(
    store,
    monitor.id,
    token!,
    { event: "start", runId: "one" },
    after(312),
  );
  assert.equal(store.require("monitors", monitor.id).status, "running");
  assert.equal(incidents(store)[0].id, id);
  evaluateMonitors(store, after(343));
  assert.equal(store.require("monitors", monitor.id).status, "stale");
  assert.equal(incidents(store)[0].id, id);
  report(
    store,
    monitor.id,
    token!,
    { event: "complete", runId: "one", output: "All done" },
    after(344),
  );
  assert.equal(store.require("monitors", monitor.id).status, "healthy");
  assert.equal(incidents(store).length, 0);
  store.close();
});

test("job duplicate and old terminal reports cannot clear a newer failure", () => {
  const store = setup();
  const { monitor, token } = createMonitor(
    store,
    { projectId: "project", name: "Job", kind: "job", schedule: "0 * * * *" },
    initial,
  );
  report(store, monitor.id, token!, { event: "start", runId: "old" }, after(1));
  const duplicate = report(
    store,
    monitor.id,
    token!,
    { event: "start", runId: "old" },
    after(2),
  );
  assert.equal(duplicate.duplicate, true);
  report(store, monitor.id, token!, { event: "start", runId: "new" }, after(3));
  report(
    store,
    monitor.id,
    token!,
    { event: "failure", runId: "new", output: "New failure" },
    after(4),
  );
  assert.equal(
    report(
      store,
      monitor.id,
      token!,
      { event: "complete", runId: "old" },
      after(5),
    ).ignored,
    true,
  );
  assert.equal(
    report(
      store,
      monitor.id,
      token!,
      { event: "complete", runId: "new" },
      after(6),
    ).ignored,
    true,
  );
  assert.equal(store.require("monitors", monitor.id).status, "failing");
  assert.equal(incidents(store).length, 1);
  assert.equal(store.list("observations").length, 5);
  store.close();
});

test("late completion does not erase a missed subsequent schedule", () => {
  const store = setup();
  const { monitor, token } = createMonitor(
    store,
    {
      projectId: "project",
      name: "Job",
      kind: "job",
      schedule: "* * * * *",
      graceSeconds: 0,
    },
    initial,
  );
  report(
    store,
    monitor.id,
    token!,
    { event: "start", runId: "old" },
    after(60),
  );
  report(
    store,
    monitor.id,
    token!,
    { event: "complete", runId: "old" },
    after(180),
  );
  assert.equal(store.require("monitors", monitor.id).status, "missing");
  assert.equal(incidents(store).length, 1);
  store.close();
});

test("schedule calculations use the project timezone through DST transitions", () => {
  const store = setup();
  const { monitor, token } = createMonitor(
    store,
    {
      projectId: "project",
      name: "Morning",
      kind: "job",
      schedule: "0 9 * * *",
      timezone: "Europe/Stockholm",
    },
    new Date("2026-03-28T07:00:00Z"),
  );
  assert.equal(monitor.nextExpectedAt, "2026-03-28T08:00:00.000Z");
  report(
    store,
    monitor.id,
    token!,
    { event: "start", runId: "sat" },
    new Date("2026-03-28T08:00:00Z"),
  );
  assert.equal(
    store.require("monitors", monitor.id).nextExpectedAt,
    "2026-03-29T07:00:00.000Z",
  );
  const fall = createMonitor(
    store,
    {
      projectId: "project",
      name: "Morning fall",
      kind: "job",
      schedule: "0 9 * * *",
      timezone: "Europe/Stockholm",
    },
    new Date("2026-10-24T08:00:00Z"),
  );
  assert.equal(fall.monitor.nextExpectedAt, "2026-10-25T08:00:00.000Z");
  store.close();
});

test("startup persists unexpected downtime and closes deliberate gaps without duplicates", () => {
  const store = setup();
  recordStartupGap(store, initial);
  assert.equal(store.list("gaps").length, 0);
  recordTick(store, after(10));
  recordStartupGap(store, after(500));
  assert.equal(store.list("gaps").length, 1);
  assert.equal(store.list("gaps")[0].start, after(10).toISOString());
  recordStartupGap(store, after(510));
  assert.equal(store.list("gaps").length, 1);
  store.put("gaps", {
    ...entity(),
    start: after(600).toISOString(),
    reason: "Deliberate snapshot downtime",
  });
  recordStartupGap(store, after(2000));
  assert.equal(store.list("gaps").length, 2);
  assert.equal(store.list("gaps")[1].end, after(2000).toISOString());
  store.close();
});

test("laptop sleep records an observation gap without restarting the application", () => {
  const store = setup();
  recordTick(store, initial);
  recordTick(store, after(30));
  recordTick(store, after(7200));
  assert.equal(store.list("gaps").length, 1);
  assert.equal(store.list("gaps")[0].start, after(30).toISOString());
  assert.equal(store.list("gaps")[0].end, after(7200).toISOString());
  recordTick(store, after(7230));
  recordStartupGap(store, after(7240));
  assert.equal(store.list("gaps").length, 1);
  store.close();
});
