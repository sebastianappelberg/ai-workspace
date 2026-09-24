import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Entity, Tables } from "../shared/types.ts";
import { legacyOperationsWhere } from "./legacy-operations.ts";
export const now = () => new Date().toISOString();
export const entity = (id: string = randomUUID()): Entity => ({
  id,
  createdAt: now(),
  updatedAt: now(),
});
export class Store {
  db: DatabaseSync;
  /** Notified after every write, so open pages can refresh promptly. */
  readonly listeners = new Set<() => void>();
  notify() {
    for (const listener of this.listeners) listener();
  }
  constructor(path = ":memory:", options: { allowLegacy?: boolean } = {}) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    const fresh = !this.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'",
      )
      .get();
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL); INSERT INTO schema_version SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM schema_version);",
    );
    if (fresh)
      this.put("meta", {
        ...entity("cleanup:operations-removal"),
        value: "complete",
      });
    if (!options.allowLegacy) {
      const legacy = this.db
        .prepare(`SELECT 1 FROM records WHERE ${legacyOperationsWhere} LIMIT 1`)
        .get();
      const pending = this.db
        .prepare(
          "SELECT json_extract(data,'$.value') AS status FROM records WHERE kind='meta' AND id='cleanup:operations-removal'",
        )
        .get() as { status?: string } | undefined;
      if (legacy || (pending && pending.status !== "complete")) {
        this.db.close();
        throw new Error(
          "Operations removal cleanup is required before opening this database; see docs/operations-removal.md",
        );
      }
    }
  }
  list<K extends keyof Tables>(kind: K): Tables[K][] {
    return this.db
      .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((r) => JSON.parse(String(r.data)));
  }
  get<K extends keyof Tables>(kind: K, id: string): Tables[K] | undefined {
    const row = this.db
      .prepare("SELECT data FROM records WHERE kind=? AND id=?")
      .get(kind, id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  require<K extends keyof Tables>(kind: K, id: string): Tables[K] {
    const result = this.get(kind, id);
    if (!result) throw new Error(`${kind} not found`);
    return result;
  }
  put<K extends keyof Tables>(kind: K, value: Tables[K]): Tables[K] {
    value = { ...value, updatedAt: now() };
    this.db
      .prepare(
        "INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(kind, value.id, JSON.stringify(value));
    // Metadata writes (sessions, worker liveness) are not workspace changes.
    if (kind !== "meta") this.notify();
    return value;
  }
  remove(kind: keyof Tables, id: string) {
    this.db.prepare("DELETE FROM records WHERE kind=? AND id=?").run(kind, id);
    if (kind !== "meta") this.notify();
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
