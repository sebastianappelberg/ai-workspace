// Production log lines collected from apps, in a file of their own: the largest
// and most expendable thing operations keep, left out of backups. Losing the
// file loses history, and apps send what they still hold again. Everything here
// runs on the application's event loop, so reads are indexed and bounded, and
// large deletions happen in small batches.
import { DatabaseSync } from "node:sqlite";
import { restoreColumn } from "./schema.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redact } from "../../contract/redact.ts";
import { secretKey } from "../../contract/redact.ts";
import {
  logFloors,
  type LogLine,
  type LogSeverity,
} from "../../contract/operations.ts";

export const logRetentionMs = 14 * 24 * 60 * 60_000;
export const logCapBytes = 1024 * 1024 * 1024;
const sweepBatch = 1_000;
export interface CollectedLine {
  cursor: string;
  time: string;
  severity: number;
  severityText?: string;
  body: string;
  attributes?: Record<string, string>;
}
export interface LogQuery {
  from?: string;
  to?: string;
  severity?: LogSeverity;
  q?: string;
  /** Pages: older than this line, or newer for a live tail. */
  before?: number;
  after?: number;
  limit?: number;
}
type Row = Record<string, any>;
const line = (r: Row): LogLine => ({
  id: Number(r.id),
  resourceId: String(r.connection_id),
  time: String(r.time),
  severity: Number(r.severity),
  ...(r.severity_text && { severityText: String(r.severity_text) }),
  body: String(r.body),
  ...(r.attributes && { attributes: JSON.parse(String(r.attributes)) }),
  ...(r.gap ? { gap: true } : {}),
  ...(r.gap_from && { gapFrom: String(r.gap_from) }),
});
/**
 * Attributes as stored: each value redacted by itself, because redacting the
 * serialized text would remove the quotes JSON needs. A value under a name that
 * means a credential is withheld whatever it looks like.
 */
const safeAttributes = (attributes: Record<string, string>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(attributes).map(([name, value]) => [
        redact(name),
        secretKey.test(name) && value ? "[redacted]" : redact(value),
      ]),
    ),
  );
/** One word for the search index, so a search only ever walks its own lines. */
const scopeOf = (resourceId: string) =>
  `c${resourceId.replace(/[^\p{L}\p{N}]/gu, "")}`;
const scopeQuery = (resourceId: string) => `scope:"${scopeOf(resourceId)}"`;
/**
 * The owner's words as a search: every word must appear, each matching as a
 * prefix, and "quoted words" together. Nothing they type is search syntax.
 */
function searchTerms(q: string): string | undefined {
  const terms = [...q.matchAll(/"([^"]*)"|(\S+)/g)]
    .map((m) => m[1] ?? m[2])
    .filter((term) => /[\p{L}\p{N}]/u.test(term))
    .map((term) => `"${term.replaceAll('"', '""')}"*`);
  return terms.length
    ? `{body attributes}:(${terms.join(" AND ")})`
    : undefined;
}

export class OperationsLogs {
  db: DatabaseSync;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(path = ":memory:") {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;",
    );
    restoreColumn(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS log_lines(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id TEXT NOT NULL,
        cursor TEXT NOT NULL,
        time TEXT NOT NULL,
        received_at TEXT NOT NULL,
        severity INTEGER NOT NULL,
        severity_text TEXT,
        body TEXT NOT NULL,
        attributes TEXT,
        gap INTEGER NOT NULL DEFAULT 0,
        gap_from TEXT);
      -- A line sent again has the same cursor and time. A cursor an app reused
      -- for a new line doesn't, so that line isn't lost.
      CREATE UNIQUE INDEX IF NOT EXISTS log_identity ON log_lines(connection_id,time,cursor);
      CREATE INDEX IF NOT EXISTS log_order ON log_lines(connection_id,id);
      -- Warnings and errors are rare, so finding them mustn't walk every line.
      CREATE INDEX IF NOT EXISTS log_warnings ON log_lines(connection_id,id) WHERE severity>=${logFloors.warn};
      CREATE INDEX IF NOT EXISTS log_errors ON log_lines(connection_id,id) WHERE severity>=${logFloors.error};
      CREATE VIRTUAL TABLE IF NOT EXISTS log_search USING fts5(scope,body,attributes,content='',contentless_delete=1);
      CREATE TABLE IF NOT EXISTS log_cursors(connection_id TEXT PRIMARY KEY,cursor TEXT NOT NULL,time TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS log_forgotten(connection_id TEXT PRIMARY KEY);`);
  }
  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN");
    try {
      const value = work();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      // SQLite ends the transaction itself when, say, the disk is full.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Where to carry on from; kept with the lines, so the two can't disagree. */
  cursor(resourceId: string): string | undefined {
    const row = this.db
      .prepare("SELECT cursor FROM log_cursors WHERE connection_id=?")
      .get(resourceId);
    return row ? String(row.cursor) : undefined;
  }
  /** Starts over, for a connection now pointing somewhere else. */
  resetCursor(resourceId: string) {
    this.db
      .prepare("DELETE FROM log_cursors WHERE connection_id=?")
      .run(resourceId);
  }
  /**
   * Records one page and the cursor after it, all or nothing. Returns how many
   * lines were new: a page sent twice records nothing twice.
   */
  add(
    resourceId: string,
    page: { lines: CollectedLine[]; gap?: boolean },
    at = new Date().toISOString(),
  ): number {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO log_lines(connection_id,cursor,time,received_at,severity,severity_text,body,attributes,gap,gap_from)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    );
    const search = this.db.prepare(
      "INSERT INTO log_search(rowid,scope,body,attributes) VALUES(?,?,?,?)",
    );
    const scope = scopeOf(resourceId);
    return this.transaction(() => {
      const known = this.db
        .prepare("SELECT cursor,time FROM log_cursors WHERE connection_id=?")
        .get(resourceId);
      const first = page.lines[0];
      // A gap only means something when there was a place to resume from. It
      // has the top severity, so filters keep it in view.
      if (page.gap && known)
        insert.run(
          resourceId,
          `gap:${first?.cursor ?? at}`,
          first?.time ?? at,
          at,
          logFloors.fatal,
          null,
          "",
          null,
          1,
          String(known.time),
        );
      let added = 0;
      for (const l of page.lines) {
        const body = redact(l.body);
        const attributes = l.attributes ? safeAttributes(l.attributes) : null;
        const { changes, lastInsertRowid } = insert.run(
          resourceId,
          l.cursor,
          l.time,
          at,
          l.severity,
          l.severityText ?? null,
          body,
          attributes,
          0,
          null,
        );
        if (!changes) continue;
        added++;
        search.run(lastInsertRowid, scope, body, attributes);
      }
      const last = page.lines.at(-1);
      if (last)
        this.db
          .prepare(
            `INSERT INTO log_cursors VALUES(?,?,?) ON CONFLICT(connection_id) DO UPDATE SET cursor=excluded.cursor,time=excluded.time`,
          )
          .run(resourceId, last.cursor, last.time);
      // Nothing left to resume from: start from whatever the app next holds.
      else if (page.gap) this.resetCursor(resourceId);
      return added;
    });
  }
  /**
   * The ids a time range covers, found through the time index so a range long
   * ago doesn't walk everything newer. Ids follow arrival and times follow the
   * app's clock, so a line whose clock jumped can fall outside its range.
   */
  private bounds(resourceId: string, from?: string, to?: string) {
    const edge = (kind: "MIN" | "MAX", time: string) => {
      const [compare, order] = kind === "MAX" ? ["<=", "DESC"] : [">=", "ASC"];
      const nearest = this.db
        .prepare(
          `SELECT time FROM log_lines INDEXED BY log_identity WHERE connection_id=? AND time${compare}? ORDER BY time ${order} LIMIT 1`,
        )
        .get(resourceId, time);
      if (!nearest) return undefined;
      const row = this.db
        .prepare(
          `SELECT ${kind}(id) id FROM log_lines INDEXED BY log_identity WHERE connection_id=? AND time=?`,
        )
        .get(resourceId, String(nearest.time));
      return Number(row!.id);
    };
    const low = from ? edge("MIN", from) : undefined;
    const high = to ? edge("MAX", to) : undefined;
    return {
      low: low ?? (from ? Infinity : 0),
      high: high ?? (to ? -Infinity : Number.MAX_SAFE_INTEGER),
    };
  }
  private queryOne(resourceId: string, b: LogQuery, limit: number): Row[] {
    const { low, high } = this.bounds(resourceId, b.from, b.to);
    if (low > high) return [];
    // Inclusive ids that can match; the tail reads upward, everything else down.
    const least = Math.max(low, b.after === undefined ? 0 : b.after + 1);
    const most = Math.min(high, b.before === undefined ? high : b.before - 1);
    if (least > most) return [];
    const direction = b.after === undefined ? "DESC" : "ASC";
    // The floor is a number from `logFloors`, written out so the partial
    // indexes apply.
    const floor = b.severity ? `AND l.severity>=${logFloors[b.severity]}` : "";
    const times = [
      ...(b.from ? ["AND l.time>=?"] : []),
      ...(b.to ? ["AND l.time<=?"] : []),
    ].join(" ");
    const timeValues = [...(b.from ? [b.from] : []), ...(b.to ? [b.to] : [])];
    if (b.q !== undefined) {
      const terms = searchTerms(b.q);
      if (!terms) return [];
      return this.db
        .prepare(
          `SELECT l.* FROM log_search CROSS JOIN log_lines l ON l.id=log_search.rowid
           WHERE log_search MATCH ? AND log_search.rowid>=? AND log_search.rowid<=?
           AND l.connection_id=? ${floor} ${times}
           ORDER BY log_search.rowid ${direction} LIMIT ?`,
        )
        .all(
          `${scopeQuery(resourceId)} AND ${terms}`,
          least,
          most,
          resourceId,
          ...timeValues,
          limit,
        );
    }
    return this.db
      .prepare(
        `SELECT l.* FROM log_lines l WHERE l.connection_id=? AND l.id>=? AND l.id<=? ${floor} ${times}
         ORDER BY l.id ${direction} LIMIT ?`,
      )
      .all(resourceId, least, most, ...timeValues, limit);
  }
  /**
   * A page of the named connections' lines, oldest first. `more` means there
   * are lines beyond it: older, or newer for a live tail.
   */
  query(
    resourceIds: string[],
    b: LogQuery,
  ): { lines: LogLine[]; more: boolean } {
    const limit = Math.min(Math.max(b.limit ?? 200, 1), 500);
    const upward = b.after !== undefined;
    const rows = resourceIds
      .flatMap((id) => this.queryOne(id, b, limit + 1))
      .sort((x, y) =>
        upward ? Number(x.id) - Number(y.id) : Number(y.id) - Number(x.id),
      );
    const page = rows.slice(0, limit).map(line);
    return {
      lines: upward ? page : page.reverse(),
      more: rows.length > limit,
    };
  }
  /** Stops showing a removed connection's lines at once; `sweep` removes them. */
  forget(resourceId: string) {
    this.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO log_forgotten VALUES(?)")
        .run(resourceId);
      this.resetCursor(resourceId);
    });
    this.sweepSoon();
  }
  /** Bytes in use, not counting pages free for reuse. */
  usedBytes() {
    const value = (name: string) =>
      Number(Object.values(this.db.prepare(`PRAGMA ${name}`).get()!)[0]);
    return (value("page_count") - value("freelist_count")) * value("page_size");
  }
  private remove(ids: number[]) {
    const lines = this.db.prepare("DELETE FROM log_lines WHERE id=?");
    const search = this.db.prepare("DELETE FROM log_search WHERE rowid=?");
    this.transaction(() => {
      for (const id of ids) {
        lines.run(id);
        search.run(id);
      }
    });
  }
  /**
   * One batch of removals: forgotten connections, then expired lines, then the
   * oldest lines while over the cap. Returns whether there may be more to do.
   */
  sweep(at = Date.now(), capBytes = logCapBytes): boolean {
    const ids = (rows: Row[]) => rows.map((r) => Number(r.id));
    const forgotten = this.db
      .prepare("SELECT connection_id FROM log_forgotten LIMIT 1")
      .get();
    if (forgotten) {
      const batch = ids(
        this.db
          .prepare(
            "SELECT id FROM log_lines WHERE connection_id=? ORDER BY id LIMIT ?",
          )
          .all(String(forgotten.connection_id), sweepBatch),
      );
      if (batch.length) this.remove(batch);
      else
        this.db
          .prepare("DELETE FROM log_forgotten WHERE connection_id=?")
          .run(String(forgotten.connection_id));
      return true;
    }
    // Arrival order, so the expired lines are always the first ones.
    const oldest = this.db
      .prepare("SELECT id,received_at FROM log_lines ORDER BY id LIMIT ?")
      .all(sweepBatch);
    const cutoff = new Date(at - logRetentionMs).toISOString();
    const expired = oldest.filter((r) => String(r.received_at) < cutoff);
    if (expired.length) {
      this.remove(ids(expired));
      return true;
    }
    if (oldest.length && this.usedBytes() > capBytes) {
      this.remove(ids(oldest));
      return true;
    }
    return false;
  }
  /** Sweeps until nothing's left, leaving the event loop free between batches. */
  sweepSoon() {
    if (this.timer) return;
    const step = () => {
      this.timer = undefined;
      try {
        if (this.sweep()) this.sweepSoon();
      } catch (error) {
        console.error(`Operations logs: ${redact(String(error))}`);
      }
    };
    this.timer = setTimeout(step, 50);
    this.timer.unref?.();
  }
  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.db.close();
  }
}
