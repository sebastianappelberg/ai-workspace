import type { Entity } from "../contract/records.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  inlineArtifactLimit,
  testExitCode,
  type ArtifactVersion,
  type ClaimArtifact,
  type Tables,
  type Event,
  type ViewArtifact,
} from "../shared/types.ts";
type ListFilter = {
  projectId?: string;
  sessionId?: string;
  executionId?: string;
  ownerId?: string;
  documentId?: string;
  deliveryId?: string;
  automationId?: string;
  /** One status, or any of several. */
  status?: string | string[];
  /** Records whose named boolean field is true. */
  flag?: string;
  /** Records whose field at each dotted path equals the value. */
  where?: Record<string, string>;
  /** Records created at or after this time. */
  createdSince?: string;
  archived?: boolean;
  /** Sessions whose project is (not) archived. */
  projectArchived?: boolean;
  /** Most recently created first, for records ordered by creation. */
  newest?: boolean;
};
/** How many times one transaction's observers may react to each other's writes. */
export const observePasses = 4;
/** Events are change notifications, kept this long for readers that reconnect. */
export const eventRetentionMs = 14 * 24 * 60 * 60_000;
/**
 * Events notify readers that records changed; readers fetch the records
 * themselves. Only these identifying fields are kept, so no event copies a
 * prompt, reply, document, definition or one-time code.
 */
const eventFields = [
  "id",
  "status",
  "kind",
  "provider",
  "harness",
  "operation",
  "execution",
  "artifactId",
  "version",
  "revision",
  "progress",
  "replyLength",
  "count",
  "automatic",
  "handoff",
] as const;
export function eventData(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const source = data as Record<string, unknown>;
  return Object.fromEntries(
    eventFields
      .filter((k) => source[k] !== undefined)
      .map((k) => [k, source[k]]),
  );
}
// Every artifact field a metadata read uses, in the artifact_metadata index,
// so listing a session's artifacts never reads their (possibly large) content.
const meta = {
  sessionId: "json_extract(data,'$.sessionId')",
  kind: "json_extract(data,'$.kind')",
  artifactId: "json_extract(data,'$.artifactId')",
  name: "json_extract(data,'$.name')",
  version: "json_extract(data,'$.version')",
  executionId: "json_extract(data,'$.executionId')",
  createdAt: "json_extract(data,'$.createdAt')",
  mime: "json_extract(data,'$.mime')",
  contentLength: "length(json_extract(data,'$.content'))",
};
/**
 * Indexes for lookups by fields only some records have, holding only those.
 * SQLite uses a partial index only when a query's own SQL implies its WHERE:
 * `=?` implies NOT NULL, and a flag must be compared exactly as `query` writes
 * it. Runs include the status, or the active runs of an automation with a long
 * history would read all of it.
 */
const partialIndexes = `
      CREATE INDEX IF NOT EXISTS automation_runs ON records(kind,json_extract(data,'$.automationId'),json_extract(data,'$.status'),json_extract(data,'$.createdAt')) WHERE json_extract(data,'$.automationId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS execution_records ON records(kind,json_extract(data,'$.executionId')) WHERE json_extract(data,'$.executionId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS delivery_steps ON records(kind,json_extract(data,'$.deliveryId')) WHERE json_extract(data,'$.deliveryId') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS delivery_descriptions ON records(kind) WHERE json_extract(data,'$.descriptionUpdateRequested')=1;
      CREATE INDEX IF NOT EXISTS delivery_ci ON records(kind) WHERE json_extract(data,'$.ciWatching')=1;
      CREATE INDEX IF NOT EXISTS project_evidence ON records(kind,json_extract(data,'$.projectId')) WHERE kind='artifacts' AND json_extract(data,'$.kind') IN ('log','test','review','screenshot');
      CREATE INDEX IF NOT EXISTS session_evidence ON records(kind,json_extract(data,'$.sessionId')) WHERE kind='artifacts' AND json_extract(data,'$.kind') IN ('log','test','review','screenshot');`;
const versionColumns = `id, ${meta.kind} kind, ${meta.name} name, ${meta.version} version, ${meta.executionId} executionId, ${meta.createdAt} createdAt`;
/**
 * The newest version of each artifact of a session, as `rid` (its rowid) and
 * `columns`. Materializing the versions first keeps the read on the covering
 * index; grouping the table directly would read every version's content.
 */
const latestHeads = (columns: string, kinds: string) =>
  `WITH v AS MATERIALIZED (SELECT rowid rid, ${meta.artifactId} artifactId, ${columns} FROM records WHERE kind='artifacts' AND ${meta.sessionId}=? AND ${kinds}) SELECT MAX(rid) latest, v.* FROM v GROUP BY artifactId`;
const contentKinds = `${meta.kind} NOT IN ('diff','summary')`;
const withoutNulls = <T>(r: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)) as T;
/**
 * Decodes a UTF-8 tail sliced at a byte boundary without stopping at embedded
 * NULs, skipping up to 3 leading continuation bytes after a mid-character cut.
 */
function decodeUtf8Tail(
  tail: Uint8Array | null,
  totalBytes: number,
  tailChars: number,
): string {
  if (!tail || tailChars <= 0) return "";
  let offset = 0;
  if (totalBytes > tail.byteLength)
    while (
      offset < 3 &&
      offset < tail.byteLength &&
      (tail[offset] & 0xc0) === 0x80
    )
      offset++;
  const text = Buffer.from(
    tail.buffer,
    tail.byteOffset + offset,
    tail.byteLength - offset,
  ).toString("utf8");
  return text.length > tailChars ? text.slice(-tailChars) : text;
}
export const now = () => new Date().toISOString();
export const entity = (id: string = randomUUID()): Entity => ({
  id,
  createdAt: now(),
  updatedAt: now(),
});
export class Store {
  db: DatabaseSync;
  listeners = new Set<() => void>();
  private depth = 0;
  private savepoints = 0;
  private changed = false;
  private observers = new Map<
    keyof Tables,
    ((before: unknown, after: unknown) => void)[]
  >();
  /** Observed records the open transaction changed, as they were before it. */
  private touched = new Map<
    string,
    { kind: keyof Tables; id: string; before: unknown }
  >();
  constructor(path = ":memory:") {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL CHECK(json_valid(data)),PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS project_records ON records(kind,json_extract(data,'$.projectId'),json_extract(data,'$.createdAt'),id);
      CREATE INDEX IF NOT EXISTS session_records ON records(kind,json_extract(data,'$.sessionId'),json_extract(data,'$.createdAt'),id);
      CREATE INDEX IF NOT EXISTS owner_sessions ON records(kind,json_extract(data,'$.ownerId'),json_extract(data,'$.lastInteractionAt') DESC,id);
      CREATE INDEX IF NOT EXISTS execution_status ON records(kind,json_extract(data,'$.status'),json_extract(data,'$.createdAt'));
      CREATE TABLE IF NOT EXISTS events(cursor INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT,session_id TEXT,type TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_events ON events(session_id,cursor);
      CREATE INDEX IF NOT EXISTS project_events ON events(project_id,cursor);
      CREATE INDEX IF NOT EXISTS event_times ON events(created_at);
      CREATE TABLE IF NOT EXISTS requests(scope TEXT NOT NULL,key TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(scope,key));
      CREATE INDEX IF NOT EXISTS artifact_versions ON records(kind,json_extract(data,'$.sessionId'),json_extract(data,'$.artifactId'));
      CREATE INDEX IF NOT EXISTS artifact_streams ON records(kind,json_extract(data,'$.sessionId'),json_extract(data,'$.stream'));
      CREATE INDEX IF NOT EXISTS workspace_proposal_identity ON records(kind,json_extract(data,'$.artifactId'));
      CREATE INDEX IF NOT EXISTS artifact_metadata ON records(kind,${meta.sessionId},${meta.kind},${meta.artifactId},${meta.name},${meta.version},${meta.executionId},${meta.createdAt},${meta.mime},${meta.contentLength},id) WHERE kind='artifacts';
      ${partialIndexes}`);
  }
  /** Whether a transaction is open, so writes commit together. */
  get inTransaction() {
    return this.depth > 0;
  }
  get<K extends keyof Tables>(kind: K, id: string): Tables[K] | undefined {
    const r = this.db
      .prepare("SELECT data FROM records WHERE kind=? AND id=?")
      .get(kind, id);
    return r ? JSON.parse(String(r.data)) : undefined;
  }
  require<K extends keyof Tables>(kind: K, id: string): Tables[K] {
    const r = this.get(kind, id);
    if (!r) throw new Error(`${kind} not found`);
    return r;
  }
  list<K extends keyof Tables>(
    kind: K,
    filter: ListFilter & {
      limit?: number;
      offset?: number;
    } = {},
  ): Tables[K][] {
    const { sql, values } = this.query(kind, filter);
    return this.db
      .prepare(`${sql} LIMIT ? OFFSET ?`)
      .all(...values, Math.min(filter.limit ?? 100, 500), filter.offset ?? 0)
      .map((r) => JSON.parse(String(r.data)));
  }
  /**
   * Every matching record, for trusted internal sweeps that must see the whole
   * installation. Owner-facing reads page with `list`.
   */
  all<K extends keyof Tables>(kind: K, filter: ListFilter = {}): Tables[K][] {
    const { sql, values } = this.query(kind, filter);
    return this.db
      .prepare(sql)
      .all(...values)
      .map((r) => JSON.parse(String(r.data)));
  }
  private query(kind: keyof Tables, filter: ListFilter) {
    const clauses = ["kind=?"];
    const values: (string | number)[] = [kind];
    for (const k of [
      "projectId",
      "sessionId",
      "executionId",
      "ownerId",
      "documentId",
      "deliveryId",
      "automationId",
    ] as const)
      if (filter[k] !== undefined) {
        clauses.push(`json_extract(data,'$.${k}')=?`);
        values.push(filter[k]!);
      }
    if (filter.status !== undefined) {
      const statuses = [filter.status].flat();
      clauses.push(
        `json_extract(data,'$.status') IN (${statuses.map(() => "?").join(",")})`,
      );
      values.push(...statuses);
    }
    if (filter.flag !== undefined) {
      if (!/^[A-Za-z]+$/.test(filter.flag)) throw new Error("Invalid flag");
      clauses.push(`json_extract(data,'$.${filter.flag}')=1`);
    }
    for (const [path, value] of Object.entries(filter.where ?? {})) {
      if (!/^[A-Za-z]+(\.[A-Za-z]+)*$/.test(path))
        throw new Error("Invalid field path");
      clauses.push(`json_extract(data,'$.${path}')=?`);
      values.push(value);
    }
    if (filter.createdSince !== undefined) {
      clauses.push("json_extract(data,'$.createdAt')>=?");
      values.push(filter.createdSince);
    }
    if (filter.archived !== undefined)
      clauses.push(
        `json_extract(data,'$.archivedAt') IS ${filter.archived ? "NOT " : ""}NULL`,
      );
    if (filter.projectArchived !== undefined)
      clauses.push(
        `json_extract(data,'$.projectId') ${filter.projectArchived ? "" : "NOT "}IN (SELECT id FROM records WHERE kind='projects' AND json_extract(data,'$.archivedAt') IS NOT NULL)`,
      );
    const order =
      kind === "sessions" || kind === "projects"
        ? "json_extract(data,'$.lastInteractionAt') DESC,id"
        : filter.newest
          ? "rowid DESC"
          : "rowid";
    return {
      sql: `SELECT data FROM records WHERE ${clauses.join(" AND ")} ORDER BY ${order}`,
      values,
    };
  }
  /**
   * Providers with one of the owner's executions failing with an error that
   * matches any of the `LIKE` patterns (case-insensitive) since the provider's
   * latest successful execution: the failures no later success superseded.
   * Matching happens before anything is counted, so unrelated failures never
   * hide one.
   */
  providersFailingSince(ownerId: string, errorPatterns: string[]): string[] {
    if (!errorPatterns.length) return [];
    return this.db
      .prepare(
        `WITH latest AS (SELECT json_extract(data,'$.harness') harness, MAX(json_extract(data,'$.updatedAt')) at FROM records WHERE kind='executions' AND json_extract(data,'$.status')='succeeded' GROUP BY harness)
        SELECT DISTINCT json_extract(r.data,'$.harness') harness FROM records r LEFT JOIN latest ON latest.harness=json_extract(r.data,'$.harness')
        WHERE r.kind='executions' AND json_extract(r.data,'$.status')='failed' AND json_extract(r.data,'$.updatedAt')>COALESCE(latest.at,'')
        AND (${errorPatterns.map(() => "json_extract(r.data,'$.error') LIKE ?").join(" OR ")})
        AND json_extract(r.data,'$.projectId') IN (SELECT id FROM records WHERE kind='projects' AND json_extract(data,'$.ownerId')=?)
        ORDER BY harness`,
      )
      .all(...errorPatterns, ownerId)
      .map((r) => String(r.harness));
  }
  count(kind: keyof Tables, sessionId: string): number {
    return Number(
      this.db
        .prepare(
          "SELECT COUNT(*) n FROM records WHERE kind=? AND json_extract(data,'$.sessionId')=?",
        )
        .get(kind, sessionId)!.n,
    );
  }
  recent<K extends keyof Tables>(
    kind: K,
    sessionId: string,
    limit = 100,
  ): Tables[K][] {
    return this.db
      .prepare(
        "SELECT data FROM records WHERE kind=? AND json_extract(data,'$.sessionId')=? ORDER BY rowid DESC LIMIT ?",
      )
      .all(kind, sessionId, limit)
      .map((r) => JSON.parse(String(r.data)))
      .reverse();
  }
  latestArtifact(
    sessionId: string,
    kind: Tables["artifacts"]["kind"],
    name?: string,
  ): Tables["artifacts"] | undefined {
    const row = this.db
      .prepare(
        `SELECT data FROM records WHERE kind='artifacts' AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.kind')=?${name === undefined ? "" : " AND json_extract(data,'$.name')=?"} ORDER BY rowid DESC LIMIT 1`,
      )
      .get(sessionId, kind, ...(name === undefined ? [] : [name]));
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  latestArtifactVersion(
    sessionId: string,
    artifactId: string,
  ): Tables["artifacts"] | undefined {
    const row = this.db
      .prepare(
        "SELECT data FROM records WHERE kind='artifacts' AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.artifactId')=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionId, artifactId);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  latestArtifactStream(
    sessionId: string,
    stream: string,
  ): Tables["artifacts"] | undefined {
    const row = this.db
      .prepare(
        "SELECT data FROM records WHERE kind='artifacts' AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.stream')=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(sessionId, stream);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  /** Latest content snapshots, oldest first; summaries and live diffs are separate. */
  latestArtifacts(sessionId: string, limit = 100): Tables["artifacts"][] {
    return this.db
      .prepare(
        `SELECT r.data FROM (${latestHeads("id", contentKinds)} ORDER BY latest DESC LIMIT ?) h JOIN records r ON r.rowid=h.rid ORDER BY h.rid`,
      )
      .all(sessionId, limit)
      .map((r) => JSON.parse(String(r.data)));
  }
  /**
   * Latest artifacts for a claimed turn, oldest first: binary payloads stay in
   * SQLite (fetched on demand via artifact-content), non-review text is tailed
   * to `textLimit` UTF-16 code units with `contentLength` recording the full
   * length, and review JSON stays intact so delivery reuse can parse it.
   */
  claimArtifacts(
    sessionId: string,
    limit = 100,
    textLimit = 20_000,
    projectId?: string,
  ): ClaimArtifact[] {
    const stmt = this.db.prepare(
      `SELECT h.*, CASE WHEN h.kind NOT IN ('attachment','screenshot') THEN json_remove(r.data,'$.content') END record, CASE WHEN h.kind='review' THEN 1 WHEN h.kind IN ('attachment','screenshot') THEN 0 WHEN h.contentLength=octet_length(json_extract(r.data,'$.content')) THEN 0 ELSE 1 END fullContent, CASE WHEN h.kind='review' THEN json_extract(r.data,'$.content') WHEN h.kind IN ('attachment','screenshot') THEN NULL WHEN h.contentLength=octet_length(json_extract(r.data,'$.content')) THEN CASE WHEN ?>0 THEN substr(json_extract(r.data,'$.content'), -?) ELSE '' END ELSE json_extract(r.data,'$.content') END content FROM (${latestHeads(`${versionColumns}, ${meta.mime} mime, ${meta.contentLength} contentLength`, contentKinds)} ORDER BY latest DESC LIMIT ?) h LEFT JOIN records r ON r.rowid=h.rid AND h.kind NOT IN ('attachment','screenshot') ORDER BY h.rid`,
    );
    const results: ClaimArtifact[] = [];
    for (const row of stmt.iterate(textLimit, textLimit, sessionId, limit)) {
      const { latest: _, rid: __, record, fullContent, content, ...r } = row;
      const parsed =
        record != null
          ? (JSON.parse(String(record)) as Record<string, unknown>)
          : undefined;
      const raw = content == null ? "" : String(content);
      const isFull = Number(fullContent) === 1;
      const contentLength = isFull ? raw.length : Number(r.contentLength ?? 0);
      const kind = String(parsed?.kind ?? r.kind ?? "");
      const trimmed =
        isFull && kind !== "review"
          ? textLimit > 0
            ? raw.slice(-textLimit)
            : ""
          : raw;
      results.push({
        ...withoutNulls<ClaimArtifact>(r),
        ...parsed,
        sessionId,
        projectId: String(parsed?.projectId ?? projectId ?? ""),
        updatedAt: String(parsed?.updatedAt ?? r.createdAt),
        content: trimmed,
        contentLength,
      } as ClaimArtifact);
    }
    return results;
  }
  /**
   * Latest diagnostic evidence tails, oldest first, scoped directly in SQLite.
   * Screenshots omit their base64 payload. Text is sliced at the byte level so
   * embedded NULs never truncate early, then decoded to UTF-16 code units.
   */
  diagnosticEvidence(
    scope: { projectId: string } | { sessionId: string },
    limit = 12,
    tailChars = 3000,
  ): { id: string; sessionId: string; kind: string; content: string }[] {
    const field = "projectId" in scope ? "projectId" : "sessionId";
    const value = "projectId" in scope ? scope.projectId : scope.sessionId;
    const tailBytes = tailChars > 0 ? tailChars * 3 + 3 : 0;
    return this.db
      .prepare(
        `SELECT id, json_extract(data,'$.sessionId') sessionId, json_extract(data,'$.kind') kind, CASE WHEN json_extract(data,'$.kind')='screenshot' OR ?<=0 THEN NULL ELSE substr(CAST(json_extract(data,'$.content') AS BLOB), -?) END tail, CASE WHEN json_extract(data,'$.kind')='screenshot' OR ?<=0 THEN 0 ELSE octet_length(json_extract(data,'$.content')) END bytes FROM records WHERE kind='artifacts' AND json_extract(data,'$.${field}')=? AND json_extract(data,'$.kind') IN ('log','test','review','screenshot') ORDER BY rowid DESC LIMIT ?`,
      )
      .all(tailBytes, tailBytes, tailBytes, value, limit)
      .map((r) => ({
        id: String(r.id),
        sessionId: String(r.sessionId),
        kind: String(r.kind),
        content: decodeUtf8Tail(
          r.tail as Uint8Array | null,
          Number(r.bytes ?? 0),
          tailChars,
        ),
      }))
      .reverse();
  }
  /**
   * The same artifacts as `latestArtifacts`, with content only for text of
   * at most `inlineLimit` characters. Images come from the metadata index
   * alone, so a view stays small and quick however many or large they are.
   */
  viewArtifacts(
    sessionId: string,
    limit = 100,
    inlineLimit = inlineArtifactLimit,
  ): ViewArtifact[] {
    const text = "h.kind NOT IN ('attachment','screenshot')";
    return this.db
      .prepare(
        `SELECT h.*, CASE WHEN ${text} THEN json_remove(r.data,'$.content') END record, CASE WHEN ${text} AND h.contentLength<=? THEN json_extract(r.data,'$.content') END content, CASE WHEN h.kind='test' THEN substr(json_extract(r.data,'$.content'),1,40) END head FROM (${latestHeads(`${versionColumns}, ${meta.mime} mime, ${meta.contentLength} contentLength`, contentKinds)} ORDER BY latest DESC LIMIT ?) h JOIN records r ON r.rowid=h.rid ORDER BY h.rid`,
      )
      .all(inlineLimit, sessionId, limit)
      .map(({ latest: _, rid: __, record, head, ...r }) => {
        const exitCode = head == null ? undefined : testExitCode(String(head));
        return {
          ...withoutNulls<ViewArtifact>(r),
          ...(record != null && JSON.parse(String(record))),
          sessionId,
          contentLength: Number(r.contentLength ?? 0),
          ...(exitCode !== undefined && { exitCode }),
        };
      });
  }
  /** Latest metadata only, newest first; paged independently of recent content. */
  artifactHeads(
    sessionId: string,
    kind?: Tables["artifacts"]["kind"],
    offset = 0,
    limit = 20,
  ): ArtifactVersion[] {
    return this.db
      .prepare(
        `${latestHeads(versionColumns, kind ? `${meta.kind}=?` : `${meta.kind} NOT IN ('diff','summary','attachment')`)} ORDER BY latest DESC LIMIT ? OFFSET ?`,
      )
      .all(sessionId, ...(kind ? [kind] : []), limit, offset)
      .map(({ latest: _, rid: __, ...r }) => withoutNulls<ArtifactVersion>(r));
  }
  /** Recent exact versions for pickers and historical reply links. */
  artifactIndex(sessionId: string, limit = 500): ArtifactVersion[] {
    return this.db
      .prepare(
        `SELECT ${versionColumns}, ${meta.artifactId} artifactId FROM records WHERE kind='artifacts' AND ${meta.sessionId}=? AND ${meta.kind} NOT IN ('diff','summary','attachment') ORDER BY rowid DESC LIMIT ?`,
      )
      .all(sessionId, limit)
      .map((r) => withoutNulls<ArtifactVersion>(r))
      .reverse();
  }
  transcript(sessionId: string, messageId: string): Tables["messages"][] {
    return this.db
      .prepare(
        "SELECT data FROM records WHERE kind='messages' AND json_extract(data,'$.sessionId')=? AND (rowid<=(SELECT rowid FROM records WHERE kind='messages' AND id=?) OR json_extract(data,'$.role')!='user') ORDER BY rowid DESC LIMIT 200",
      )
      .all(sessionId, messageId)
      .map((r) => JSON.parse(String(r.data)))
      .reverse();
  }
  /** Stored messages older than one, which a transcript may have left out. */
  messagesBefore(sessionId: string, messageId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) n FROM records WHERE kind='messages' AND json_extract(data,'$.sessionId')=? AND rowid<(SELECT rowid FROM records WHERE kind='messages' AND id=?)",
      )
      .get(sessionId, messageId) as { n: number };
    return Number(row.n);
  }
  /** A page of the transcript from its start, as `transcript` would show it. */
  transcriptPage(
    sessionId: string,
    messageId: string,
    offset: number,
    limit: number,
  ) {
    const scope =
      "kind='messages' AND json_extract(data,'$.sessionId')=? AND (rowid<=(SELECT rowid FROM records WHERE kind='messages' AND id=?) OR json_extract(data,'$.role')!='user')";
    const { n } = this.db
      .prepare(`SELECT COUNT(*) n FROM records WHERE ${scope}`)
      .get(sessionId, messageId) as { n: number };
    return {
      total: Number(n),
      items: this.db
        .prepare(
          `SELECT data FROM records WHERE ${scope} ORDER BY rowid LIMIT ? OFFSET ?`,
        )
        .all(sessionId, messageId, limit, offset)
        .map((r) => JSON.parse(String(r.data))) as Tables["messages"][],
    };
  }
  /**
   * Calls `fn` with a record's state before and after each transaction that
   * changed it, just before the transaction commits, so what `fn` writes
   * commits with the change. Intermediate states within one transaction are
   * never observed. Records an observer writes are observed in turn, until
   * nothing new changes (at most `observePasses` passes). Each call runs in
   * its own savepoint: a failing observer is reported, its own writes are
   * rolled back, and it never undoes the change or another observer's work.
   */
  observe<K extends keyof Tables>(
    kind: K,
    fn: (before: Tables[K] | undefined, after: Tables[K]) => void,
  ) {
    this.observers.set(kind, [
      ...(this.observers.get(kind) ?? []),
      (before, after) =>
        fn(before as Tables[K] | undefined, after as Tables[K]),
    ]);
  }
  /**
   * Runs `fn` in a savepoint inside the open transaction: if it throws, only
   * its own writes are rolled back, and the error is rethrown.
   */
  savepoint<T>(fn: () => T): T {
    if (!this.depth) return this.transaction(() => this.savepoint(fn));
    const name = `sp${++this.savepoints}`;
    const touched = new Map(this.touched);
    const changed = this.changed;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (e) {
      this.db.exec(`ROLLBACK TO ${name}`);
      this.db.exec(`RELEASE ${name}`);
      this.touched = touched;
      this.changed = changed;
      throw e;
    } finally {
      this.savepoints--;
    }
  }
  put<K extends keyof Tables>(kind: K, value: Tables[K]): Tables[K] {
    if (this.observers.has(kind)) {
      if (!this.depth) return this.transaction(() => this.put(kind, value));
      const key = `${kind}\0${value.id}`;
      if (!this.touched.has(key))
        this.touched.set(key, {
          kind,
          id: value.id,
          before: this.get(kind, value.id),
        });
    }
    value = { ...value, updatedAt: now() };
    this.db
      .prepare(
        "INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
      )
      .run(kind, value.id, JSON.stringify(value));
    return value;
  }
  remove(kind: keyof Tables, id: string) {
    this.db.prepare("DELETE FROM records WHERE kind=? AND id=?").run(kind, id);
  }
  event(
    type: string,
    data: unknown,
    projectId?: string,
    sessionId?: string,
  ): void {
    if (!this.depth)
      return this.transaction(() =>
        this.event(type, data, projectId, sessionId),
      );
    const published = eventData(data);
    this.db
      .prepare(
        "INSERT INTO events(project_id,session_id,type,data,created_at) VALUES(?,?,?,?,?)",
      )
      .run(
        projectId ?? null,
        sessionId ?? null,
        type,
        JSON.stringify(published),
        now(),
      );
    this.changed = true;
  }
  /** The latest cursor issued, even when retention removed its event. */
  cursor(): number {
    return Number(
      this.db
        .prepare(
          "SELECT MAX(COALESCE((SELECT MAX(cursor) FROM events),0),COALESCE((SELECT seq FROM sqlite_sequence WHERE name='events'),0)) n",
        )
        .get()!.n,
    );
  }
  /**
   * Deletes events created before `before` in short transactions, so worker
   * calls never wait long. The newest event always stays.
   */
  pruneEvents(before: string, batch = 5000): number {
    let removed = 0;
    for (;;) {
      const { changes } = this.transaction(() =>
        this.db
          .prepare(
            "DELETE FROM events WHERE cursor IN (SELECT cursor FROM events WHERE created_at<? AND cursor<(SELECT MAX(cursor) FROM events) ORDER BY cursor LIMIT ?)",
          )
          .run(before, batch),
      );
      removed += Number(changes);
      if (Number(changes) < batch) return removed;
    }
  }
  events(after: number, limit = 100, sessionId?: string): Event[] {
    return this.db
      .prepare(
        `SELECT * FROM events WHERE cursor>? ${sessionId ? "AND session_id=?" : ""} ORDER BY cursor LIMIT ?`,
      )
      .all(
        ...(sessionId
          ? [after, sessionId, Math.min(limit, 500)]
          : [after, Math.min(limit, 500)]),
      )
      .map((r) => ({
        cursor: Number(r.cursor),
        projectId: r.project_id as string | undefined,
        sessionId: r.session_id as string | undefined,
        type: String(r.type),
        data: JSON.parse(String(r.data)),
        createdAt: String(r.created_at),
      }));
  }
  dedupe<T>(scope: string, key: string, fn: () => T): T {
    return this.transaction(() => {
      const saved = this.db
        .prepare("SELECT result FROM requests WHERE scope=? AND key=?")
        .get(scope, key);
      if (saved) return JSON.parse(String(saved.result));
      const result = fn();
      this.db
        .prepare("INSERT INTO requests VALUES(?,?,?)")
        .run(scope, key, JSON.stringify(result));
      return result;
    });
  }
  transaction<T>(fn: () => T): T {
    if (this.depth) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    this.changed = false;
    try {
      const result = fn();
      this.settle();
      this.db.exec("COMMIT");
      this.depth--;
      if (this.changed) this.notify();
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      this.depth--;
      this.changed = false;
      this.touched.clear();
      throw e;
    }
  }
  /**
   * Flushes pending observers inside the open transaction so subsequent writes
   * in the same transaction see the settled state without breaking atomicity.
   */
  settle() {
    if (!this.depth) return;
    for (let pass = 1; this.touched.size; pass++) {
      if (pass > observePasses) {
        const kinds = [
          ...new Set([...this.touched.values()].map((t) => t.kind)),
        ];
        this.touched.clear();
        console.error(
          `Observers kept changing records after ${observePasses} passes; not observing ${kinds.join(", ")} again`,
        );
        return;
      }
      const touched = [...this.touched.values()];
      this.touched.clear();
      for (const { kind, id, before } of touched) {
        const after = this.get(kind, id);
        if (after)
          for (const fn of this.observers.get(kind) ?? [])
            try {
              this.savepoint(() => fn(before, after));
            } catch (e) {
              console.error(
                `Observing ${kind} failed: ${(e as Error).message}`,
              );
            }
      }
    }
  }
  notify() {
    if (this.depth) {
      this.changed = true;
      return;
    }
    for (const l of this.listeners) l();
  }
  /** The database's size and the part SQLite keeps free after deletions, in bytes. */
  space(): { total: number; free: number } {
    const pragma = (name: string) =>
      Number(Object.values(this.db.prepare(`PRAGMA ${name}`).get()!)[0]);
    const page = pragma("page_size");
    return {
      total: pragma("page_count") * page,
      free: pragma("freelist_count") * page,
    };
  }
  /**
   * Rewrites the database without its free pages and shrinks the write-ahead
   * log again. The connection is busy until it finishes.
   */
  vacuum() {
    if (this.depth) throw new Error("Vacuum runs outside a transaction");
    this.db.exec("VACUUM");
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  close() {
    this.db.close();
  }
}
