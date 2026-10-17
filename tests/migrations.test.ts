import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { dataVersion, migrate, migrations } from "../server/migrations.ts";
test("settings saved before a default provider existed start new sessions with Codex", () => {
  const store = new Store();
  new Domain(store);
  const { defaultProvider, ...legacy } = store.require("settings", "settings");
  store.put("settings", legacy as any);
  migrate(store);
  assert.deepEqual(
    new Domain(store).defaultModel(),
    store.require("settings", "settings").providers.codex,
  );
  assert.equal(store.require("settings", "settings").defaultProvider, "codex");
  assert.equal(dataVersion(store), migrations.length);
  store.close();
});
test("migrations run forward once, each atomically, after keeping a copy of the data", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-migrate-"));
  const path = resolve(root, "workbench.sqlite");
  try {
    const store = new Store(path);
    // A brand-new database needs no backup.
    assert.deepEqual(migrate(store, path, []), { from: 0, to: 0 });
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
    assert.throws(() => migrate(store, path, steps), /step three failed/);
    assert.deepEqual(ran, [1, 2, 3]);
    // Completed steps stay recorded; the failed step left nothing behind.
    assert.equal(dataVersion(store), 2);
    assert.ok(store.get("meta", "migrated"));
    assert.ok(existsSync(`${path}.pre-v0`));
    ran.length = 0;
    steps[2] = () => ran.push(3);
    assert.deepEqual(migrate(store, path, steps), { from: 2, to: 3 });
    assert.deepEqual(ran, [3]);
    assert.ok(existsSync(`${path}.pre-v2`));
    assert.deepEqual(migrate(store, path, steps), { from: 3, to: 3 });
    // Data from newer code is refused rather than guessed at.
    assert.throws(
      () => migrate(store, path, steps.slice(0, 2)),
      /newer than this code/,
    );
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preview-readiness migration preserves existing environment status, definitions and data", () => {
  const store = new Store();
  const domain = new Domain(store);
  const project = domain.createProject("owner", "Project");
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Start",
    requestId: "migration",
  });
  const before = store.require("environments", session.id);
  store.put("environments", {
    ...before,
    status: "ready",
    services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
  });
  migrate(store);
  const migrated = store.require("environments", session.id);
  assert.equal(migrated.preview?.status, "ready");
  assert.equal(migrated.status, "ready");
  assert.deepEqual(migrated.definition, before.definition);
  assert.equal(migrated.generation, before.generation);
  assert.equal(store.require("projects", project.id).id, project.id);
  assert.equal(dataVersion(store), migrations.length);
  store.close();
});
test("projects missing their document or repository lists get empty ones", () => {
  const store = new Store();
  const domain = new Domain(store);
  const project = domain.createProject("owner", "Stockholm philosophy");
  const repositories = [
    { id: "r", name: "a/b", remote: "https://github.com/a/b" },
  ];
  const { documents, ...broken } = { ...project, repositories };
  store.put("projects", broken as any);
  const intact = domain.createProject("owner", "Intact");
  migrate(store);
  const repaired = store.require("projects", project.id);
  assert.deepEqual(repaired.documents, []);
  assert.deepEqual(repaired.repositories, repositories);
  assert.deepEqual(store.require("projects", intact.id), intact);
  store.close();
});

test("projects with a customized definition count as settled by the owner", () => {
  const store = new Store();
  const domain = new Domain(store);
  const untouched = domain.createProject("owner", "Untouched");
  const customized = domain.createProject("owner", "Customized");
  store.put("projects", {
    ...customized,
    definition: { ...customized.definition, start: "npm run dev" },
  });
  const reordered = domain.createProject("owner", "Reordered");
  const { version, ...rest } = reordered.definition;
  store.put("projects", {
    ...reordered,
    definition: { ...rest, version } as typeof reordered.definition,
  });
  const workspace = domain.workspace("owner");
  migrate(store);
  assert.equal(store.require("projects", untouched.id).tuned, undefined);
  assert.equal(store.require("projects", reordered.id).tuned, undefined);
  assert.equal(store.require("projects", customized.id).tuned?.by, "owner");
  assert.equal(store.require("projects", workspace.id).tuned, undefined);
  assert.equal(dataVersion(store), migrations.length);
  store.close();
});

test("artifact migration retains exact versions and groups only historical session, kind and title matches", () => {
  const store = new Store();
  // More than one migration batch; records model the schema before artifactId.
  const legacy = (
    id: string,
    kind: string,
    name: string,
    version = 1,
    sessionId = "session",
  ) =>
    ({
      ...entity(id),
      projectId: "project",
      sessionId,
      kind,
      name,
      version,
      content: `Original ${id}`,
      mime: "text/markdown",
      executionId: "original-turn",
      ...(id === "v1" && { appliedAt: "2026-01-01" }),
    }) as any;
  store.put("artifacts", legacy("v1", "plan", "Plan"));
  for (let i = 0; i < 505; i++)
    store.put("artifacts", legacy(`check-${i}`, "test", "npm test", i + 1));
  store.put("artifacts", legacy("v2", "plan", "Plan", 2));
  store.put("artifacts", legacy("separate", "plan", "Extended plan"));
  store.put("artifacts", legacy("other-kind", "document", "Plan"));
  store.put(
    "artifacts",
    legacy("other-session", "plan", "Plan", 1, "elsewhere"),
  );
  for (const id of ["attachment-1", "attachment-2"])
    store.put("artifacts", legacy(id, "attachment", "file.png"));
  const before = store.list("artifacts", { limit: 1000 });
  store.db.exec(`PRAGMA user_version=${migrations.length - 1}`);
  migrate(store);
  for (const original of before) {
    const { artifactId, stream, ...after } = store.require(
      "artifacts",
      original.id,
    );
    assert.ok(artifactId);
    assert.deepEqual(after, original);
  }
  assert.equal(store.require("artifacts", "v2").artifactId, "v1");
  for (const id of [
    "separate",
    "other-kind",
    "other-session",
    "attachment-1",
    "attachment-2",
  ])
    assert.equal(store.require("artifacts", id).artifactId, id);
  assert.equal(
    store.latestArtifactStream("session", "test:npm test")?.version,
    505,
  );
  assert.equal(store.latestArtifactVersion("session", "v1")?.id, "v2");
  assert.equal(
    store.latestArtifacts("session").filter((a) => a.kind === "plan").length,
    2,
  );
  migrate(store);
  assert.equal(store.require("artifacts", "v2").artifactId, "v1");
  store.close();
});
