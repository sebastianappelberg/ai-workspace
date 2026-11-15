// Collected operations data predates resources: its tables name the column
// that says whose a row is `connection_id`, and it keeps that name although
// it now holds a resource's id. A release that doesn't become healthy is
// rolled back with the main database only, so these files must stay readable
// by the release before; renaming the column broke its every query.
// `restoreColumn` undoes the rename that builds before this fix made.
import type { DatabaseSync } from "node:sqlite";

export function restoreColumn(
  db: DatabaseSync,
  from = "resource_id",
  to = "connection_id",
) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => String(r.name));
  for (const table of tables) {
    const columns = db
      .prepare(`SELECT name FROM pragma_table_info(?)`)
      .all(table)
      .map((r) => String(r.name));
    if (columns.includes(from) && !columns.includes(to))
      db.exec(`ALTER TABLE "${table}" RENAME COLUMN "${from}" TO "${to}"`);
  }
}
