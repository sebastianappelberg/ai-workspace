// Forward-only data migrations for an installation that keeps its data across
// updates. Each step runs in its own transaction and records its number in
// SQLite's user_version.
import { existsSync, rmSync } from "node:fs";
import type { Store } from "./store.ts";

export type Migration = (store: Store) => void;
/**
 * The oldest data this code migrates. Releases up to d265074 bring older data
 * here; a new database starts at it.
 */
export const baseline = 16;
/** Steps after the baseline: `migrations[0]` brings data to `baseline + 1`. */
export const migrations: Migration[] = [
  (store) => {
    const settings = store.get("settings", "settings");
    if (settings && !settings.automation)
      store.put("settings", {
        ...settings,
        automation: { ...settings.providers[settings.defaultProvider] },
      });
  },
  // 18: a project's repositories become its sources, each with a profile, and
  // every `repositoryId` becomes `sourceId`. Ids are kept, so sessions, reads
  // and pending sessions point at the same source.
  (store) => {
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      !!v && typeof v === "object" && !Array.isArray(v);
    const renamed = <T>(o: T): T => {
      if (!isRecord(o) || !("repositoryId" in o)) return o;
      const { repositoryId, ...rest } = o;
      return (
        repositoryId === undefined ? rest : { ...rest, sourceId: repositoryId }
      ) as T;
    };
    const sources = (repositories: unknown) =>
      (Array.isArray(repositories) ? repositories : []).map((raw) => {
        const { id, name, remote, ...rest } = isRecord(raw) ? raw : {};
        return {
          id,
          name,
          profile: "git_source",
          remote,
          ...rest,
        };
      });
    // Fields a Workspace tool takes or recorded: create/update_project's
    // repositories and create_session/make_operable's repositoryId.
    const toolInput = (o: unknown) => {
      if (!isRecord(o)) return o;
      const { repositories, ...rest } = renamed(o);
      return repositories === undefined
        ? rest
        : { ...rest, sources: repositories };
    };
    rewrite(store, "projects", (p) => {
      const { repositories, ...rest } = p;
      return { ...rest, sources: sources(p.sources ?? repositories ?? []) };
    });
    rewrite(store, "sessions", renamed);
    rewrite(store, "environments", (e) =>
      e.upstream ? { ...e, upstream: renamed(e.upstream) } : e,
    );
    rewrite(store, "resources", (r) =>
      r.pendingSession
        ? { ...r, pendingSession: renamed(r.pendingSession) }
        : r,
    );
    rewrite(store, "operations", (o) =>
      o.kind === "repository-read"
        ? { ...o, input: renamed(o.input), result: renamed(o.result) }
        : o,
    );
    // Pending proposals apply with the names their action takes now; an
    // update_project one that changes repositories is refused as changed,
    // since what it saw is recorded under the old name.
    rewrite(store, "proposals", (p) => ({
      ...p,
      input: toolInput(p.input),
      ...(p.before !== undefined && { before: toolInput(p.before) }),
      ...(p.after !== undefined && { after: toolInput(p.after) }),
    }));
    // Undo replays a recorded Workspace action with the current names.
    rewrite(store, "actions", (a) => {
      const undo = isRecord(a.undo) ? a.undo : undefined;
      const applied = isRecord(a.applied) ? a.applied : undefined;
      return {
        ...a,
        ...(undo && { undo: { ...undo, input: toolInput(undo.input) } }),
        ...(applied?.fields !== undefined && {
          applied: { ...applied, fields: toolInput(applied.fields) },
        }),
      };
    });
  },
  // 19: Antigravity joins the harnesses. Settings get its provider default,
  // with no model yet, so the catalog's preferred model fills it in.
  (store) => {
    const settings = store.get("settings", "settings");
    if (settings?.providers && !settings.providers.antigravity)
      store.put("settings", {
        ...settings,
        providers: {
          ...settings.providers,
          antigravity: { harness: "antigravity", model: "", effort: "high" },
        },
      });
  },
  // 20: Independent review model is stored per project session like the coding
  // model; existing non-Workspace sessions snapshot the current Settings review
  // model so later Settings changes leave them as they were.
  (store) => {
    const settings = store.get("settings", "settings");
    if (!settings?.review) return;
    const workspaceProjects = new Set(
      store
        .all("projects")
        .filter((p) => !!p.scope)
        .map((p) => p.id),
    );
    rewrite(store, "sessions", (s) =>
      s.reviewModel || workspaceProjects.has(String(s.projectId))
        ? s
        : { ...s, reviewModel: { ...settings.review } },
    );
  },
];

/**
 * Rewrites every record of a kind in place, keeping its `updatedAt`: a
 * migration renames what is stored, it changes nothing that happened.
 */
function rewrite(
  store: Store,
  kind: string,
  change: (value: Record<string, unknown>) => Record<string, unknown>,
) {
  const rows = store.db
    .prepare("SELECT id, data FROM records WHERE kind=?")
    .all(kind) as { id: string; data: string }[];
  const update = store.db.prepare(
    "UPDATE records SET data=? WHERE kind=? AND id=?",
  );
  for (const row of rows) {
    const data = JSON.stringify(change(JSON.parse(row.data)));
    if (data !== row.data) update.run(data, kind, row.id);
  }
}

export const dataVersion = (store: Store) =>
  Number(store.db.prepare("PRAGMA user_version").get()!.user_version);

/**
 * Brings the store to the code's version. Data written by newer code, and data
 * older than the baseline, is refused rather than guessed at. Before changing
 * existing data, a copy is kept beside the database as `<path>.pre-v<version>`.
 */
export function migrate(
  store: Store,
  path?: string,
  steps = migrations,
  base = baseline,
) {
  const from = dataVersion(store),
    to = base + steps.length;
  if (from > to)
    throw new Error(
      `Workbench data is version ${from}, newer than this code (version ${to}). Update the workbench code before starting it.`,
    );
  if (from === to) return { from, to };
  const empty = !store.db.prepare("SELECT 1 FROM records LIMIT 1").get();
  let version = from;
  if (version < base) {
    if (!empty)
      throw new Error(
        `Workbench data is version ${from}, older than this code migrates (version ${base}). Start release d265074 once to bring it to version ${base}, then update.`,
      );
    store.db.exec(`PRAGMA user_version=${base}`);
    version = base;
  }
  if (path && path !== ":memory:" && !empty) {
    const backup = `${path}.pre-v${version}`;
    if (existsSync(backup)) rmSync(backup);
    store.db.prepare("VACUUM INTO ?").run(backup);
  }
  for (; version < to; version++)
    store.transaction(() => {
      steps[version - base](store);
      store.db.exec(`PRAGMA user_version=${version + 1}`);
    });
  return { from, to };
}
