// Long-lived installations: every sweep sees the whole history, every "latest"
// read sees the newest record, and events stay small and expire.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Store, entity, eventRetentionMs } from "../server/store.ts";
import { Domain, replyLimit } from "../server/domain.ts";
import { migrate, migrations } from "../server/migrations.ts";
import { previewDoors } from "../server/preview.ts";
import { compactIfWorthwhile, vacuumPolicy } from "../server/recovery.ts";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { Config } from "../server/auth.ts";
import type { Delivery, Environment } from "../shared/types.ts";

const model = {
  harness: "codex" as const,
  model: "test-model",
  effort: "high" as const,
};
function setup() {
  const store = new Store(),
    domain = new Domain(store),
    project = domain.createProject("local-owner", "History");
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: { codex: model, claude: { ...model, harness: "claude" } },
    review: model,
  });
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Keep going",
    requestId: "initial",
    model,
  });
  return { store, domain, project, session };
}
/** Copies of the session's environment, as if many sessions came before. */
function seedEnvironments(store: Store, base: Environment, count: number) {
  store.transaction(() => {
    for (let i = 0; i < count; i++) {
      const id = crypto.randomUUID();
      store.put("environments", { ...base, ...entity(id), sessionId: id });
    }
  });
}
function delivery(
  store: Store,
  sessionId: string,
  projectId: string,
  patch: Partial<Delivery>,
) {
  return store.put("deliveries", {
    ...entity(),
    projectId,
    sessionId,
    requestedBy: "local-owner",
    status: "merged",
    findings: [],
    repairs: 0,
    maxRepairs: 1,
    ...patch,
  } as Delivery);
}
const pause = () => new Promise((done) => setTimeout(done, 5));

test("internal sweeps read every record while owner reads stay paged", () => {
  const { store, session, project } = setup();
  seedEnvironments(store, store.require("environments", session.id), 600);
  assert.equal(store.list("environments").length, 100);
  assert.equal(store.list("environments", { limit: 10_000 }).length, 500);
  assert.equal(store.all("environments").length, 601);
  assert.equal(
    store.all("environments", { projectId: project.id }).length,
    601,
  );
  delivery(store, session.id, project.id, { status: "draft" });
  delivery(store, session.id, project.id, { status: "checks" });
  delivery(store, session.id, project.id, {
    status: "merged",
    descriptionUpdateRequested: true,
  });
  assert.equal(
    store.all("deliveries", { status: ["draft", "checks"] }).length,
    2,
  );
  assert.equal(
    store.all("deliveries", { flag: "descriptionUpdateRequested" }).length,
    1,
  );
  assert.throws(() => store.all("deliveries", { flag: "x') OR (1" }));
  store.close();
});

test("the worker still finds deliveries to publish after hundreds have finished", () => {
  const { store, domain, session, project } = setup();
  store.transaction(() => {
    for (let i = 0; i < 600; i++) delivery(store, session.id, project.id, {});
  });
  const ready = delivery(store, session.id, project.id, { status: "ready" });
  const description = delivery(store, session.id, project.id, {
    status: "merged",
    descriptionUpdateRequested: true,
  });
  assert.deepEqual(
    domain
      .deliveryTargets()
      .map((t) => t.delivery.id)
      .sort(),
    [ready.id, description.id].sort(),
  );
  store.close();
});

test("a long session's view ends with its newest checkpoint and delivery", () => {
  const { store, domain, session, project } = setup();
  store.transaction(() => {
    for (let i = 0; i < 600; i++)
      store.put("checkpoints", {
        ...entity(),
        projectId: project.id,
        sessionId: session.id,
        revision: String(i).padStart(40, "0"),
        label: `Checkpoint ${i}`,
      });
    for (let i = 0; i < 600; i++) delivery(store, session.id, project.id, {});
  });
  const open = delivery(store, session.id, project.id, { status: "draft" });
  const view = domain.view(session.id, "local-owner");
  assert.equal(view.checkpoints.length, 500);
  assert.equal(view.checkpoints.at(-1)!.label, "Checkpoint 599");
  assert.equal(view.checkpoints[0].label, "Checkpoint 100");
  assert.equal(view.delivery?.id, open.id);
  assert.equal(domain.openDelivery(session.id)?.id, open.id);
  store.close();
});

test("an authentication failure counts until a later success on its provider, however many runs came before", async () => {
  const { store, project, session } = setup();
  const other = store.put("projects", {
    ...store.require("projects", project.id),
    ...entity(),
    ownerId: "someone-else",
  });
  const run = (
    status: "succeeded" | "failed",
    harness: "codex" | "claude",
    error?: string,
    projectId = project.id,
  ) =>
    store.put("executions", {
      ...entity(),
      projectId,
      sessionId: session.id,
      kind: "turn",
      harness,
      status,
      error,
    } as any);
  // Failures a later success superseded, then more successes than a page.
  store.transaction(() => {
    for (let i = 0; i < 600; i++) run("failed", "codex", "401 Unauthorized");
  });
  await pause();
  store.transaction(() => {
    for (let i = 0; i < 600; i++) run("succeeded", "codex");
  });
  await pause();
  const auth = ["%unauthoriz%", "%authenticat%"];
  run("failed", "codex", "401 Unauthorized: token expired");
  run("failed", "claude", "authentication failed", other.id);
  assert.deepEqual(store.providersFailingSince("local-owner", auth), ["codex"]);
  // Unrelated failures afterwards, however many, never hide it.
  store.transaction(() => {
    for (let i = 0; i < 600; i++) run("failed", "codex", "Build failed");
  });
  assert.deepEqual(store.providersFailingSince("local-owner", auth), ["codex"]);
  await pause();
  run("succeeded", "codex");
  assert.deepEqual(store.providersFailingSince("local-owner", auth), []);
  store.close();
});

test("the preview door opens for the newest of many sessions", async () => {
  const { store, session } = setup();
  const base = store.require("environments", session.id);
  seedEnvironments(store, base, 150);
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((done) => probe.close(done));
  const id = crypto.randomUUID();
  store.put("environments", {
    ...base,
    ...entity(id),
    sessionId: id,
    status: "ready",
    services: [
      {
        port: 5173,
        target: "http://127.0.0.1:1",
        url: `http://s-${id}.localhost:${port}`,
      },
    ],
  });
  const config: Config = {
    origin: "http://localhost:3080",
    previewOrigin: "http://preview.localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const doors = previewDoors(store, config);
  try {
    doors.reconcile();
    await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(doors.ports(), [port]);
  } finally {
    doors.close();
    store.close();
  }
});

test("events name what changed without copying prompts, replies or project content", () => {
  const { store, domain, session } = setup();
  domain.message(session.id, "local-owner", {
    content: "private-prompt",
    attachments: [],
    requestId: "private",
  });
  const job = domain.claim()!;
  domain.heartbeat(
    job.execution.id,
    job.execution.leaseToken!,
    "Writing",
    "private-reply",
  );
  domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "private-reply finished",
    revision: "a".repeat(40),
  });
  const events = store.events(0, 500);
  const text = JSON.stringify(events);
  for (const secret of ["private-prompt", "private-reply", "Keep going"])
    assert.ok(!text.includes(secret), secret);
  assert.ok(!text.includes("leaseToken"));
  const created = events.find((e) => e.type === "message.created")!;
  assert.deepEqual(Object.keys(created.data as object), ["id"]);
  const progress = events.find((e) => e.type === "execution.progress")!;
  assert.deepEqual(progress.data, {
    id: job.execution.id,
    progress: "Writing",
    replyLength: "private-reply".length,
  });
  assert.equal(progress.sessionId, session.id);
  store.close();
});

test("expired events are removed in batches, keeping the newest and the cursor", () => {
  const { store } = setup();
  const old = new Date(Date.now() - eventRetentionMs - 60_000).toISOString();
  store.transaction(() => {
    for (let i = 0; i < 25; i++) store.event("test.old", { id: String(i) });
  });
  store.db.prepare("UPDATE events SET created_at=?").run(old);
  const latest = store.cursor();
  const cutoff = new Date(Date.now() - eventRetentionMs).toISOString();
  // Every event is expired, so all but the newest go, a few at a time.
  const before = store.events(0, 500).length;
  assert.ok(before > 25);
  assert.equal(store.pruneEvents(cutoff, 4), before - 1);
  assert.deepEqual(
    store.events(0, 500).map((e) => e.cursor),
    [latest],
  );
  // Even with no events left, the cursor never goes back.
  store.db.prepare("DELETE FROM events").run();
  assert.equal(store.cursor(), latest);
  store.event("test.new", { id: "new" });
  assert.equal(store.cursor(), latest + 1);
  // A reader resuming from a removed cursor gets what came after it.
  assert.deepEqual(
    store.events(1, 500).map((e) => e.type),
    ["test.new"],
  );
  store.close();
});

test("a running turn's reply streams as the part a reader lacks", () => {
  const { store, domain, session } = setup();
  const job = domain.claim()!,
    id = job.execution.id,
    token = job.execution.leaseToken!;
  const reply = () => store.require("messages", `reply-${id}`);
  domain.heartbeat(id, token, "Writing", "Hello");
  // A reader holding nothing gets the whole reply.
  let live = domain.live(session.id, "local-owner", id, 0);
  assert.equal(live.reply?.message.content, "Hello");
  assert.equal(live.reply?.reset, true);
  assert.equal(live.execution.progress, "Writing");
  assert.ok(!("turn" in live.execution) && !("leaseToken" in live.execution));
  const first = reply().replyGeneration!;
  domain.heartbeat(id, token, "Writing", "Hello, world");
  assert.equal(reply().replyGeneration, first);
  live = domain.live(session.id, "local-owner", id, 5, first);
  assert.deepEqual(
    [live.reply?.reset, live.reply?.message.content],
    [false, ", world"],
  );
  // A reader ahead of the stored reply gets all of it.
  live = domain.live(session.id, "local-owner", id, 50, first);
  assert.deepEqual(
    [live.reply?.reset, live.reply?.message.content],
    [true, "Hello, world"],
  );
  // The agent replaced its reply with a longer one: a reader holding the
  // earlier text gets the new one whole, never the earlier text plus a tail.
  domain.heartbeat(id, token, "Writing", "Checking files.");
  const checking = reply().replyGeneration!;
  assert.notEqual(checking, first);
  domain.heartbeat(id, token, "Writing", "Inspecting files and the results.");
  const inspecting = reply().replyGeneration!;
  assert.notEqual(inspecting, checking);
  live = domain.live(session.id, "local-owner", id, 15, checking);
  assert.deepEqual(
    [live.reply?.reset, live.reply?.message.content],
    [true, "Inspecting files and the results."],
  );
  assert.equal(live.reply?.message.replyGeneration, inspecting);
  // Past the limit the reply loses its start, which is a replacement too.
  domain.heartbeat(id, token, "Writing", "x".repeat(replyLimit + 10));
  const capped = reply().replyGeneration!;
  assert.notEqual(capped, inspecting);
  domain.heartbeat(id, token, "Writing", "x".repeat(replyLimit) + "y");
  assert.notEqual(reply().replyGeneration, capped);
  live = domain.live(session.id, "local-owner", id, replyLimit, capped);
  assert.equal(live.reply?.reset, true);
  assert.equal(live.reply?.message.content.length, replyLimit);
  assert.ok(live.reply?.message.content.endsWith("y"));
  // The finished reply that differs from what streamed is a replacement.
  const streamed = reply().replyGeneration!;
  domain.complete(id, token, {
    status: "succeeded",
    output: "Done.",
    revision: "a".repeat(40),
  });
  assert.notEqual(reply().replyGeneration, streamed);
  assert.throws(
    () => domain.live(session.id, "someone-else", id, 0),
    /not found/i,
  );
  const view = domain.view(session.id, "local-owner");
  assert.ok(view.executions.every((e) => !("turn" in e)));
  store.close();
});

test("the event migration keeps recent events as notifications and drops expired ones", () => {
  const store = new Store();
  new Domain(store);
  migrate(store, undefined, migrations.slice(0, 6));
  const insert = store.db.prepare(
    "INSERT INTO events(project_id,session_id,type,data,created_at) VALUES(?,?,?,?,?)",
  );
  const old = new Date(Date.now() - eventRetentionMs - 60_000).toISOString();
  insert.run(
    "p",
    "s",
    "message.created",
    JSON.stringify({ id: "m1", content: "expired" }),
    old,
  );
  insert.run(
    "p",
    "s",
    "message.created",
    JSON.stringify({ id: "m2", content: "private-prompt", role: "user" }),
    new Date().toISOString(),
  );
  insert.run(
    null,
    null,
    "github.connection.updated",
    JSON.stringify({ status: "awaiting_authorization", userCode: "ABCD-1234" }),
    new Date().toISOString(),
  );
  migrate(store);
  const events = store.events(0, 500);
  const text = JSON.stringify(events);
  for (const gone of ["expired", "private-prompt", "ABCD-1234"])
    assert.ok(!text.includes(gone), gone);
  assert.deepEqual(
    events.slice(-2).map((e) => e.data),
    [{ id: "m2" }, { status: "awaiting_authorization" }],
  );
  store.close();
});

test("the database is compacted only when much of it is free, at most weekly and never during a turn", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-vacuum-"));
  const path = resolve(root, "workbench.sqlite");
  const store = new Store(path);
  const policy = { ...vacuumPolicy, minFreeBytes: 1_000_000 };
  const log = console.log;
  console.log = () => {};
  try {
    const domain = new Domain(store),
      project = domain.createProject("local-owner", "Compaction");
    const fill = (count: number) =>
      store.transaction(() => {
        for (let i = 0; i < count; i++)
          store.put("meta", {
            ...entity(`filler-${i}`),
            value: "x".repeat(10_000),
          });
      });
    const empty = (count: number) =>
      store.transaction(() => {
        for (let i = 0; i < count; i++) store.remove("meta", `filler-${i}`);
      });
    // Too little free space: nothing to win.
    fill(400);
    empty(50);
    assert.equal(compactIfWorthwhile(store, policy), false);
    empty(400);
    const before = store.space();
    assert.ok(before.free > before.total * 0.25);
    // A running turn holds it off.
    const running = store.put("executions", {
      ...entity(),
      projectId: project.id,
      sessionId: "s",
      kind: "turn",
      harness: "codex",
      status: "running",
    } as any);
    assert.equal(compactIfWorthwhile(store, policy), false);
    store.put("executions", { ...running, status: "succeeded" });
    assert.equal(compactIfWorthwhile(store, policy), true);
    const after = store.space();
    assert.equal(after.free, 0);
    assert.ok(after.total < before.total / 2);
    assert.ok(statSync(path).size < before.total / 2);
    // Freed again within the week: it waits.
    fill(400);
    empty(400);
    assert.equal(compactIfWorthwhile(store, policy), false);
    const nextWeek = Date.now() + vacuumPolicy.intervalMs + 1;
    assert.equal(compactIfWorthwhile(store, policy, nextWeek), true);
    // Inside a transaction it refuses rather than fail halfway.
    assert.throws(
      () => store.transaction(() => store.vacuum()),
      /outside a transaction/,
    );
  } finally {
    console.log = log;
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
