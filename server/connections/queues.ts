// The queues apps offer, as last collected: open items and what may be done
// with each, beside the samples in operations.sqlite. A snapshot replaces the
// queue's open items, so an item decided elsewhere closes here too. Closed
// items stay a while, so a batch can still show what it decided.
import type { DatabaseSync } from "node:sqlite";
import { redact, secretKey } from "../../contract/redact.ts";
import type { QueueField, QueueItem } from "../../contract/operations.ts";

export const closedRetentionMs = 30 * 24 * 60 * 60_000;
type Collected = Omit<
  QueueItem,
  "resourceId" | "queue" | "firstSeenAt" | "lastSeenAt"
>;
type Row = Record<string, unknown>;
/** Field values are redacted one by one, and withheld under credential names. */
const safeFields = (fields: QueueField[]) =>
  fields.map((f) => ({
    ...f,
    label: redact(f.label),
    value: secretKey.test(f.label) && f.value ? "[redacted]" : redact(f.value),
  }));
const safeItem = (item: Collected): Collected => ({
  ...item,
  title: redact(item.title),
  ...(item.summary !== undefined && { summary: redact(item.summary) }),
  fields: safeFields(item.fields),
  sections: item.sections.map((s) => ({
    title: redact(s.title),
    fields: safeFields(s.fields),
  })),
});
const itemOf = (r: Row): QueueItem & { open: boolean; closedAt?: string } => ({
  ...(JSON.parse(String(r.data)) as Collected),
  resourceId: String(r.connection_id),
  queue: String(r.queue_id),
  firstSeenAt: String(r.first_seen),
  lastSeenAt: String(r.last_seen),
  open: !!r.open,
  ...(r.closed_at ? { closedAt: String(r.closed_at) } : {}),
});

export class OperationsQueues {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    // A table of its own, with no change to the file's version, so the code
    // before queues still opens it.
    db.exec(`CREATE TABLE IF NOT EXISTS queue_items(connection_id TEXT NOT NULL,queue_id TEXT NOT NULL,item_id TEXT NOT NULL,position INTEGER NOT NULL,open INTEGER NOT NULL,first_seen TEXT NOT NULL,last_seen TEXT NOT NULL,closed_at TEXT,data TEXT NOT NULL,PRIMARY KEY(connection_id,queue_id,item_id));
      CREATE INDEX IF NOT EXISTS queue_open ON queue_items(connection_id,queue_id,open,position);`);
  }
  /** Replaces what's open in each queue reported; queues no longer listed close. */
  replace(
    resourceId: string,
    queues: { id: string; items: Collected[] }[],
    at: string,
  ) {
    const upsert = this.db.prepare(
      `INSERT INTO queue_items VALUES(?,?,?,?,1,?,?,NULL,?) ON CONFLICT(connection_id,queue_id,item_id) DO UPDATE SET
       position=excluded.position,open=1,last_seen=excluded.last_seen,closed_at=NULL,data=excluded.data`,
    );
    this.db.exec("BEGIN");
    try {
      // Close first, then reopen what's still listed, in one transaction.
      this.db
        .prepare(
          `UPDATE queue_items SET open=0,closed_at=? WHERE connection_id=? AND open=1`,
        )
        .run(at, resourceId);
      for (const queue of queues)
        queue.items.forEach((item, position) =>
          upsert.run(
            resourceId,
            queue.id,
            item.id,
            position,
            at,
            at,
            JSON.stringify(safeItem(item)),
          ),
        );
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** A queue's open items, in the app's order. */
  open(
    resourceId: string,
    queue: string,
    page: { itemIds?: string[]; limit?: number; offset?: number } = {},
  ) {
    const ids = page.itemIds?.slice(0, 100);
    const rows = this.db
      .prepare(
        `SELECT * FROM queue_items WHERE connection_id=? AND queue_id=? AND open=1${
          ids ? ` AND item_id IN (${ids.map(() => "?").join(",")})` : ""
        } ORDER BY position LIMIT ? OFFSET ?`,
      )
      .all(
        resourceId,
        queue,
        ...(ids ?? []),
        Math.min(page.limit ?? 100, 500),
        page.offset ?? 0,
      );
    return rows.map(itemOf);
  }
  /** One item, open or recently closed. */
  item(resourceId: string, queue: string, itemId: string) {
    const r = this.db
      .prepare(
        "SELECT * FROM queue_items WHERE connection_id=? AND queue_id=? AND item_id=?",
      )
      .get(resourceId, queue, itemId);
    return r ? itemOf(r) : undefined;
  }
  forget(resourceId: string) {
    this.db
      .prepare("DELETE FROM queue_items WHERE connection_id=?")
      .run(resourceId);
  }
  prune(at = Date.now()) {
    this.db
      .prepare("DELETE FROM queue_items WHERE open=0 AND closed_at<?")
      .run(new Date(at - closedRetentionMs).toISOString());
  }
}
