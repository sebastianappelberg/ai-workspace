// Forward-only data migrations for an installation that keeps its data across
// updates. Storage from before the rebuild is never imported. Each step runs in
// its own transaction and records its number in SQLite's user_version.
import { existsSync, rmSync } from "node:fs";
import { eventData, eventRetentionMs, type Store } from "./store.ts";
import { canonicalJson } from "./validation.ts";

export type Migration = (store: Store) => void;
export const migrations: Migration[] = [
  // 1. Settings gained the provider whose model new sessions start with.
  (store) => {
    const settings = store.get("settings", "settings");
    if (settings && !settings.defaultProvider)
      store.put("settings", { ...settings, defaultProvider: "codex" });
  },
  // 2. Runtime readiness is separate from application preview readiness.
  (store) => {
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("environments", { limit: 500, offset });
      for (const environment of rows)
        if (!environment.preview)
          store.put("environments", {
            ...environment,
            preview: {
              status:
                environment.status === "ready" && environment.services.length
                  ? "ready"
                  : "none",
            },
          });
      if (rows.length < 500) break;
    }
  },
  // 3. Projects the Workspace created without documents or repositories
  // lost those lists; every project has both, even when empty.
  (store) => {
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("projects", { limit: 500, offset });
      for (const project of rows)
        if (
          !Array.isArray(project.documents) ||
          !Array.isArray(project.repositories)
        )
          store.put("projects", {
            ...project,
            documents: project.documents ?? [],
            repositories: project.repositories ?? [],
          });
      if (rows.length < 500) break;
    }
  },
  // 4. Projects record who settled their environment definition. Existing
  // customized definitions count as the owner's, so no turn re-tunes them.
  (store) => {
    // The default as of this step, compared regardless of key order.
    const untouched = canonicalJson({
      version: 1,
      image: "workspace-agent:local",
      setup: "",
      start: "",
      test: "",
      ports: [5173],
      services: [],
      variables: {},
      idleMinutes: 60,
    });
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("projects", { limit: 500, offset });
      for (const project of rows)
        if (
          !project.scope &&
          !project.tuned &&
          canonicalJson(project.definition) !== untouched
        )
          store.put("projects", {
            ...project,
            tuned: { by: "owner", at: project.updatedAt ?? project.createdAt },
          });
      if (rows.length < 500) break;
    }
  },
  // 5. Artifact identities are independent of their display titles. Keep exact
  // version IDs and existing groupings; differently named plans stay separate.
  (store) => {
    const groups = new Map<string, string>();
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("artifacts", { limit: 500, offset });
      for (const a of rows) {
        const key = JSON.stringify([
          a.sessionId,
          a.kind,
          a.kind === "attachment" ? a.id : a.name,
        ]);
        const artifactId = groups.get(key) ?? a.id;
        groups.set(key, artifactId);
        const stream =
          a.kind === "summary"
            ? "summary"
            : a.kind === "review" && a.name === "Independent review"
              ? "review"
              : a.kind === "log" && a.name === "Project environment"
                ? "project-environment"
                : a.kind === "test"
                  ? a.name === "Pull request feedback"
                    ? "pull-request-feedback"
                    : a.name.startsWith("Environment validation: ")
                      ? `environment-validation:${a.name.slice("Environment validation: ".length)}`
                      : `test:${a.name}`
                  : undefined;
        store.db
          .prepare("UPDATE records SET data=? WHERE kind='artifacts' AND id=?")
          .run(
            JSON.stringify({ ...a, artifactId, ...(stream && { stream }) }),
            a.id,
          );
      }
      if (rows.length < 500) break;
    }
    store.db
      .exec(`CREATE INDEX artifact_versions ON records(kind,json_extract(data,'$.sessionId'),json_extract(data,'$.artifactId'));
      CREATE INDEX artifact_streams ON records(kind,json_extract(data,'$.sessionId'),json_extract(data,'$.stream'));`);
  },
  // 6. Project-scoped GitHub repository creation is durable work. Older code
  // must refuse this version rather than leave new operations unprocessed.
  () => {},
  // 7. Events are notifications kept for a retention period, not copies of
  // records: expired ones go, and the rest keep only identifying fields.
  (store) => {
    store.pruneEvents(new Date(Date.now() - eventRetentionMs).toISOString());
    const update = store.db.prepare("UPDATE events SET data=? WHERE cursor=?");
    for (let after = 0; ;) {
      const rows = store.db
        .prepare(
          "SELECT cursor, data FROM events WHERE cursor>? ORDER BY cursor LIMIT 500",
        )
        .all(after);
      for (const row of rows)
        update.run(
          JSON.stringify(eventData(JSON.parse(String(row.data)))),
          Number(row.cursor),
        );
      if (rows.length < 500) break;
      after = Number(rows.at(-1)!.cursor);
    }
  },
  // 8. Sessions turn on skills from the owner's library; existing sessions
  // start without any.
  (store) => {
    for (let offset = 0; ; offset += 500) {
      const rows = store.list("sessions", { limit: 500, offset });
      for (const session of rows)
        if (!Array.isArray(session.activeSkillIds))
          store.put("sessions", { ...session, activeSkillIds: [] });
      if (rows.length < 500) break;
    }
  },
];

export const dataVersion = (store: Store) =>
  Number(store.db.prepare("PRAGMA user_version").get()!.user_version);

/**
 * Brings the store to the code's version. Data written by newer code is refused
 * rather than guessed at. Before changing existing data, a copy is kept beside
 * the database as `<path>.pre-v<version>`.
 */
export function migrate(store: Store, path?: string, steps = migrations) {
  const version = dataVersion(store);
  if (version > steps.length)
    throw new Error(
      `Workbench data is version ${version}, newer than this code (version ${steps.length}). Update the workbench code before starting it.`,
    );
  if (version === steps.length) return { from: version, to: version };
  const empty = !store.db.prepare("SELECT 1 FROM records LIMIT 1").get();
  if (path && path !== ":memory:" && !empty) {
    const backup = `${path}.pre-v${version}`;
    if (existsSync(backup)) rmSync(backup);
    store.db.prepare("VACUUM INTO ?").run(backup);
  }
  for (let next = version; next < steps.length; next++)
    store.transaction(() => {
      steps[next](store);
      store.db.exec(`PRAGMA user_version=${next + 1}`);
    });
  return { from: version, to: steps.length };
}
