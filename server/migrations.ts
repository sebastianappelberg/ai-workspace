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
];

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
