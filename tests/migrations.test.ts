import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { dataVersion, migrate, migrations } from "../server/migrations.ts";
import { definitionHash } from "../server/follow-machine.ts";
import { createApp } from "../server/app.ts";
import {
  localOwnerCookie,
  localOwnerKey,
  type Config,
} from "../server/auth.ts";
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
  store.db.exec("PRAGMA user_version=4");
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
test("data from the removed skill library upgrades: its records go, old actions and proposals stay readable", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-remove-library-"));
  const path = resolve(root, "workbench.sqlite");
  const store = new Store(path);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const domain = new Domain(store);
  migrate(store, undefined, migrations.slice(0, 8));
  const project = domain.createProject(owner, "Garden");
  const target = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Plan the beds",
    requestId: "target",
  });
  const ws = domain.createSession(owner, {
    projectId: domain.workspace(owner).id,
    prompt: "Tidy up",
    requestId: "ws",
  });
  // What the skill library's code (data version 8) left behind.
  const raw = (kind: string, value: object) =>
    store.db
      .prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?)")
      .run(kind, (value as { id: string }).id, JSON.stringify(value));
  const put = (kind: string, value: object) =>
    store.db
      .prepare("UPDATE records SET data=? WHERE kind=? AND id=?")
      .run(JSON.stringify(value), kind, (value as { id: string }).id);
  raw("skills", {
    ...entity("skill-1"),
    ownerId: owner,
    name: "pdf-forms",
    content: "Fill PDF forms",
    files: [{ path: "forms.md", content: "Fields" }],
    version: 2,
  });
  for (const version of [1, 2])
    raw("skillRevisions", {
      ...entity(`skill-1-v${version}`),
      ownerId: owner,
      skillId: "skill-1",
      name: "pdf-forms",
      content: "Fill PDF forms",
      version,
    });
  const renamed = { ...target, title: "Beds", activeSkillIds: ["skill-1"] };
  put("sessions", renamed);
  // Session creation replies were cached for idempotent retries, too.
  store.db
    .prepare("UPDATE requests SET result=? WHERE scope=? AND key=?")
    .run(JSON.stringify(renamed), `new-session:${owner}`, "target");
  put("sessions", { ...ws, activeSkillIds: [] });
  store.event("skill.created", { id: "skill-1", version: 1 });
  store.event("session.updated", { id: target.id }, project.id, target.id);
  const action = <T extends object>(id: string, value: T) => ({
    ...entity(id),
    projectId: ws.projectId,
    sessionId: ws.id,
    executionId: "turn",
    target: {},
    ...value,
  });
  const actions = [
    action("created", {
      action: "create_skill",
      title: "Created skill /pdf-forms",
      undo: { action: "delete_skill", input: { skillId: "skill-1" } },
      applied: { kind: "skill", id: "skill-1", fields: { version: 1 } },
    }),
    action("updated", {
      action: "update_skill",
      title: "Updated content of skill /pdf-forms",
      undo: {
        action: "update_skill",
        input: { skillId: "skill-1", content: "Old" },
      },
      applied: {
        kind: "skill",
        id: "skill-1",
        fields: { content: "Fill PDF forms" },
      },
    }),
    action("deleted", {
      action: "delete_skill",
      title: "Deleted skill /other",
      undo: {
        action: "create_skill",
        input: { name: "other", content: "Other" },
      },
    }),
    action("turned-on", {
      action: "update_session",
      title: "Changed skills of session “Beds”",
      undo: {
        action: "update_session",
        input: { sessionId: target.id, activeSkillIds: [] },
      },
      applied: {
        kind: "session",
        id: target.id,
        fields: { activeSkillIds: ["skill-1"] },
      },
    }),
    action("renamed", {
      action: "update_session",
      title: "Changed title, skills of session “Beds”",
      undo: {
        action: "update_session",
        input: {
          sessionId: target.id,
          title: "Plan the beds",
          activeSkillIds: [],
        },
      },
      applied: {
        kind: "session",
        id: target.id,
        fields: { title: "Beds", activeSkillIds: ["skill-1"] },
      },
    }),
    action("unrelated", {
      action: "archive_project",
      title: "Archived project “Garden”",
      undo: { action: "restore_project", input: { projectId: project.id } },
    }),
  ];
  for (const a of actions) raw("actions", a);
  const proposal = {
    ...entity("proposal"),
    artifactId: "proposal",
    projectId: project.id,
    sessionId: target.id,
    kind: "document",
    name: "PDF forms skill",
    content: JSON.stringify({
      format: "workbench-skill/1",
      name: "pdf-forms",
      content: "Fill PDF forms",
    }),
    mime: "application/vnd.workbench.skill+json",
    version: 1,
    appliedAt: "2026-11-03T10:00:00.000Z",
  };
  raw("artifacts", proposal);
  const jsonProposal = {
    ...proposal,
    id: "proposal-json",
    artifactId: "proposal-json",
    mime: "application/json",
  };
  raw("artifacts", jsonProposal);
  assert.equal(dataVersion(store), 8);

  // The deployed data is at version 8; this code knows it and moves on.
  assert.deepEqual(migrate(store, path), { from: 8, to: migrations.length });
  const backup = new Store(`${path}.pre-v8`);
  try {
    assert.equal(dataVersion(backup), 8);
    assert.deepEqual(backup.require("sessions", target.id), renamed);
    assert.ok(
      backup.db.prepare("SELECT 1 FROM records WHERE kind='skills'").get(),
    );
  } finally {
    backup.close();
  }
  const cached = store.db
    .prepare("SELECT result FROM requests WHERE scope=? AND key=?")
    .get(`new-session:${owner}`, "target")!;
  assert.equal("activeSkillIds" in JSON.parse(String(cached.result)), false);
  const kinds = store.db
    .prepare(
      "SELECT COUNT(*) n FROM records WHERE kind IN ('skills','skillRevisions')",
    )
    .get()!;
  assert.equal(Number(kinds.n), 0);
  const session = store.require("sessions", target.id);
  assert.equal("activeSkillIds" in session, false);
  // Rewritten in place: nothing else about the session changed.
  const { activeSkillIds: _, ...expected } = renamed;
  assert.deepEqual(session, expected);
  assert.equal("activeSkillIds" in store.require("sessions", ws.id), false);
  const types = store.events(0, 100).map((e) => e.type);
  assert.ok(!types.some((t) => t.startsWith("skill.")));
  assert.ok(types.includes("session.updated"));
  // Skill actions stay in the history without an Undo; a session change
  // keeps undoing what it changed besides skills.
  const after = (id: string) => store.require("actions", id);
  for (const id of ["created", "updated", "deleted", "turned-on"]) {
    assert.equal(after(id).undo, undefined, id);
    assert.equal(after(id).applied, undefined, id);
    assert.equal(after(id).title, actions.find((a) => a.id === id)!.title);
  }
  assert.deepEqual(after("renamed").undo, {
    action: "update_session",
    input: { sessionId: target.id, title: "Plan the beds" },
  });
  assert.deepEqual(after("renamed").applied, {
    kind: "session",
    id: target.id,
    fields: { title: "Beds" },
  });
  assert.deepEqual(after("unrelated"), actions.at(-1));
  // Proposals keep their content, identity, version and timestamps as plain
  // documents, including ones published with a generic JSON MIME type.
  for (const a of [proposal, jsonProposal])
    assert.deepEqual(store.require("artifacts", a.id), {
      ...a,
      mime: "text/plain",
    });

  // The owner's views load, and Undo does what it still can.
  const request = ownerApi(store);
  assert.equal((await request("/api/state")).status, 200);
  const view = await request(`/api/sessions/${ws.id}`);
  assert.equal(view.status, 200);
  assert.equal(view.body.actions.length, actions.length);
  const proposals = await request(`/api/sessions/${target.id}`);
  assert.equal(proposals.status, 200);
  assert.equal(
    (await request("/api/artifacts/proposal/applied", "POST")).status,
    409,
  );
  for (const id of ["created", "updated", "deleted", "turned-on"])
    assert.equal(
      (await request(`/api/actions/${id}/undo`, "POST")).status,
      409,
      id,
    );
  assert.equal(
    (await request(`/api/actions/renamed/undo`, "POST")).status,
    200,
  );
  assert.equal(store.require("sessions", target.id).title, "Plan the beds");
  // Migrating again changes nothing.
  assert.deepEqual(migrate(store), {
    from: migrations.length,
    to: migrations.length,
  });
});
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

test("Workspace migration keeps legacy proposals inert and carries origin into queued repairs and reports", () => {
  const store = new Store(),
    domain = new Domain(store);
  const wp = domain.workspace(owner);
  const ws = domain.createSession(owner, {
    projectId: wp.id,
    prompt: "Coordinate",
    requestId: "workspace",
    mode: "build",
  });
  const project = domain.createProject(owner, "Target");
  // Stored as version 9 code wrote them: a Workspace origin without a kind.
  const target = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Build this",
    requestId: "delegated",
    mode: "build",
  });
  for (const m of store.all("messages", { sessionId: target.id }))
    store.put("messages", { ...m, origin: { sessionId: ws.id } } as any);
  const parent = store.all("executions", { sessionId: target.id })[0];
  const repair = domain.enqueue(
    store.require("sessions", target.id),
    domain.systemMessage(target, "Fix this", "edit"),
    "repair",
    undefined,
    parent,
  );
  const report = domain.message(ws.id, owner, {
    content: "Report back",
    attachments: [],
    requestId: "report",
    intent: "edit",
    mode: "build",
  });
  store.put("messages", {
    ...store.require("messages", report.id),
    followUp: true,
  } as any);
  for (const e of store.all("executions")) {
    const { origin: _, ...legacy } = e;
    store.put("executions", legacy);
  }
  const artifact = domain.artifact(ws, {
    kind: "document",
    name: "Legacy approval",
    mime: "application/vnd.workbench.action+json",
    content: JSON.stringify({
      format: "workbench-action/1",
      action: "allow_container_engine",
      input: { projectId: project.id, allow: true },
    }),
    appliedAt: "2026-01-01T00:00:00Z",
  });
  store.db.exec("PRAGMA user_version=9");
  migrate(store);
  // Step 12 then gave every origin its kind.
  const originOf = (id: string) => {
    const o = store.require("executions", id).origin;
    return o?.kind === "workspace" ? o.sessionId : undefined;
  };
  assert.equal(originOf(parent.id), ws.id);
  assert.equal(originOf(repair.id), ws.id);
  assert.equal(
    store
      .all("executions", { sessionId: ws.id })
      .find((e) => e.messageId === report.id)?.editable,
    false,
  );
  assert.equal(
    store.require("artifacts", artifact.id).appliedAt,
    "2026-01-01T00:00:00Z",
  );
  assert.equal(store.all("proposals").length, 0);
  store.close();
});

test("existing sessions follow the project's definition unless they tuned their own", () => {
  const store = new Store();
  const domain = new Domain(store);
  const project = domain.createProject("owner", "Project");
  const make = (requestId: string) =>
    domain.createSession("owner", {
      projectId: project.id,
      prompt: "Start",
      requestId,
    });
  const same = make("same"),
    stale = make("stale"),
    tuned = make("tuned"),
    owned = make("owned");
  const p = store.require("projects", project.id);
  const old = p.definition;
  const current = { ...old, setup: "npm ci" };
  store.put("projects", { ...p, definition: current });
  for (const s of [same, stale, tuned, owned]) {
    const { definitionBasis: _, ...legacy } = store.require(
      "environments",
      s.id,
    );
    store.put("environments", {
      ...legacy,
      definition:
        s === same ? current : s === stale ? old : { ...old, test: "x" },
    });
  }
  const e = store.all("executions", { sessionId: tuned.id })[0];
  store.put("executions", {
    ...e,
    turn: { attempts: [{ definition: old, proof: { passed: false } }] } as any,
  });
  store.put("environments", {
    ...store.require("environments", owned.id),
    validation: { status: "failed", by: "owner", at: "2026-01-01T00:00:00Z" },
  });
  store.db.exec("PRAGMA user_version=10");
  migrate(store);
  const env = (s: { id: string }) => store.require("environments", s.id);
  const basis = definitionHash(current);
  assert.equal(env(same).definitionBasis, basis);
  assert.equal(env(same).localDefinition, undefined);
  // A stale copy adopts the project's definition at the next safe point.
  assert.equal(env(stale).definitionBasis, "");
  assert.equal(env(stale).localDefinition, undefined);
  assert.equal(env(tuned).definitionBasis, basis);
  assert.equal(env(tuned).localDefinition?.by, "agent");
  assert.equal(env(owned).localDefinition?.by, "owner");
  assert.equal(dataVersion(store), migrations.length);
  store.close();
});

test("accounts, platform resources and per-project connections become connections, resources and project links", () => {
  const store = new Store();
  const domain = new Domain(store);
  const owner = "owner-1";
  const site = domain.createProject(owner, "Site");
  const docs = domain.createProject(owner, "Docs");
  const app = domain.createProject(owner, "App");
  const old = (kind: string, value: Record<string, unknown>) =>
    store.db
      .prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?)")
      .run(kind, String(value.id), JSON.stringify(value));
  const at = "2026-01-01T00:00:00.000Z";
  const later = "2026-01-02T00:00:00.000Z";
  old("providerAccounts", {
    id: "acct",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    platform: "cloudflare",
    name: "Cloudflare",
    status: "connected",
    accounts: [{ id: "cf1", name: "Acme" }],
    proven: ["pages"],
    missing: [],
    credentialVersion: 2,
    leaseToken: "held",
  });
  old("accountRequests", {
    id: "req",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    accountId: "acct",
    platform: "cloudflare",
    action: "add",
    status: "done",
    credentialVersion: 2,
  });
  const resource = {
    id: "res-pages",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    accountId: "acct",
    platform: "cloudflare",
    type: "pages-project",
    externalAccountId: "cf1",
    externalAccountName: "Acme",
    name: "site",
    repository: { provider: "github", owner: "Acme", name: "Site" },
    domains: [{ host: "site.example", kind: "custom", status: "active" }],
    details: { framework: "astro" },
    seenAt: at,
  };
  old("platformResources", resource);
  old("platformResources", { ...resource, id: "res-loose", name: "loose" });
  const watcher = (id: string, projectId: string, createdAt: string) => ({
    id,
    createdAt,
    updatedAt: createdAt,
    ownerId: owner,
    projectId,
    name: "site",
    provider: "cloudflare",
    resourceType: "pages-project",
    resourceId: "site",
    accountId: "acct",
    origin: projectId === site.id ? "discovered" : "owner",
    capabilities: ["deployments"],
    status: "connected",
    checks: { production: { id: "production", state: "ok" } },
    platform: {
      resourceId: "res-pages",
      externalAccountId: "cf1",
      name: "site",
      repository: "acme/site",
      domains: [{ host: "site.example", kind: "custom", status: "active" }],
      live: "dep-1",
      okAt: at,
    },
    nextDeploymentsAt: at,
    leaseToken: "held",
  });
  // The same Pages project watched by two projects: collected once from now.
  old("connections", watcher("watch-site", site.id, at));
  old("connections", watcher("watch-docs", docs.id, later));
  old("connections", {
    id: "probe",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    projectId: site.id,
    name: "site.example",
    provider: "probe",
    baseUrl: "https://site.example/",
    origin: "discovered",
    capabilities: ["health"],
    status: "connected",
    checks: {},
  });
  old("connections", {
    id: "contract",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    projectId: app.id,
    name: "App",
    provider: "ops-contract",
    baseUrl: "https://app.example/ops",
    origin: "agent",
    capabilities: ["health", "queues"],
    status: "connected",
    publicKey: "pub",
    keyId: "kid",
    checks: {},
  });
  old("opsDismissals", {
    id: `${app.id}:res-loose`,
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    projectId: app.id,
    resourceId: "res-loose",
  });
  old("opsBatches", {
    id: "batch",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    projectId: app.id,
    connectionId: "contract",
    status: "proposed",
    items: [],
  });
  old("opsActivity", {
    id: "act",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    projectId: docs.id,
    at,
    kind: "connection.discovered",
    title: "Linked",
    refs: { connectionId: "watch-docs" },
  });
  old("automations", {
    id: "auto",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    projectId: docs.id,
    name: "Docs down",
    trigger: { kind: "ops.check_down", filter: { connectionId: "watch-docs" } },
  });
  old("runs", {
    id: "run",
    createdAt: at,
    updatedAt: at,
    ownerId: owner,
    automationId: "auto",
    signal: {
      kind: "account.needs_sign_in",
      ownerId: owner,
      dedupeKey: "k",
      facts: { accountId: "acct", watched: 1 },
    },
  });
  store.db.exec("PRAGMA user_version=13");
  migrate(store);
  assert.equal(dataVersion(store), migrations.length);
  const kinds = store.db
    .prepare("SELECT DISTINCT kind FROM records")
    .all()
    .map((r) => r.kind);
  for (const gone of [
    "providerAccounts",
    "accountRequests",
    "platformResources",
    "opsDismissals",
  ])
    assert.ok(!kinds.includes(gone), gone);

  const cf = store.require("connections", "acct");
  assert.equal(cf.adapter, "cloudflare");
  assert.equal(cf.credentialVersion, 2);
  assert.equal(cf.leaseToken, undefined, "No lease survives the change");
  assert.equal(store.require("credentialRequests", "req").connectionId, "acct");

  const pages = store.require("resources", "res-pages");
  assert.equal(pages.connectionId, "acct");
  assert.equal(pages.type, "pages-project");
  assert.equal(pages.checks.production.state, "ok", "What was collected stays");
  assert.equal(pages.platform?.live, "dep-1");
  assert.equal(pages.platform?.repository, "acme/site");
  assert.deepEqual(pages.platform?.details, { framework: "astro" });
  assert.equal(store.get("resources", "watch-site"), undefined);
  assert.equal(store.get("resources", "watch-docs"), undefined);
  assert.equal(
    store.require("projectLinks", `${site.id}:res-pages`).origin,
    "discovered",
  );
  assert.equal(
    store.require("projectLinks", `${docs.id}:res-pages`).origin,
    "owner",
  );
  // Its oldest watcher's history moves to it; the duplicate's goes.
  assert.deepEqual(
    JSON.parse(store.require("meta", "operations:rekey").value),
    {
      "watch-site": "res-pages",
      "watch-docs": null,
    },
  );
  assert.equal(
    store.require("resources", "res-loose").platform?.okAt,
    undefined,
  );
  assert.equal(
    store.require("projectLinks", `${app.id}:res-loose`).dismissed,
    true,
    "A removed resource stays out of the project",
  );

  const probe = store.require("resources", "probe");
  assert.equal(probe.adapter, "site");
  assert.equal(probe.connectionId, `site:${owner}`);
  assert.equal(store.require("connections", `site:${owner}`).adapter, "site");
  assert.equal(
    store.require("projectLinks", `${site.id}:probe`).origin,
    "discovered",
  );

  const contract = store.require("resources", "contract");
  assert.equal(contract.adapter, "ops-app");
  assert.equal(contract.type, "app");
  const key = store.require("connections", contract.connectionId);
  assert.equal(key.keyName, app.id, "Deployed apps keep trusting the same key");
  assert.equal(key.publicKey, "pub");
  assert.ok(!("publicKey" in contract) && !("projectId" in contract));
  assert.equal(
    store.require("projectLinks", `${app.id}:contract`).origin,
    "agent",
  );

  assert.equal(store.require("approvals", "batch").resourceId, "contract");
  const activity = store.require("opsActivity", "act");
  assert.equal(activity.kind, "resource.linked");
  assert.equal(activity.refs.resourceId, "res-pages");
  // Automations and runs name resources and connections.
  assert.deepEqual(store.require("automations", "auto").trigger.filter, {
    resourceId: "res-pages",
  });
  assert.deepEqual(store.require("runs", "run").signal.facts, {
    connectionId: "acct",
    watched: 1,
  });
  store.close();
});
test("migrations 12 and 13 give every origin its kind and make fixing failed updates an automation", () => {
  const store = new Store();
  const put = (kind: string, record: any) =>
    store.db
      .prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?)")
      .run(kind, record.id, JSON.stringify(record));
  const at = "2026-11-01T00:00:00.000Z";
  const base = { createdAt: at, updatedAt: at };
  put("projects", {
    id: "ws",
    ...base,
    ownerId: owner,
    name: "Workspace",
    scope: "workspace",
    instructions: "",
    documents: [],
    repositories: [],
    definition: {},
    lastInteractionAt: at,
  });
  put("projects", {
    id: "p",
    ...base,
    ownerId: owner,
    name: "Shop",
    instructions: "",
    documents: [],
    repositories: [],
    definition: {},
    lastInteractionAt: at,
  });
  put("settings", {
    id: "settings",
    ...base,
    fixFailedUpdates: false,
    capacity: 2,
  });
  const legacy = {
    sessionId: "w1",
    executionId: "we",
    followUp: true,
    requestedAt: at,
    reportedAt: at,
  };
  put("sessions", {
    id: "s1",
    ...base,
    projectId: "p",
    ownerId: owner,
    origin: { sessionId: "w1" },
  });
  put("messages", { id: "m1", ...base, sessionId: "s1", origin: legacy });
  put("messages", { id: "m2", ...base, sessionId: "w1", followUp: true });
  put("messages", { id: "m3", ...base, sessionId: "s1" });
  put("executions", {
    id: "e1",
    ...base,
    sessionId: "s1",
    messageId: "m1",
    workspaceOrigin: legacy,
  });
  put("executions", { id: "e2", ...base, sessionId: "w1", messageId: "m2" });
  put("executions", { id: "e3", ...base, sessionId: "s1", messageId: "m3" });
  put("deliveries", {
    id: "d1",
    ...base,
    sessionId: "s1",
    workspaceOrigin: { sessionId: "w1" },
  });
  put("connections", {
    id: "c1",
    ...base,
    pendingSession: {
      requestId: "r",
      origin: { sessionId: "w1", followUp: true },
    },
  });
  store.db.exec("PRAGMA user_version=11");
  // Through 13: step 14 replaces these per-project connections.
  migrate(store, undefined, migrations.slice(0, 13));
  const raw = (kind: string, id: string) =>
    JSON.parse(
      String(
        store.db
          .prepare("SELECT data FROM records WHERE kind=? AND id=?")
          .get(kind, id)!.data,
      ),
    );
  const workspace = {
    kind: "workspace",
    sessionId: "w1",
    executionId: "we",
    reportBack: { requestedAt: at, reportedAt: at },
  };
  assert.deepEqual(raw("messages", "m1").origin, workspace);
  assert.deepEqual(raw("messages", "m2").origin, {
    kind: "report",
    workspaceSessionId: "w1",
  });
  assert.equal("followUp" in raw("messages", "m2"), false);
  assert.equal("origin" in raw("messages", "m3"), false);
  assert.deepEqual(raw("executions", "e1").origin, workspace);
  assert.equal("workspaceOrigin" in raw("executions", "e1"), false);
  assert.deepEqual(raw("executions", "e2").origin, {
    kind: "report",
    workspaceSessionId: "w1",
  });
  assert.equal("origin" in raw("executions", "e3"), false);
  assert.deepEqual(raw("deliveries", "d1").origin, {
    kind: "workspace",
    sessionId: "w1",
  });
  assert.deepEqual(raw("sessions", "s1").origin, {
    kind: "workspace",
    sessionId: "w1",
  });
  assert.equal(
    raw("connections", "c1").pendingSession.origin.kind,
    "workspace",
  );
  assert.equal(
    raw("connections", "c1").pendingSession.origin.reportBack.requestedAt,
    "",
  );
  // Rewritten in place: update times stay.
  assert.equal(raw("messages", "m1").updatedAt, at);
  // Step 13: the setting became the built-in automation, off as it was.
  const [builtIn] = store.all("automations");
  assert.equal(builtIn.builtIn, "fix-failed-updates");
  assert.equal(builtIn.enabled, false);
  assert.equal(builtIn.projectId, "ws");
  assert.equal(builtIn.trigger.kind, "host.update_failed");
  assert.equal(builtIn.grant, "build");
  assert.equal("fixFailedUpdates" in raw("settings", "settings"), false);
  store.close();
});

test("migration 15 names the resource of batches and reads from before connections, so the inbox shows it", async () => {
  const store = new Store();
  const domain = new Domain(store);
  const app = domain.createProject("local-owner", "Agora");
  const old = (kind: string, value: Record<string, unknown>) =>
    store.db
      .prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?)")
      .run(kind, String(value.id), JSON.stringify(value));
  const at = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
  // As the operations code before connections (data version 13) wrote them.
  const fields = {
    createdAt: at,
    updatedAt: at,
    ownerId: "local-owner",
    projectId: app.id,
    connectionId: "agora-app",
    connectionName: "Agora app",
  };
  old("opsBatches", {
    ...fields,
    id: "batch",
    kind: "queue",
    queue: "duplicates",
    queueTitle: "Possible duplicates",
    baseUrl: "https://agora.example/ops",
    items: [
      {
        itemId: "pair-1",
        title: "Kant lecture",
        action: "merge",
        actionLabel: "Merge",
        status: "done",
      },
    ],
    status: "done",
    proposedBy: { kind: "owner" },
    finishedAt: at,
    expiresAt: at,
  });
  old("opsReads", {
    ...fields,
    id: "read",
    operation: "stats",
    title: "Stats",
    input: {},
    requestedBy: { kind: "owner" },
    status: "done",
  });
  store.db.exec("PRAGMA user_version=13");
  migrate(store);
  assert.equal(dataVersion(store), migrations.length);
  for (const kind of ["approvals", "opsReads"] as const) {
    const record = store.require(kind, kind === "approvals" ? "batch" : "read");
    assert.equal(record.resourceName, "Agora app");
    assert.equal(record.resourceId, "agora-app");
    assert.ok(!("connectionName" in record));
  }
  // Data that step 14 already moved, with the name still under its old key.
  // Step 16 then moved batches to approvals; before it, they were opsBatches.
  const moved = { ...store.require("approvals", "batch") } as any;
  delete moved.resourceName;
  delete moved.connectionId;
  store.db.prepare("DELETE FROM records WHERE kind='approvals'").run();
  old("opsBatches", {
    ...moved,
    kind: "queue",
    proposedBy: { kind: "owner" },
    connectionName: "Agora app",
  });
  store.db.exec("PRAGMA user_version=14");
  migrate(store);
  const named = store.require("approvals", "batch");
  assert.equal(named.resourceName, "Agora app");
  assert.ok(!("connectionName" in named));
  assert.equal(named.updatedAt, moved.updatedAt, "Rewritten in place");

  const request = ownerApi(store);
  const decided = await request("/api/approvals?status=decided");
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal(decided.body.length, 1);
  assert.equal(
    decided.body[0].title,
    "1 decision on Possible duplicates in Agora app",
  );
  assert.equal(decided.body[0].status, "applied");
  store.close();
});

test("migration 16 makes batches the connections module's approvals, and drops what was signed under workbench-apply/2", async () => {
  const store = new Store();
  const domain = new Domain(store);
  const app = domain.createProject("local-owner", "Agora");
  const old = (kind: string, value: Record<string, unknown>) =>
    store.db
      .prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?)")
      .run(kind, String(value.id), JSON.stringify(value));
  const at = new Date(Date.now() - 3600_000).toISOString();
  const later = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
  old("resources", {
    id: "agora-app",
    createdAt: at,
    updatedAt: at,
    ownerId: "local-owner",
    connectionId: `ops-app:${app.id}`,
    adapter: "ops-app",
    type: "app",
    name: "Agora app",
    baseUrl: "https://agora.example/ops",
    capabilities: ["queues", "operations"],
    status: "connected",
    checks: {},
  });
  const batch = (id: string, extra: Record<string, unknown>) =>
    old("opsBatches", {
      id,
      createdAt: at,
      updatedAt: at,
      ownerId: "local-owner",
      projectId: app.id,
      resourceId: "agora-app",
      resourceName: "Agora app",
      queue: "duplicates",
      queueTitle: "Possible duplicates",
      baseUrl: "https://agora.example/ops",
      items: [
        {
          itemId: "pair-1",
          title: "Kant lecture",
          action: "merge",
          status: "pending",
        },
      ],
      expiresAt: later,
      ...extra,
    });
  const signature = {
    credentialId: "c",
    clientDataJSON: "d",
    authenticatorData: "a",
    signature: "s",
    expiresAt: at,
    approvedAt: at,
  };
  const workspace = { kind: "workspace", sessionId: "ws", executionId: "e" };
  batch("mine", { status: "proposed", proposedBy: { kind: "owner" } });
  batch("agent", {
    kind: "operations",
    queue: "",
    queueTitle: "Operations",
    status: "proposed",
    proposedBy: workspace,
  });
  batch("signed", {
    status: "approved",
    proposedBy: workspace,
    approval: signature,
  });
  batch("sending", {
    status: "running",
    proposedBy: { kind: "owner" },
    approval: signature,
    leaseToken: "old-runner",
    leaseExpiresAt: later,
  });
  for (const id of ["signed", "sending"])
    old("opsBatchBodies", {
      id,
      createdAt: at,
      updatedAt: at,
      ownerId: "local-owner",
      batchId: id,
      bodies: ["{}"],
    });
  store.db.exec("PRAGMA user_version=15");
  migrate(store);
  assert.equal(dataVersion(store), migrations.length);
  const left = (kind: string) =>
    store.db
      .prepare("SELECT COUNT(*) AS n FROM records WHERE kind=?")
      .get(kind)!.n;
  assert.equal(left("opsBatches"), 0);
  assert.equal(left("opsBatchBodies"), 0, "Bodies signed under apply/2 go");

  const mine = store.require("approvals", "mine");
  assert.equal(mine.kind, "queue");
  assert.equal(mine.connectionId, `ops-app:${app.id}`);
  assert.ok(!("proposedBy" in mine), "The owner's own has no origin");
  assert.equal(mine.updatedAt, at, "Moved as it was");
  const agent = store.require("approvals", "agent");
  assert.equal(agent.kind, "write");
  assert.deepEqual(agent.proposedBy, workspace);
  // Signed but not started: nothing was sent, so it waits for Apply again.
  const signed = store.require("approvals", "signed");
  assert.equal(signed.status, "proposed");
  assert.ok(!signed.approval);
  // Already running: it keeps its approval and stops at the next claim, as
  // nothing it was signed for can run now.
  const sending = store.require("approvals", "sending");
  assert.equal(sending.status, "running");
  assert.ok(sending.approval && !sending.leaseToken);

  const request = ownerApi(store);
  const open = await request("/api/approvals?status=open");
  assert.equal(open.status, 200, JSON.stringify(open.body));
  assert.deepEqual(
    open.body.map((a: any) => [a.id, a.kind, a.status, !!a.proposedBy]).sort(),
    [
      ["agent", "write", "pending", true],
      ["mine", "queue", "pending", false],
      ["sending", "queue", "applying", false],
      ["signed", "queue", "pending", true],
    ],
  );
  store.close();
});
