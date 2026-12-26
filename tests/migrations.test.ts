import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import {
  baseline,
  dataVersion,
  migrate,
  migrations,
} from "../server/migrations.ts";
import { createApp } from "../server/app.ts";
import {
  localOwnerCookie,
  localOwnerKey,
  type Config,
} from "../server/auth.ts";

test("a new database starts at the code's version, with nothing to back up", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-migrate-"));
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  assert.deepEqual(migrate(store, path), {
    from: 0,
    to: baseline + migrations.length,
  });
  assert.equal(dataVersion(store), baseline + migrations.length);
  assert.ok(!existsSync(`${path}.pre-v0`));
  store.close();
});

test("automation migration copies the selected provider default without changing existing work", () => {
  const provider = "claude" as const;
  using dir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-automation-migrate-"),
  );
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  migrate(store, path, [], baseline);
  const domain = new Domain(store);
  const project = domain.createProject("owner", "Existing project");
  const selected = {
    harness: provider,
    model: "chosen-model",
    effort: "medium" as const,
  };
  const settings = store.require("settings", "settings");
  // Simulate the settings JSON before this field existed.
  const legacy: any = {
    ...settings,
    defaultProvider: provider,
    providers: { ...settings.providers, [provider]: selected },
  };
  delete legacy.automation;
  store.put("settings", legacy);
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Existing work",
    requestId: "existing",
  });
  const automation = store.put("automations", {
    ...entity(),
    ownerId: "owner",
    projectId: project.id,
    name: "Existing automation",
    enabled: true,
    trigger: { kind: "ops.check_down" },
    action: { prompt: "Inspect", mode: "build", model: selected },
    grant: "build",
    limits: { concurrent: 1, perDay: 5, maxDepth: 1 },
  });
  const run = store.put("runs", {
    ...entity(),
    ownerId: "owner",
    projectId: project.id,
    automationId: automation.id,
    sessionId: session.id,
    status: "started",
    signal: {
      kind: "manual.run",
      ownerId: "owner",
      dedupeKey: "old-run",
      facts: { automationId: automation.id },
    },
  });
  migrate(store, path);
  assert.deepEqual(store.require("settings", "settings").automation, selected);
  assert.deepEqual(store.require("automations", automation.id), automation);
  assert.deepEqual(store.require("sessions", session.id), session);
  assert.deepEqual(store.require("runs", run.id), run);
  assert.ok(existsSync(`${path}.pre-v${baseline}`));
  const saved = store.require("settings", "settings");
  assert.deepEqual(migrate(store, path), {
    from: baseline + migrations.length,
    to: baseline + migrations.length,
  });
  assert.deepEqual(store.require("settings", "settings"), saved);
  store.close();
});

test("automation migration preserves an existing independent choice", () => {
  const store = new Store();
  migrate(store, undefined, [], baseline);
  new Domain(store);
  const before = store.require("settings", "settings");
  const automation = {
    harness: "claude" as const,
    model: "independent",
    effort: "max" as const,
  };
  store.put("settings", { ...before, automation });
  migrate(store);
  assert.deepEqual(
    store.require("settings", "settings").automation,
    automation,
  );
  store.close();
});

test("data older than the baseline is refused, unchanged", () => {
  const store = new Store();
  new Domain(store);
  store.db.exec(`PRAGMA user_version=${baseline - 1}`);
  assert.throws(
    () => migrate(store),
    new RegExp(`older than this code migrates \\(version ${baseline}\\)`),
  );
  assert.equal(dataVersion(store), baseline - 1);
  store.close();
});

test("migrations run forward once, each atomically, after keeping a copy of the data", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-migrate-"));
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  // A brand-new database starts at the baseline and needs no backup.
  assert.deepEqual(migrate(store, path, [], 5), { from: 0, to: 5 });
  new Domain(store);
  const ran: number[] = [];
  const steps = [
    () => ran.push(1),
    (s: Store) => {
      ran.push(2);
      s.put("meta", { ...entity("migrated"), value: "x" });
    },
    () => {
      ran.push(3);
      throw new Error("step three failed");
    },
  ];
  assert.throws(() => migrate(store, path, steps, 5), /step three failed/);
  assert.deepEqual(ran, [1, 2, 3]);
  // Completed steps stay recorded; the failed step left nothing behind.
  assert.equal(dataVersion(store), 7);
  assert.ok(store.get("meta", "migrated"));
  assert.ok(existsSync(`${path}.pre-v5`));
  ran.length = 0;
  steps[2] = () => ran.push(3);
  assert.deepEqual(migrate(store, path, steps, 5), { from: 7, to: 8 });
  assert.deepEqual(ran, [3]);
  assert.ok(existsSync(`${path}.pre-v7`));
  assert.deepEqual(migrate(store, path, steps, 5), { from: 8, to: 8 });
  // Data from newer code is refused rather than guessed at.
  assert.throws(
    () => migrate(store, path, steps.slice(0, 2), 5),
    /newer than this code/,
  );
  store.close();
});

const owner = "local-owner";
/** The owner's API over a store, as the browser calls it. */
function ownerApi(store: Store) {
  const config: Config = {
    origin: "http://localhost:3080",
    previewOrigin: "http://preview.localhost:3080",
    devAuth: true,
    workerToken: "worker-test-secret",
    dataDir: "/tmp/test",
  };
  const app = createApp(store, config, {
    async call() {
      return { ok: true };
    },
  });
  const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
  return async (path: string, method = "GET") => {
    const r = await app.request(config.origin + path, {
      method,
      headers: { origin: config.origin, cookie },
    });
    return { status: r.status, body: await r.json() };
  };
}

test("an undo recorded for an action this code no longer has is refused", async () => {
  const store = new Store();
  const domain = new Domain(store);
  const ws = domain.createSession(owner, {
    projectId: domain.workspace(owner).id,
    prompt: "Tidy up",
    requestId: "ws",
  });
  store.put("actions", {
    ...entity("gone"),
    projectId: ws.projectId,
    sessionId: ws.id,
    executionId: "turn",
    action: "retired_action",
    title: "Did something retired",
    target: {},
    undo: { action: "retired_inverse", input: {} },
  });
  const undone = await ownerApi(store)("/api/actions/gone/undo", "POST");
  assert.equal(undone.status, 409);
  assert.match(undone.body.error, /can't be undone/);
  assert.equal(store.require("actions", "gone").undoneAt, undefined);
  store.close();
});

test("migration 18 turns repositories into sources and repositoryId into sourceId, keeping ids", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-sources-"));
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  migrate(store, path, migrations.slice(0, 1), baseline);
  assert.equal(dataVersion(store), 17);
  new Domain(store);
  const at = "2026-11-01T00:00:00.000Z";
  // Records as version 17 stored them, written as raw JSON.
  const put = (kind: string, value: Record<string, unknown>) =>
    store.db
      .prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?)")
      .run(
        kind,
        value.id as string,
        JSON.stringify({ createdAt: at, updatedAt: at, ...value }),
      );
  const repository = {
    id: "repo",
    remote: "https://github.com/acme/shop",
    name: "acme/shop",
    defaultBranch: "trunk",
  };
  put("projects", {
    id: "shop",
    ownerId: owner,
    name: "Shop",
    instructions: "",
    documents: [],
    repositories: [repository],
    definition: {},
    lastInteractionAt: at,
  });
  const chosen = { harness: "codex", model: "m", effort: "high" };
  put("sessions", {
    id: "s1",
    projectId: "shop",
    repositoryId: "repo",
    model: chosen,
  });
  put("sessions", { id: "s2", projectId: "shop", model: chosen });
  put("environments", {
    id: "s1",
    upstream: { repositoryId: "repo", branch: "trunk", status: "current" },
  });
  put("resources", {
    id: "r1",
    pendingSession: { requestId: "x", repositoryId: "repo" },
  });
  const read = {
    projectId: "shop",
    repositoryId: "repo",
    remote: repository.remote,
  };
  put("operations", {
    id: "o1",
    kind: "repository-read",
    input: { ...read, ref: { kind: "default" } },
    result: { ...read, commitSha: "a".repeat(40) },
  });
  put("operations", { id: "o2", kind: "prepare", input: { repositoryId: 1 } });
  put("proposals", {
    id: "p1",
    action: "create_project",
    input: {
      name: "New",
      repositories: [{ id: "n", name: "a/b", remote: "x" }],
    },
  });
  put("proposals", {
    id: "p2",
    action: "create_session",
    input: { projectId: "shop", repositoryId: "repo", prompt: "Go" },
  });
  put("actions", {
    id: "a1",
    action: "update_project",
    undo: {
      action: "update_project",
      input: { projectId: "shop", repositories: [] },
    },
    applied: { kind: "project", id: "shop", fields: { repositories: [] } },
  });
  const settings = store.require("settings", "settings");
  migrate(store, path, migrations.slice(0, 2));
  assert.equal(dataVersion(store), 18);
  assert.ok(existsSync(`${path}.pre-v17`));
  const raw = (kind: string, id: string) =>
    JSON.parse(
      (
        store.db
          .prepare("SELECT data FROM records WHERE kind=? AND id=?")
          .get(kind, id) as { data: string }
      ).data,
    );
  const p = raw("projects", "shop");
  assert.equal(p.repositories, undefined);
  assert.deepEqual(p.sources, [
    {
      id: "repo",
      name: "acme/shop",
      profile: "git_source",
      remote: "https://github.com/acme/shop",
      defaultBranch: "trunk",
    },
  ]);
  // Renaming changes nothing that happened.
  assert.equal(p.updatedAt, at);
  assert.deepEqual(raw("sessions", "s1"), {
    createdAt: at,
    updatedAt: at,
    id: "s1",
    projectId: "shop",
    sourceId: "repo",
    model: chosen,
  });
  assert.equal(raw("sessions", "s2").sourceId, undefined);
  assert.deepEqual(raw("environments", "s1").upstream, {
    branch: "trunk",
    status: "current",
    sourceId: "repo",
  });
  assert.deepEqual(raw("resources", "r1").pendingSession, {
    requestId: "x",
    sourceId: "repo",
  });
  const op = raw("operations", "o1");
  assert.equal(op.input.sourceId, "repo");
  assert.equal(op.result.sourceId, "repo");
  assert.equal(op.input.repositoryId, undefined);
  // Only repository reads name a source.
  assert.deepEqual(raw("operations", "o2").input, { repositoryId: 1 });
  assert.deepEqual(raw("proposals", "p1").input.sources, [
    { id: "n", name: "a/b", remote: "x" },
  ]);
  assert.equal(raw("proposals", "p2").input.sourceId, "repo");
  const action = raw("actions", "a1");
  assert.deepEqual(action.undo.input, { projectId: "shop", sources: [] });
  assert.deepEqual(action.applied.fields, { sources: [] });
  assert.deepEqual(store.require("settings", "settings"), settings);
  // The migrated project works as one this code made: its one source is the
  // session's, and merges target the branch it learned.
  const domain = new Domain(store);
  const session = domain.createSession(owner, {
    projectId: "shop",
    prompt: "Continue",
    requestId: "after-migration",
  });
  assert.equal(session.sourceId, "repo");
  store.close();
});

test("review model migration snapshots Settings review onto existing project sessions only", () => {
  using dir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-review-model-migrate-"),
  );
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  const owner = "local-owner";
  migrate(store, path, migrations.slice(0, 3));
  const domain = new Domain(store);
  const project = domain.createProject(owner, "Garden");
  const workspace = domain.workspace(owner);
  const review = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "high" as const,
  };
  const custom = {
    harness: "codex" as const,
    model: "gpt-5.4",
    effort: "medium" as const,
  };
  store.put("settings", {
    ...store.require("settings", "settings"),
    review,
  });
  const at = "2026-01-01T00:00:00.000Z";
  const putRaw = (id: string, value: Record<string, unknown>) =>
    store.db
      .prepare(
        "INSERT OR REPLACE INTO records(kind,id,data) VALUES ('sessions',?,?)",
      )
      .run(id, JSON.stringify({ createdAt: at, updatedAt: at, id, ...value }));
  putRaw("legacy", {
    ownerId: owner,
    projectId: project.id,
    title: "Legacy",
    status: "idle",
    model: custom,
    readOnly: false,
    writer: null,
    lastInteractionAt: at,
    panelRevision: 0,
    contextDocumentIds: [],
  });
  putRaw("kept", {
    ownerId: owner,
    projectId: project.id,
    title: "Kept",
    status: "idle",
    model: custom,
    reviewModel: custom,
    readOnly: false,
    writer: null,
    lastInteractionAt: at,
    panelRevision: 0,
    contextDocumentIds: [],
  });
  putRaw("ws", {
    ownerId: owner,
    projectId: workspace.id,
    title: "Workspace",
    status: "idle",
    model: custom,
    readOnly: false,
    writer: null,
    lastInteractionAt: at,
    panelRevision: 0,
    contextDocumentIds: [],
  });

  migrate(store, path);

  const raw = (id: string) =>
    JSON.parse(
      (
        store.db
          .prepare("SELECT data FROM records WHERE kind='sessions' AND id=?")
          .get(id) as { data: string }
      ).data,
    );
  assert.deepEqual(raw("legacy").reviewModel, review);
  assert.equal(raw("legacy").updatedAt, at);
  assert.deepEqual(raw("kept").reviewModel, custom);
  assert.equal(raw("ws").reviewModel, undefined);
  store.close();
});
