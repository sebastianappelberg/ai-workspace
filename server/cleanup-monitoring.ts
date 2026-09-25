import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { resolve, relative, sep, basename } from "node:path";
import { createHash } from "node:crypto";
import type { Store } from "./store.ts";
import {
  capturedAttentionEvidenceWhere,
  capturedInvestigationWhere,
  capturedMonitorSourceWhere,
  structuralOperationsWhere,
} from "./legacy-operations.ts";

type Row = { id: string; [key: string]: unknown };
export type CleanupManifest = {
  version: 1;
  database: string;
  records: Record<string, string[]>;
  cleanSeedRevisions: string[];
  files: string[];
  review: { kind: string; id: string; reason: string }[];
  external: string[];
};
const legacyKinds = ["monitors", "observations", "gaps"];
const allKinds = [
  "projects",
  "conversations",
  "messages",
  "documents",
  "revisions",
  "workItems",
  "repositories",
  "runs",
  "attention",
  "artifacts",
  "meta",
];
const safeId = (id: string) => /^[a-zA-Z0-9-]+$/.test(id);
function rows(store: Store, kind: string): Row[] {
  return store.db
    .prepare("SELECT data FROM records WHERE kind=?")
    .all(kind)
    .map((r) => JSON.parse(String(r.data)) as Row);
}
function contained(root: string, candidate: string) {
  const path = resolve(candidate);
  if (path !== resolve(root) && !path.startsWith(resolve(root) + sep))
    throw new Error("Cleanup path escapes its root");
  return path;
}
function scanSessionFiles(home: string, sessionId: string): string[] {
  if (!safeId(sessionId) || !existsSync(home)) return [];
  const found: string[] = [];
  const stack = [home];
  let visited = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (++visited > 10000)
        throw new Error("Native session inventory exceeds 10000 entries");
      const path = resolve(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile() && basename(path).includes(sessionId))
        found.push(path);
    }
  }
  return found;
}
function copiedEvidencePaths(root: string, monitorIds: Set<string>): string[] {
  if (!existsSync(root)) return [];
  const matches: string[] = [];
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const directory = stack.pop()!;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (++visited > 20000)
        throw new Error("Copied-evidence inventory exceeds 20000 entries");
      if (entry.isSymbolicLink()) continue;
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          ![
            ".git",
            "node_modules",
            "home-codex",
            "home-claude",
            "github",
            "login",
          ].includes(entry.name)
        )
          stack.push(path);
      } else if (
        entry.isFile() &&
        [
          "context.json",
          "events.jsonl",
          "result.json",
          "diagnostics.json",
        ].includes(entry.name) &&
        statSync(path).size <= 8_000_000
      ) {
        const content = readFileSync(path, "utf8");
        if (
          /"(?:monitors|observations|gaps)"\s*:/.test(content) ||
          content.includes("Evidence at capture:") ||
          [...monitorIds].some((id) => content.includes(id))
        )
          matches.push(path);
      }
    }
  }
  return matches;
}
const sourceKinds: Record<string, string> = {
  conversation: "conversations",
  run: "runs",
  attention: "attention",
};
export function inventoryMonitoring(
  store: Store,
  database: string,
  dataDir: string,
  executionDir: string,
  repositoryRoot: string,
): CleanupManifest {
  const records: Record<string, string[]> = {};
  const mark = (kind: string, id: string) =>
    (records[kind] ||= []).includes(id)
      ? false
      : (records[kind].push(id), true);
  const has = (kind: string, id: unknown) =>
    typeof id === "string" && (records[kind] || []).includes(id);
  const monitors = rows(store, "monitors");
  for (const kind of legacyKinds)
    for (const item of rows(store, kind)) mark(kind, item.id);
  for (const item of rows(store, "meta"))
    if (item.id.startsWith("monitoring:")) mark("meta", item.id);
  const attention = rows(store, "attention");
  for (const item of attention)
    if (item.kind === "incident" || has("monitors", item.subjectId))
      mark("attention", item.id);
  const review: CleanupManifest["review"] = [];
  const monitorIds = new Set(monitors.map((m) => m.id));
  // After cleanup completes, new content may legitimately contain these
  // phrases (for example in run output), so only monitor IDs identify evidence.
  const cleanupComplete =
    store.get("meta", "cleanup:operations-removal")?.value === "complete";
  const copiedEvidence = (value: unknown) => {
    const content = String(value || "");
    return (
      (!cleanupComplete &&
        (/"(?:monitors|observations|gaps)"\s*:/.test(content) ||
          content.includes("Evidence at capture:\n"))) ||
      [...monitorIds].some((id) => content.includes(id))
    );
  };
  const monitorSource = (value: unknown) =>
    Array.isArray(value) &&
    value.some((source) => {
      if (!source || typeof source !== "object") return false;
      if (source.kind === "monitor") return true;
      if (source.kind !== "attention") return false;
      const evidence = String(source.evidence || "");
      return (
        has("attention", source.id) ||
        (!cleanupComplete &&
          evidence.includes("\nMonitor ") &&
          evidence.includes("\nObserved status:"))
      );
    });
  const works = rows(store, "workItems");
  for (const item of works) {
    const description = String(item.description || "");
    const captured =
      description.includes("Evidence at capture:") &&
      description.includes("Observed status:") &&
      !cleanupComplete;
    if (
      captured ||
      monitorSource(item.sources) ||
      monitors.some(
        (monitor) =>
          item.projectId === monitor.projectId &&
          item.title === `Investigate ${monitor.name}`,
      )
    ) {
      mark("workItems", item.id);
      review.push({
        kind: "workItems",
        id: item.id,
        reason:
          "Captured monitor investigation; export useful decisions and links before applying",
      });
    } else if ([...monitorIds].some((id) => description.includes(id))) {
      review.push({
        kind: "workItems",
        id: item.id,
        reason: "Mentions a removed monitor ID; review for copied evidence",
      });
    }
  }
  const conversations = rows(store, "conversations");
  for (const conversation of conversations)
    if (monitorSource(conversation.sources)) {
      mark("conversations", conversation.id);
      review.push({
        kind: "conversations",
        id: conversation.id,
        reason:
          "Captured monitor source; export useful decisions and links before applying",
      });
    }
  const runs = rows(store, "runs");
  for (const run of runs)
    if (copiedEvidence(run.output) || copiedEvidence(run.checkpoint)) {
      if (typeof run.workItemId === "string") mark("workItems", run.workItemId);
      else if (typeof run.conversationId === "string")
        mark("conversations", run.conversationId);
      else mark("runs", run.id);
      review.push({
        kind: "runs",
        id: run.id,
        reason:
          "Contains copied monitor evidence; export useful decisions and links",
      });
    }
  // Fix / Ask agent sources copy the evidence of the conversation, run or
  // attention item they reference, and plan chats belong to their work item.
  const derived = (value: unknown) =>
    Array.isArray(value) &&
    value.some(
      (source) =>
        source &&
        typeof source === "object" &&
        has(sourceKinds[source.kind], source.id),
    );
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of works)
      if (!has("workItems", item.id) && derived(item.sources)) {
        mark("workItems", item.id);
        changed = true;
        review.push({
          kind: "workItems",
          id: item.id,
          reason:
            "Created from a monitor investigation source; export decisions and links",
        });
      }
    for (const item of works)
      if (
        has("workItems", item.id) &&
        typeof item.conversationId === "string" &&
        mark("conversations", item.conversationId)
      )
        changed = true;
    for (const conv of conversations)
      if (!has("conversations", conv.id) && derived(conv.sources)) {
        mark("conversations", conv.id);
        changed = true;
        review.push({
          kind: "conversations",
          id: conv.id,
          reason:
            "Started from a monitor investigation source; export decisions and links",
        });
      }
    for (const item of works)
      if (
        !has("workItems", item.id) &&
        Array.isArray(item.dependsOn) &&
        item.dependsOn.some((id) => has("workItems", id))
      ) {
        mark("workItems", item.id);
        changed = true;
        review.push({
          kind: "workItems",
          id: item.id,
          reason:
            "Downstream of monitor investigation; export decisions and links",
        });
      }
    for (const run of runs)
      if (
        has("workItems", run.workItemId) ||
        has("conversations", run.conversationId)
      )
        if (mark("runs", run.id)) changed = true;
    for (const item of attention)
      if (
        (has("workItems", item.subjectId) ||
          has("runs", item.subjectId) ||
          has("conversations", item.subjectId)) &&
        mark("attention", item.id)
      )
        changed = true;
    for (const conv of conversations)
      if (has("runs", conv.diagnosticRunId))
        if (mark("conversations", conv.id)) {
          changed = true;
          review.push({
            kind: "conversations",
            id: conv.id,
            reason:
              "Captured affected run diagnostics; export useful decisions and links",
          });
        }
  }
  for (const item of rows(store, "messages"))
    if (
      has("conversations", item.conversationId) ||
      has("runs", item.runId) ||
      copiedEvidence(item.content)
    )
      mark("messages", item.id);
  for (const item of rows(store, "revisions")) {
    if (
      Array.isArray(item.sourceMessageIds) &&
      item.sourceMessageIds.some((id) => has("messages", id))
    ) {
      mark("revisions", item.id);
      review.push({
        kind: "revisions",
        id: item.id,
        reason:
          "Sources include deleted conversation messages; export clean decisions",
      });
    }
  }
  const revisions = rows(store, "revisions");
  const cleanSeedRevisions = revisions
    .filter(
      (r) =>
        r.documentId === "workspace-vision" &&
        String(r.content || "").includes(
          "## Operations\nObserve HTTP endpoints",
        ),
    )
    .map((r) => r.id);
  for (const id of cleanSeedRevisions)
    review.push({
      kind: "revisions",
      id,
      reason:
        "Clean obsolete operations section from seeded vision while retaining decisions and links",
    });
  for (const item of revisions)
    if (
      !cleanSeedRevisions.includes(item.id) &&
      !has("revisions", item.id) &&
      ([...monitorIds].some((id) => String(item.content || "").includes(id)) ||
        (!cleanupComplete &&
          String(item.content || "").includes("Evidence at capture:\n")))
    ) {
      mark("revisions", item.id);
      review.push({
        kind: "revisions",
        id: item.id,
        reason:
          "Contains captured monitor evidence; export clean decisions and links",
      });
    }
  for (const doc of rows(store, "documents"))
    if (
      revisions
        .filter((r) => r.documentId === doc.id)
        .every((r) => has("revisions", r.id)) &&
      revisions.some((r) => r.documentId === doc.id)
    )
      mark("documents", doc.id);
  for (const item of rows(store, "artifacts")) {
    const path = String(item.path || "");
    const file = safeId(path)
      ? lstatSync(resolve(dataDir, "artifacts", path), {
          throwIfNoEntry: false,
        })
      : undefined;
    const evidence =
      file?.isFile() &&
      file.size <= 8_000_000 &&
      copiedEvidence(readFileSync(resolve(dataDir, "artifacts", path), "utf8"));
    if (
      has("runs", item.runId) ||
      has("workItems", item.workItemId) ||
      evidence
    ) {
      mark("artifacts", item.id);
      if (evidence)
        review.push({
          kind: "artifacts",
          id: item.id,
          reason:
            "Contains copied monitor evidence; export useful decisions and links",
        });
    }
  }
  for (const item of attention)
    if (
      has("workItems", item.subjectId) ||
      has("runs", item.subjectId) ||
      has("conversations", item.subjectId)
    )
      mark("attention", item.id);
  for (const item of rows(store, "meta")) {
    if (!String(item.id).startsWith("preview-")) continue;
    try {
      if (has("artifacts", JSON.parse(String(item.value)).artifactId))
        mark("meta", item.id);
    } catch {
      /* unrelated malformed metadata is left for its owner */
    }
  }
  const files: string[] = [];
  for (const artifact of rows(store, "artifacts"))
    if (has("artifacts", artifact.id)) {
      const path = String(artifact.path || "");
      if (!safeId(path))
        throw new Error(`Unsafe artifact path for ${artifact.id}`);
      files.push(
        contained(
          resolve(dataDir, "artifacts"),
          resolve(dataDir, "artifacts", path),
        ),
      );
    }
  const keys = new Set<string>();
  for (const work of works)
    if (has("workItems", work.id) && safeId(work.id)) keys.add(work.id);
  for (const conv of conversations)
    if (has("conversations", conv.id) && safeId(conv.id)) keys.add(conv.id);
  for (const run of runs)
    if (has("runs", run.id)) {
      const key = String(run.workItemId || run.conversationId || run.id);
      if (!safeId(key) || !safeId(run.id))
        throw new Error("Unsafe execution key");
      files.push(
        contained(executionDir, resolve(executionDir, key, "runs", run.id)),
      );
      const session = String(run.sessionId || "");
      if (session) {
        const home = resolve(executionDir, key, `home-${run.harness}`);
        const sessions =
          run.harness === "codex"
            ? resolve(home, ".codex", "sessions")
            : resolve(home, ".claude", "projects");
        files.push(...scanSessionFiles(sessions, session));
      }
    }
  for (const key of keys)
    files.push(contained(executionDir, resolve(executionDir, key, "repo")));
  for (const root of [dataDir, executionDir, repositoryRoot])
    for (const path of copiedEvidencePaths(root, monitorIds))
      if (
        !files.some(
          (deleted) => path === deleted || path.startsWith(deleted + sep),
        )
      )
        review.push({
          kind: "file",
          id: path,
          reason:
            "Possible copied diagnostic evidence; inspect and explicitly remove or document retention",
        });
  const external = [
    "Owner-created copies of .local/ or data/",
    "Server backup archives and /var/backups/ai-workspace",
    ".before-restore-* directories",
    "Off-host copies and snapshots",
    "External cron, systemd, and other scheduler commands",
    `Generated or copied material in ${resolve(repositoryRoot)}`,
  ];
  return {
    version: 1,
    database: resolve(database),
    records,
    cleanSeedRevisions,
    files: [...new Set(files)].sort(),
    review,
    external,
  };
}
export function applyMonitoringCleanup(
  store: Store,
  manifest: CleanupManifest,
  dataDir: string,
  executionDir: string,
) {
  if (manifest.version !== 1) throw new Error("Unsupported cleanup manifest");
  const roots = [resolve(dataDir, "artifacts"), resolve(executionDir)];
  const wasComplete =
    store.get("meta", "cleanup:operations-removal")?.value === "complete";
  const files = manifest.files.map((path) => {
    const normalized = resolve(path);
    if (path !== normalized || path.split(sep).includes(".."))
      throw new Error("Manifest contains a noncanonical path");
    const root = roots.find(
      (candidate) =>
        normalized !== candidate && normalized.startsWith(candidate + sep),
    );
    if (!root) throw new Error("Manifest contains an out-of-scope path");
    if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`Refusing symbolic link root ${root}`);
    let parent = root;
    for (const component of relative(root, normalized)
      .split(sep)
      .slice(0, -1)) {
      parent = resolve(parent, component);
      if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`Refusing symbolic link ancestor ${parent}`);
    }
    return normalized;
  });
  store.transaction(() => {
    store.db.exec("PRAGMA secure_delete=ON");
    for (const [kind, ids] of Object.entries(manifest.records)) {
      if (![...allKinds, ...legacyKinds].includes(kind))
        throw new Error("Unknown record kind");
      for (const id of ids)
        store.db
          .prepare("DELETE FROM records WHERE kind=? AND id=?")
          .run(kind, id);
    }
    for (const id of manifest.cleanSeedRevisions) {
      const revision = rows(store, "revisions").find((r) => r.id === id);
      if (!revision || revision.documentId !== "workspace-vision") continue;
      const content = String(revision.content || "")
        .replace(/\n\n## Operations\n[\s\S]*?(?=\n\n## Milestones)/, "")
        .replace(
          "2. Operational visibility for this workspace, an existing app, and a scheduled job.\n3. Native harness integration",
          "2. Native harness integration",
        );
      store.db
        .prepare(
          "UPDATE records SET data=json_set(data,'$.content',?) WHERE kind='revisions' AND id=?",
        )
        .run(content, id);
    }
    for (const doc of rows(store, "documents")) {
      const remaining = rows(store, "revisions").filter(
        (r) => r.documentId === doc.id,
      );
      if (
        remaining.length &&
        Number(doc.revision) !==
          Math.max(...remaining.map((r) => Number(r.number)))
      )
        store.db
          .prepare(
            "UPDATE records SET data=json_set(data,'$.revision',?) WHERE kind='documents' AND id=?",
          )
          .run(Math.max(...remaining.map((r) => Number(r.number))), doc.id);
    }
    for (const work of rows(store, "workItems"))
      if (
        Array.isArray(work.documentIds) &&
        work.documentIds.some((id) =>
          (manifest.records.documents || []).includes(id),
        )
      )
        store.db
          .prepare(
            "UPDATE records SET data=json_set(data,'$.documentIds',json(?)) WHERE kind='workItems' AND id=?",
          )
          .run(
            JSON.stringify(
              work.documentIds.filter(
                (id) => !(manifest.records.documents || []).includes(id),
              ),
            ),
            work.id,
          );
    for (const conversation of rows(store, "conversations"))
      if (
        (manifest.records.documents || []).includes(
          String(conversation.documentId || ""),
        )
      )
        store.db
          .prepare(
            "UPDATE records SET data=json_remove(data,'$.documentId') WHERE kind='conversations' AND id=?",
          )
          .run(conversation.id);
    store.db
      .prepare(
        "INSERT INTO records(kind,id,data) VALUES('meta','cleanup:operations-removal',?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(
        JSON.stringify({
          id: "cleanup:operations-removal",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          value: "files-pending",
        }),
      );
  });
  store.db.exec(
    "PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE)",
  );
  for (const path of files) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry) {
      if (entry.isSymbolicLink())
        throw new Error(`Refusing symbolic link ${path}`);
      rmSync(path, { recursive: true, force: true });
    }
  }
  store.db.exec(
    "PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE)",
  );
  const deleted = (kind: string, id: unknown) =>
    typeof id === "string" && (manifest.records[kind] || []).includes(id);
  const linked: string[] = [];
  if (
    rows(store, "runs").some(
      (r) =>
        deleted("workItems", r.workItemId) ||
        deleted("conversations", r.conversationId),
    )
  )
    linked.push("runs");
  if (
    rows(store, "messages").some(
      (r) =>
        deleted("conversations", r.conversationId) || deleted("runs", r.runId),
    )
  )
    linked.push("messages");
  if (
    rows(store, "revisions").some(
      (r) =>
        deleted("documents", r.documentId) ||
        (Array.isArray(r.sourceMessageIds) &&
          r.sourceMessageIds.some((id) => deleted("messages", id))),
    )
  )
    linked.push("revisions");
  const deletedSource = (value: unknown) =>
    Array.isArray(value) &&
    value.some(
      (source) =>
        source &&
        typeof source === "object" &&
        deleted(sourceKinds[source.kind], source.id),
    );
  if (
    rows(store, "workItems").some(
      (r) =>
        (Array.isArray(r.dependsOn) &&
          r.dependsOn.some((id) => deleted("workItems", id))) ||
        (Array.isArray(r.documentIds) &&
          r.documentIds.some((id) => deleted("documents", id))) ||
        deleted("conversations", r.conversationId) ||
        deletedSource(r.sources),
    )
  )
    linked.push("workItems");
  if (rows(store, "conversations").some((r) => deletedSource(r.sources)))
    linked.push("conversations");
  if (
    rows(store, "artifacts").some(
      (r) => deleted("runs", r.runId) || deleted("workItems", r.workItemId),
    )
  )
    linked.push("artifacts");
  if (
    rows(store, "attention").some((r) =>
      ["workItems", "runs", "conversations", "monitors"].some((kind) =>
        deleted(kind, r.subjectId),
      ),
    )
  )
    linked.push("attention");
  const legacy = store.db
    .prepare(
      `SELECT 1 FROM records WHERE ${structuralOperationsWhere} OR (${capturedMonitorSourceWhere})${wasComplete ? "" : ` OR (${capturedInvestigationWhere}) OR (${capturedAttentionEvidenceWhere})`} LIMIT 1`,
    )
    .get();
  if (linked.length || legacy)
    throw new Error(
      `Cleanup incomplete: remaining relationships ${linked.join(", ") || "legacy records"}`,
    );
  store.db
    .prepare(
      "UPDATE records SET data=json_set(data,'$.value','complete') WHERE kind='meta' AND id='cleanup:operations-removal'",
    )
    .run();
}
export function manifestDigest(manifest: CleanupManifest) {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}
