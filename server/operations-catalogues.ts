// What apps offer to be done, and what reads answered, beside the samples in
// operations.sqlite. A catalogue is replaced whole each time it's read, and is
// too large to live on the connection, which is read every few seconds. Read
// outputs are production data the owner asked for, kept a day and no longer.
import type { DatabaseSync } from "node:sqlite";
import type { Catalogue, SealKey } from "../shared/operations.ts";
import { readKeptMs } from "../shared/operations.ts";

export class OperationsCatalogues {
  constructor(private db: DatabaseSync) {
    // Tables of their own, with no change to the file's version, so the code
    // before operations still opens it.
    db.exec(`CREATE TABLE IF NOT EXISTS operation_catalogues(connection_id TEXT PRIMARY KEY,at TEXT NOT NULL,seal_key TEXT,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operation_outputs(read_id TEXT PRIMARY KEY,connection_id TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS operation_output_times ON operation_outputs(at);`);
  }
  replace(
    connectionId: string,
    catalogue: Pick<Catalogue, "sealKey" | "operations">,
    at: string,
  ) {
    this.db
      .prepare(
        `INSERT INTO operation_catalogues VALUES(?,?,?,?) ON CONFLICT(connection_id) DO UPDATE SET at=excluded.at,seal_key=excluded.seal_key,data=excluded.data`,
      )
      .run(
        connectionId,
        at,
        catalogue.sealKey ? JSON.stringify(catalogue.sealKey) : null,
        JSON.stringify(catalogue.operations),
      );
  }
  get(connectionId: string): Catalogue | undefined {
    const r = this.db
      .prepare("SELECT * FROM operation_catalogues WHERE connection_id=?")
      .get(connectionId);
    if (!r) return undefined;
    return {
      connectionId,
      at: String(r.at),
      ...(r.seal_key && {
        sealKey: JSON.parse(String(r.seal_key)) as SealKey,
      }),
      operations: JSON.parse(String(r.data)),
    };
  }
  saveOutput(
    readId: string,
    connectionId: string,
    output: Record<string, unknown>,
    at: string,
  ) {
    this.db
      .prepare("INSERT OR REPLACE INTO operation_outputs VALUES(?,?,?,?)")
      .run(readId, connectionId, at, JSON.stringify(output));
  }
  output(readId: string): Record<string, unknown> | undefined {
    const r = this.db
      .prepare("SELECT data FROM operation_outputs WHERE read_id=?")
      .get(readId);
    return r ? JSON.parse(String(r.data)) : undefined;
  }
  forget(connectionId: string) {
    this.db
      .prepare("DELETE FROM operation_catalogues WHERE connection_id=?")
      .run(connectionId);
    this.db
      .prepare("DELETE FROM operation_outputs WHERE connection_id=?")
      .run(connectionId);
  }
  prune(at = Date.now()) {
    this.db
      .prepare("DELETE FROM operation_outputs WHERE at<?")
      .run(new Date(at - readKeptMs).toISOString());
  }
}
