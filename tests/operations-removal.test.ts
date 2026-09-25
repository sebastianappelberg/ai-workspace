import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, entity } from "../server/store.ts";
import { createApp } from "../server/app.ts";
import {
  inventoryMonitoring,
  applyMonitoringCleanup,
} from "../server/cleanup-monitoring.ts";
import { verifyCleanBackup } from "../server/clean-backup.ts";
import { legacyOperationsWhere } from "../server/legacy-operations.ts";
import { createWorkItem, startConversation } from "../server/workflow.ts";

const config = {
  origin: "http://localhost:3080",
  devAuth: true,
  dataDir: "/tmp/unused-removal",
};
function legacy(store: Store, kind: string, id: string, data: object) {
  store.db
    .prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?)")
    .run(kind, id, JSON.stringify({ ...entity(id), ...data }));
}
/** Runs the sqlite3 legacy checks copied into deploy/update.sh and restore.sh. */
function deployGateCounts(store: Store) {
  return ["update.sh", "restore.sh"].map((name) => {
    const script = readFileSync(
      new URL(`../deploy/${name}`, import.meta.url),
      "utf8",
    );
    const sql = script.match(/SELECT count\(\*\) FROM records WHERE .*?;/)?.[0];
    assert.ok(sql, `${name} must check the database`);
    return Number(
      (store.db.prepare(sql).get() as { "count(*)": number })["count(*)"],
    );
  });
}
test("fresh databases preserve ordinary notes across reopen and deployment gates reject legacy records", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-fresh-removal-"));
  const database = join(root, "workspace.sqlite");
  let store = new Store(database);
  try {
    legacy(store, "workItems", "owner-notes", {
      description: "Evidence at capture: notes\nObserved status: reviewed",
    });
    assert.equal(
      store.get("meta", "cleanup:operations-removal")?.value,
      "complete",
    );
    store.close();
    store = new Store(database);
    assert.ok(store.get("workItems", "owner-notes"));
    const manifest = inventoryMonitoring(
      store,
      database,
      root,
      join(root, "executions"),
      join(root, "repositories"),
    );
    assert.ok(!manifest.records.workItems?.includes("owner-notes"));
    const counts = () => deployGateCounts(store);
    assert.deepEqual(counts(), [0, 0]);
    legacy(store, "monitors", "old-monitor", { name: "Old job" });
    assert.deepEqual(counts(), [1, 1]);
    store.db
      .prepare("DELETE FROM records WHERE kind='monitors' AND id='old-monitor'")
      .run();
    legacy(store, "workItems", "source-work", {
      description: "Fix the failure described in the attached source",
      sources: [{ kind: "monitor", id: "old-monitor" }],
    });
    assert.deepEqual(counts(), [1, 1]);
    legacy(store, "conversations", "source-conversation", {
      sources: [
        {
          kind: "attention",
          id: "removed-incident",
          evidence:
            "Attention: Old job failed\n\nMonitor Old job (old-monitor)\nObserved status: failing",
        },
      ],
    });
    // Attention evidence only identifies legacy data before cleanup completes.
    assert.deepEqual(counts(), [1, 1]);
    store.db
      .prepare(
        "DELETE FROM records WHERE kind='meta' AND id='cleanup:operations-removal'",
      )
      .run();
    assert.deepEqual(counts(), [3, 3]);
    assert.throws(() => new Store(database), /cleanup is required/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("after cleanup, Ask agent and Fix on a failure whose output resembles monitor evidence keep the database open", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-attention-removal-"));
  const database = join(root, "workspace.sqlite");
  let store = new Store(database);
  try {
    createApp(store, { ...config, dataDir: root });
    const work = store.put("workItems", {
      ...entity("failing-work"),
      projectId: "workspace",
      title: "Fixture parser",
      description: "Parse the fixture format",
      status: "implementing",
      documentIds: [],
      dependsOn: [],
      plan: "",
      productionChange: false,
    });
    store.put("runs", {
      ...entity("failing-run"),
      projectId: "workspace",
      workItemId: work.id,
      role: "implementation",
      harness: "codex",
      model: "",
      effort: "",
      status: "failed",
      attempt: 1,
      checkpoint: '{"monitors": []}',
      output:
        'Test failed:\nMonitor Homepage (m1)\nObserved status: failing\nEvidence at capture:\n{"monitors": [], "gaps": []}',
    });
    const attention = store.put("attention", {
      ...entity("run-failing-run"),
      projectId: "workspace",
      kind: "run",
      subjectId: work.id,
      title: "Run failed",
      detail: "Monitor Homepage (m1)\nObserved status: failing",
    });
    const conversation = startConversation(store, {
      sources: [{ kind: "attention", id: attention.id }],
    });
    const { workItem: fix } = createWorkItem(store, {
      sources: [{ kind: "attention", id: attention.id }],
    });
    assert.match(conversation.sources![0].evidence, /\nObserved status:/);
    const legacyCount = () =>
      Number(
        (
          store.db
            .prepare(
              `SELECT count(*) AS total FROM records WHERE ${legacyOperationsWhere}`,
            )
            .get() as { total: number }
        ).total,
      );
    assert.equal(legacyCount(), 0);
    assert.deepEqual(deployGateCounts(store), [0, 0]);
    store.close();
    store = new Store(database);
    assert.ok(store.get("conversations", conversation.id));
    const manifest = inventoryMonitoring(
      store,
      database,
      root,
      join(root, "executions"),
      join(root, "repositories"),
    );
    assert.deepEqual(manifest.records, {});
    assert.deepEqual(manifest.files, []);
    // Before cleanup completes the same evidence still marks legacy captures.
    store.db
      .prepare(
        "DELETE FROM records WHERE kind='meta' AND id='cleanup:operations-removal'",
      )
      .run();
    assert.equal(legacyCount(), 2);
    assert.deepEqual(deployGateCounts(store), [2, 2]);
    const legacyManifest = inventoryMonitoring(
      store,
      database,
      root,
      join(root, "executions"),
      join(root, "repositories"),
    );
    assert.ok(legacyManifest.records.conversations?.includes(conversation.id));
    assert.ok(legacyManifest.records.workItems?.includes(fix.id));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("retired monitoring routes reject owner and old report tokens without side effects", async () => {
  const store = new Store();
  const app = createApp(store, config);
  const locked = createApp(store, { ...config, devAuth: false });
  const before = Number(
    (
      store.db.prepare("SELECT count(*) AS total FROM records").get() as {
        total: number;
      }
    ).total,
  );
  try {
    for (const path of [
      "/api/monitors",
      "/api/monitors/old/investigate",
      "/api/reports/old",
    ]) {
      const response = await app.request(`${config.origin}${path}`, {
        method: "POST",
        headers: {
          Origin: config.origin,
          "Content-Type": "application/json",
          Authorization: "Bearer old-report-token",
        },
        body: "{}",
      });
      assert.ok(response.status >= 400, path);
    }
    const oldTokenOnly = await locked.request(
      `${config.origin}/api/reports/old`,
      {
        method: "POST",
        headers: {
          Origin: config.origin,
          "Content-Type": "application/json",
          Authorization: "Bearer old-report-token",
        },
        body: JSON.stringify({ event: "failure", output: "legacy" }),
      },
    );
    assert.ok(oldTokenOnly.status >= 400);
    assert.equal(
      Number(
        (
          store.db.prepare("SELECT count(*) AS total FROM records").get() as {
            total: number;
          }
        ).total,
      ),
      before,
    );
    assert.equal(
      (await app.request(`${config.origin}/api/health`)).status,
      200,
    );
    const state = (await (
      await app.request(`${config.origin}/api/state`)
    ).json()) as Record<string, unknown>;
    for (const key of ["monitors", "observations", "gaps"])
      assert.equal(key in state, false);
    const diagnostics = (await (
      await app.request(`${config.origin}/api/projects/workspace/diagnostics`)
    ).json()) as Record<string, unknown>;
    for (const key of ["monitors", "observations"])
      assert.equal(key in diagnostics, false);
  } finally {
    store.close();
  }
});

test("clean backup verifies before an isolated restore; legacy backup is rejected", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-backup-fixture-"));
  const source = join(root, "source"),
    restored = join(root, "restored");
  const data = join(source, "var/lib/ai-workspace");
  const release = join(source, "opt/ai-workspace/releases/test/server");
  mkdirSync(data, { recursive: true });
  mkdirSync(release, { recursive: true });
  mkdirSync(restored);
  symlinkSync(
    "/opt/ai-workspace/releases/test",
    join(source, "opt/ai-workspace/current"),
  );
  writeFileSync(join(release, "cleanup-monitoring.ts"), "fixture release");
  const dbPath = join(data, "workspace.sqlite");
  const store = new Store(dbPath);
  createApp(store, { ...config, dataDir: data });
  store.put("workItems", {
    ...entity("owner-notes"),
    projectId: "workspace",
    title: "Owner notes",
    description:
      "Evidence at capture: a phrase\nObserved status: another phrase",
    status: "draft",
    documentIds: [],
    dependsOn: [],
    plan: "",
    productionChange: false,
  });
  assert.equal(
    store.get("meta", "cleanup:operations-removal")?.value,
    "complete",
  );
  store.close();
  const archive = join(root, "clean.tar.gz");
  const pack = (path: string) => {
    const result = spawnSync(
      "tar",
      ["-C", source, "-czf", path, "var/lib/ai-workspace", "opt/ai-workspace"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(
      `${path}.sha256`,
      `${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${path}\n`,
    );
  };
  try {
    pack(archive);
    assert.equal(verifyCleanBackup(archive).database, "ok");
    const extracted = spawnSync("tar", ["-C", restored, "-xzf", archive], {
      encoding: "utf8",
    });
    assert.equal(extracted.status, 0, extracted.stderr);
    const recovered = new Store(
      join(restored, "var/lib/ai-workspace/workspace.sqlite"),
    );
    assert.equal(recovered.list("projects").length, 2);
    assert.ok(recovered.get("workItems", "owner-notes"));
    recovered.close();
    const legacyStore = new Store(dbPath);
    legacy(legacyStore, "monitors", "old-monitor", {
      projectId: "workspace",
      tokenHash: "hash",
    });
    legacyStore.close();
    const oldArchive = join(root, "legacy.tar.gz");
    pack(oldArchive);
    assert.throws(() => verifyCleanBackup(oldArchive), /legacy operations/);
    const sourceStore = new Store(dbPath, { allowLegacy: true });
    sourceStore.db.prepare("DELETE FROM records WHERE kind='monitors'").run();
    legacy(sourceStore, "conversations", "old-source-conversation", {
      sources: [{ kind: "monitor", id: "old-monitor" }],
    });
    sourceStore.close();
    pack(oldArchive);
    assert.throws(() => verifyCleanBackup(oldArchive), /legacy operations/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup removes progressed investigations and their descendants, retains grouping, and resumes after filesystem interruption", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-removal-"));
  const data = join(root, "data"),
    executions = join(root, "executions"),
    repositories = join(root, "repositories");
  const database = join(data, "workspace.sqlite");
  mkdirSync(data);
  mkdirSync(executions);
  mkdirSync(repositories);
  const store = new Store(database);
  createApp(store, { ...config, dataDir: data });
  // This fixture represents a database created before operations removal.
  store.remove("meta", "cleanup:operations-removal");
  const vision = store
    .list("revisions")
    .find((r) => r.documentId === "workspace-vision")!;
  store.put("revisions", {
    ...vision,
    content:
      "# Purpose\n\nDecision source: https://example.com/decision\n\n## Operations\nObserve HTTP endpoints and scheduled jobs.\n\n## Milestones\n1. Preserve work.\n2. Operational visibility for this workspace, an existing app, and a scheduled job.\n3. Native harness integration",
  });
  const project = store.require("projects", "workspace");
  store.put("projects", {
    ...project,
    links: [{ label: "Source", url: "https://example.com/decision" }],
  });
  legacy(store, "monitors", "old-monitor", {
    projectId: "workspace",
    name: "Old job",
    tokenHash: "secret",
  });
  legacy(store, "observations", "old-observation", {
    monitorId: "old-monitor",
    output: "sensitive evidence",
  });
  legacy(store, "gaps", "old-gap", { reason: "Downtime" });
  legacy(store, "attention", "old-incident", {
    projectId: "workspace",
    kind: "incident",
    subjectId: "old-monitor",
    title: "Old job failed",
    detail: "sensitive evidence",
  });
  const affected = store.put("workItems", {
    ...entity("investigation"),
    projectId: "workspace",
    title: "Edited investigation",
    description:
      "Observed status: failing\nEvidence at capture:\nsensitive evidence",
    status: "accepted",
    documentIds: [],
    dependsOn: [],
    plan: "Proposed fix",
    productionChange: true,
  });
  store.put("workItems", {
    ...entity("descendant"),
    projectId: "workspace",
    title: "Follow-up",
    description: "Follow-up",
    status: "draft",
    documentIds: [],
    dependsOn: [affected.id],
    plan: "",
    productionChange: false,
  });
  store.put("runs", {
    ...entity("affected-run"),
    projectId: "workspace",
    workItemId: affected.id,
    role: "implementation",
    harness: "codex",
    model: "test",
    effort: "high",
    status: "succeeded",
    attempt: 1,
    checkpoint: "sensitive evidence",
    output: "sensitive evidence",
    sessionId: "native-session",
  });
  store.put("conversations", {
    ...entity("affected-conversation"),
    projectId: "workspace",
    diagnosticRunId: "affected-run",
    title: "Investigate",
  });
  store.put("messages", {
    ...entity("affected-message"),
    conversationId: "affected-conversation",
    role: "assistant",
    content: "sensitive evidence",
  });
  store.put("documents", {
    ...entity("affected-document"),
    projectId: "workspace",
    title: "Old evidence",
    revision: 1,
  });
  store.put("revisions", {
    ...entity("affected-revision"),
    documentId: "affected-document",
    number: 1,
    content: "sensitive evidence",
    sourceMessageIds: ["affected-message"],
  });
  store.put("artifacts", {
    ...entity("affected-artifact"),
    projectId: "workspace",
    runId: "affected-run",
    name: "evidence.txt",
    path: "affected-artifact",
    mime: "text/plain",
  });
  store.put("conversations", {
    ...entity("mixed-conversation"),
    projectId: "workspace",
    title: "Decision and diagnostics",
  });
  store.put("messages", {
    ...entity("clean-message"),
    conversationId: "mixed-conversation",
    role: "user",
    content: "Keep source https://example.com/decision",
  });
  store.put("messages", {
    ...entity("copied-message"),
    conversationId: "mixed-conversation",
    role: "assistant",
    content: "Old diagnostic for old-monitor",
  });
  store.put("documents", {
    ...entity("copied-document"),
    projectId: "workspace",
    title: "Copied evidence",
    revision: 1,
  });
  store.put("revisions", {
    ...entity("copied-revision"),
    documentId: "copied-document",
    number: 1,
    content: "Old diagnostic",
    sourceMessageIds: ["copied-message"],
  });
  store.put("artifacts", {
    ...entity("copied-artifact"),
    projectId: "workspace",
    name: "copied.txt",
    path: "copied-artifact",
    mime: "text/plain",
  });
  const monitorEvidence =
    "Monitor Old job (old-monitor)\nObserved status: failing\nRecent observations: failure";
  const incidentEvidence = `Attention: Old job failed\n\n${monitorEvidence}`;
  for (const [id, source] of [
    [
      "source-work",
      { kind: "monitor", id: "old-monitor", evidence: monitorEvidence },
    ],
    [
      "incident-work",
      { kind: "attention", id: "old-incident", evidence: incidentEvidence },
    ],
  ] as const)
    legacy(store, "workItems", id, {
      projectId: "workspace",
      title: `Fix: ${id}`,
      description: "Fix the failure described in the attached source",
      sources: [source],
      dependsOn: [],
      documentIds: [],
    });
  for (const [id, source] of [
    [
      "source-conversation",
      { kind: "monitor", id: "old-monitor", evidence: monitorEvidence },
    ],
    [
      "incident-conversation",
      { kind: "attention", id: "old-incident", evidence: incidentEvidence },
    ],
  ] as const)
    legacy(store, "conversations", id, {
      projectId: "workspace",
      title: `Ask agent: ${id}`,
      sources: [source],
    });
  store.put("workItems", {
    ...entity("source-descendant"),
    projectId: "workspace",
    title: "Source follow-up",
    description: "Follow-up",
    status: "draft",
    documentIds: [],
    dependsOn: ["source-work"],
    plan: "",
    productionChange: false,
  });
  // Downstream of the Ask-agent conversation, its run and a plan chat.
  store.put("conversations", {
    ...entity("draft-plan-chat"),
    projectId: "workspace",
    title: "Plan chat",
  });
  store.put("attention", {
    ...entity("source-run-attention"),
    projectId: "workspace",
    kind: "run",
    subjectId: "source-run",
    title: "Run failed",
    detail: "Failed",
  });
  for (const [id, source] of [
    ["conversation-draft", { kind: "conversation", id: "source-conversation" }],
    ["run-attention-fix", { kind: "attention", id: "source-run-attention" }],
    ["clean-draft", { kind: "conversation", id: "mixed-conversation" }],
  ] as const)
    store.put("workItems", {
      ...entity(id),
      projectId: "workspace",
      title: id,
      description: "Drafted from a source",
      status: "draft",
      documentIds: [],
      dependsOn: [],
      plan: "",
      productionChange: false,
      conversationId:
        id === "conversation-draft" ? "draft-plan-chat" : undefined,
      sources: [
        { ...source, title: id, evidence: "Earlier", capturedAt: "now" },
      ],
    });
  store.put("runs", {
    ...entity("source-run"),
    projectId: "workspace",
    conversationId: "source-conversation",
    role: "conversation",
    harness: "codex",
    model: "test",
    effort: "high",
    status: "succeeded",
    attempt: 1,
    checkpoint: "",
    output: "",
  });
  store.put("messages", {
    ...entity("source-message"),
    conversationId: "source-conversation",
    role: "assistant",
    content: "Decision from old monitor investigation",
  });
  store.put("documents", {
    ...entity("source-document"),
    projectId: "workspace",
    title: "Old source decision",
    revision: 1,
  });
  store.put("revisions", {
    ...entity("source-revision"),
    documentId: "source-document",
    number: 1,
    content: "Decision from old monitor investigation",
    sourceMessageIds: ["source-message"],
  });
  store.put("artifacts", {
    ...entity("source-artifact"),
    projectId: "workspace",
    runId: "source-run",
    name: "source.txt",
    path: "source-artifact",
    mime: "text/plain",
  });
  mkdirSync(join(data, "artifacts"));
  writeFileSync(
    join(data, "artifacts", "affected-artifact"),
    "sensitive evidence",
  );
  writeFileSync(
    join(data, "artifacts", "copied-artifact"),
    "Old diagnostic for old-monitor",
  );
  writeFileSync(join(data, "artifacts", "source-artifact"), monitorEvidence);
  const sourceRunDir = join(
    executions,
    "source-conversation",
    "runs",
    "source-run",
  );
  mkdirSync(sourceRunDir, { recursive: true });
  writeFileSync(join(sourceRunDir, "context.json"), monitorEvidence);
  const runDir = join(executions, "investigation", "runs", "affected-run");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "context.json"), "sensitive evidence");
  const home = join(executions, "investigation", "home-codex");
  mkdirSync(home);
  writeFileSync(join(home, "auth.json"), "retained credential");
  const nativeSession = join(
    home,
    ".codex",
    "sessions",
    "native-session.jsonl",
  );
  mkdirSync(join(home, ".codex", "sessions"), { recursive: true });
  writeFileSync(nativeSession, "sensitive evidence");
  const manifest = inventoryMonitoring(
    store,
    database,
    data,
    executions,
    repositories,
  );
  assert.ok(manifest.records.workItems.includes("descendant"));
  assert.ok(manifest.records.workItems.includes("investigation"));
  for (const id of [
    "source-work",
    "incident-work",
    "source-descendant",
    "conversation-draft",
    "run-attention-fix",
  ])
    assert.ok(manifest.records.workItems.includes(id));
  assert.ok(!manifest.records.workItems.includes("clean-draft"));
  for (const id of [
    "source-conversation",
    "incident-conversation",
    "draft-plan-chat",
  ])
    assert.ok(manifest.records.conversations.includes(id));
  assert.ok(manifest.records.attention.includes("source-run-attention"));
  assert.ok(manifest.records.runs.includes("source-run"));
  assert.ok(manifest.records.messages.includes("source-message"));
  assert.ok(manifest.records.revisions.includes("source-revision"));
  assert.ok(manifest.records.artifacts.includes("source-artifact"));
  assert.ok(manifest.files.includes(sourceRunDir));
  assert.throws(() => new Store(database), /cleanup is required/);
  assert.ok(manifest.records.revisions.includes("affected-revision"));
  assert.ok(manifest.records.messages.includes("copied-message"));
  assert.ok(manifest.records.artifacts.includes("copied-artifact"));
  assert.ok(manifest.cleanSeedRevisions.includes(vision.id));
  assert.ok(manifest.files.includes(nativeSession));
  const outside = join(root, "outside");
  writeFileSync(outside, "retained");
  assert.throws(
    () =>
      applyMonitoringCleanup(
        store,
        { ...manifest, files: [`${executions}/../outside`] },
        data,
        executions,
      ),
    /noncanonical path/,
  );
  assert.equal(readFileSync(outside, "utf8"), "retained");
  assert.ok(
    store.db.prepare("SELECT 1 FROM records WHERE kind='monitors'").get(),
  );
  assert.throws(
    () =>
      applyMonitoringCleanup(
        store,
        { ...manifest, records: { ...manifest.records, unknown: ["x"] } },
        data,
        executions,
      ),
    /Unknown record kind/,
  );
  assert.ok(
    store.db.prepare("SELECT 1 FROM records WHERE kind='monitors'").get(),
    "the failed transaction restored legacy records",
  );
  const blocker = join(executions, "interruption");
  symlinkSync(runDir, blocker);
  manifest.files.push(blocker);
  try {
    assert.throws(
      () => applyMonitoringCleanup(store, manifest, data, executions),
      /symbolic link/,
    );
    assert.equal(
      store.get("meta", "cleanup:operations-removal")?.value,
      "files-pending",
    );
    assert.throws(() => new Store(database), /cleanup is required/);
    unlinkSync(blocker);
    applyMonitoringCleanup(store, manifest, data, executions);
    assert.equal(
      store.get("meta", "cleanup:operations-removal")?.value,
      "complete",
    );
    assert.equal(
      store
        .list("workItems")
        .some((w) => w.id === "investigation" || w.id === "descendant"),
      false,
    );
    assert.equal(
      store.list("projects").find((p) => p.id === "workspace")?.links[0].url,
      "https://example.com/decision",
    );
    const cleanedVision = store.require("revisions", vision.id).content;
    assert.match(cleanedVision, /https:\/\/example.com\/decision/);
    assert.doesNotMatch(cleanedVision, /## Operations|Operational visibility/);
    assert.equal(store.list("repositories").length, 0);
    assert.ok(store.get("conversations", "mixed-conversation"));
    assert.ok(store.get("messages", "clean-message"));
    assert.equal(store.get("messages", "copied-message"), undefined);
    assert.equal(store.get("documents", "copied-document"), undefined);
    for (const id of [
      "source-work",
      "incident-work",
      "source-descendant",
      "conversation-draft",
      "run-attention-fix",
    ])
      assert.equal(store.get("workItems", id), undefined);
    assert.ok(store.get("workItems", "clean-draft"));
    for (const id of [
      "source-conversation",
      "incident-conversation",
      "draft-plan-chat",
    ])
      assert.equal(store.get("conversations", id), undefined);
    assert.equal(store.get("runs", "source-run"), undefined);
    assert.equal(store.get("messages", "source-message"), undefined);
    assert.equal(store.get("documents", "source-document"), undefined);
    assert.equal(store.get("artifacts", "source-artifact"), undefined);
    assert.equal(existsSync(sourceRunDir), false);
    assert.ok(existsSync(join(home, "auth.json")));
    assert.equal(existsSync(nativeSession), false);
    assert.equal(
      existsSync(join(data, "artifacts", "affected-artifact")),
      false,
    );
    assert.equal(
      (
        store.db.prepare("PRAGMA integrity_check").get() as {
          integrity_check: string;
        }
      ).integrity_check,
      "ok",
    );
    assert.equal(
      readFileSync(join(home, "auth.json"), "utf8"),
      "retained credential",
    );
    store.put("workItems", {
      ...entity("new-owner-notes"),
      projectId: "workspace",
      title: "Owner notes",
      description: "Evidence at capture: notes\nObserved status: reviewed",
      status: "draft",
      documentIds: [],
      dependsOn: [],
      plan: "",
      productionChange: false,
    });
    const reopened = new Store(database);
    assert.ok(reopened.get("workItems", "new-owner-notes"));
    reopened.close();
    const nextInventory = inventoryMonitoring(
      store,
      database,
      data,
      executions,
      repositories,
    );
    assert.equal(
      nextInventory.records.workItems?.includes("new-owner-notes") || false,
      false,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
