// What project operations collect: high-churn, expendable observations in a
// file of their own, so the main database's size, vacuums and migrations stay
// as they are. Losing this file loses history and nothing else.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redact } from "../../contract/redact.ts";
import { restoreColumn } from "./schema.ts";
import { OperationsLogs } from "./logs.ts";
import { OperationsQueues } from "./queues.ts";
import { OperationsDeployments } from "./deployments.ts";
import { OperationsCatalogues } from "./catalogues.ts";

export const sampleRetentionMs = 7 * 24 * 60 * 60_000;
export const rollupRetentionMs = 400 * 24 * 60 * 60_000;
const schemaVersion = 1;
export interface OperationsSample {
  resourceId: string;
  checkId: string;
  at: string;
  /** The check's raw result, before any debounce. */
  status: "ok" | "degraded" | "down";
  value?: string | number;
  unit?: string;
  output?: string;
}
const hourOf = (at: string) => `${at.slice(0, 13)}:00:00.000Z`;

export class OperationsData {
  db: DatabaseSync;
  /** Collected log lines, kept beside these in a file of their own. */
  logs: OperationsLogs;
  /** Queue items, in this file: few, and replaced with each snapshot. */
  queues: OperationsQueues;
  /** Platform deployments and build logs, in this file too. */
  deployments: OperationsDeployments;
  /** Catalogues of operations, and what reads answered, in this file too. */
  catalogues: OperationsCatalogues;
  constructor(path = ":memory:") {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.logs = new OperationsLogs(
      path === ":memory:" ? path : path.replace(/\.sqlite$/, "-logs.sqlite"),
    );
    this.db.exec(
      `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;`,
    );
    const version = Number(
      this.db.prepare("PRAGMA user_version").get()!.user_version,
    );
    if (version > schemaVersion)
      throw new Error(
        `Operations data is version ${version}, newer than this code (version ${schemaVersion}).`,
      );
    restoreColumn(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS samples(connection_id TEXT NOT NULL,check_id TEXT NOT NULL,at TEXT NOT NULL,status TEXT NOT NULL,value TEXT,unit TEXT,output TEXT);
      CREATE INDEX IF NOT EXISTS sample_times ON samples(at);
      CREATE INDEX IF NOT EXISTS sample_checks ON samples(connection_id,check_id,at);
      CREATE TABLE IF NOT EXISTS rollups(connection_id TEXT NOT NULL,check_id TEXT NOT NULL,hour TEXT NOT NULL,n INTEGER NOT NULL,ok_n INTEGER NOT NULL,degraded_n INTEGER NOT NULL,down_n INTEGER NOT NULL,PRIMARY KEY(connection_id,check_id,hour));
      PRAGMA user_version=${schemaVersion};`);
    this.queues = new OperationsQueues(this.db);
    this.deployments = new OperationsDeployments(this.db);
    this.catalogues = new OperationsCatalogues(this.db);
  }
  record(samples: OperationsSample[]) {
    const insert = this.db.prepare("INSERT INTO samples VALUES(?,?,?,?,?,?,?)");
    const rollup = this.db.prepare(
      `INSERT INTO rollups VALUES(?,?,?,1,?,?,?) ON CONFLICT(connection_id,check_id,hour) DO UPDATE SET
       n=n+1,ok_n=ok_n+excluded.ok_n,degraded_n=degraded_n+excluded.degraded_n,down_n=down_n+excluded.down_n`,
    );
    this.db.exec("BEGIN");
    try {
      for (const s of samples) {
        insert.run(
          s.resourceId,
          s.checkId,
          s.at,
          s.status,
          s.value === undefined ? null : String(s.value),
          s.unit ?? null,
          s.output === undefined ? null : redact(s.output).slice(0, 500),
        );
        rollup.run(
          s.resourceId,
          s.checkId,
          hourOf(s.at),
          s.status === "ok" ? 1 : 0,
          s.status === "degraded" ? 1 : 0,
          s.status === "down" ? 1 : 0,
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      // SQLite ends the transaction itself when, say, the disk is full.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** The share of each check's last 24 hours that passed, by check. */
  uptime(resourceId: string, at = Date.now()): Record<string, number> {
    const rows = this.db
      .prepare(
        "SELECT check_id, SUM(n) n, SUM(ok_n) ok FROM rollups WHERE connection_id=? AND hour>=? GROUP BY check_id",
      )
      .all(resourceId, hourOf(new Date(at - 24 * 3600_000).toISOString()));
    return Object.fromEntries(
      rows.map((r) => [String(r.check_id), Number(r.ok) / Number(r.n)]),
    );
  }
  samples(resourceId: string, checkId: string, limit = 100) {
    return this.db
      .prepare(
        "SELECT at,status,value,unit,output FROM samples WHERE connection_id=? AND check_id=? ORDER BY at DESC LIMIT ?",
      )
      .all(resourceId, checkId, Math.min(limit, 1000));
  }
  /**
   * Moves what was collected under one id to another, once, as the data
   * migration that made resources shared asks; `null` forgets it.
   */
  rekey(map: Record<string, string | null>) {
    const tables = [
      "samples",
      "rollups",
      "deployments",
      "build_logs",
      "queue_items",
      "operation_catalogues",
      "operation_outputs",
    ];
    for (const [from, to] of Object.entries(map)) {
      if (to === from) continue;
      if (!to) {
        this.forget(from);
        continue;
      }
      this.db.exec("BEGIN");
      try {
        for (const table of tables) {
          this.db
            .prepare(
              `UPDATE OR IGNORE ${table} SET connection_id=? WHERE connection_id=?`,
            )
            .run(to, from);
          this.db
            .prepare(`DELETE FROM ${table} WHERE connection_id=?`)
            .run(from);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }
  /** Forgets a removed resource's history. */
  forget(resourceId: string) {
    this.db
      .prepare("DELETE FROM samples WHERE connection_id=?")
      .run(resourceId);
    this.db
      .prepare("DELETE FROM rollups WHERE connection_id=?")
      .run(resourceId);
    this.logs.forget(resourceId);
    this.queues.forget(resourceId);
    this.deployments.forget(resourceId);
    this.catalogues.forget(resourceId);
  }
  prune(at = Date.now()) {
    this.db
      .prepare("DELETE FROM samples WHERE at<?")
      .run(new Date(at - sampleRetentionMs).toISOString());
    this.db
      .prepare("DELETE FROM rollups WHERE hour<?")
      .run(new Date(at - rollupRetentionMs).toISOString());
    this.queues.prune(at);
    this.catalogues.prune(at);
    this.logs.sweepSoon();
  }
  close() {
    this.db.close();
    this.logs.close();
  }
}
/** Removes expired observations, at start and hourly. */
export function startOperationsRetention(
  data: OperationsData,
  intervalMs = 60 * 60_000,
) {
  const prune = () => {
    try {
      data.prune();
    } catch (error) {
      console.error(`Operations retention: ${redact(String(error))}`);
    }
  };
  prune();
  const timer = setInterval(prune, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
