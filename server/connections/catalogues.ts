// What apps offer to be done, and what reads answered, beside the samples in
// operations.sqlite. A catalogue is replaced whole each time it's read, and is
// too large to live on the connection, which is read every few seconds. Read
// outputs are production data the owner asked for, kept a day and no longer.
// An integration that lists its own operations in its description has them
// as each of its resources' catalogue instead, read from there, never stored.
import type { DatabaseSync } from "node:sqlite";
import type {
  Catalogue,
  Resource,
  SealKey,
} from "../../contract/operations.ts";
import { readKeptMs } from "../../contract/operations.ts";
import { describedOperations } from "../../contract/integration.ts";
import type { ResourceIdentity } from "../../contract/runner-protocol.ts";
import { describe } from "../../integrations/index.ts";
import { DomainError } from "../../contract/errors.ts";

type Offering = Pick<Resource, "id" | "adapter" | "capabilities">;
/** The operations a resource's integration lists for its adapter to run. */
export const describedCatalogue = (r: Pick<Resource, "adapter">) => {
  const d = describe(r.adapter);
  return d ? describedOperations(d).run : [];
};
/** A platform resource's identity, which its own operations are sent for. */
export const identityOf = (
  r: Pick<Resource, "type" | "name" | "platform">,
): ResourceIdentity | undefined =>
  r.platform && {
    resourceType: r.type,
    externalAccountId: r.platform.externalAccountId,
    name: r.name,
  };
/**
 * Where a resource's reads and writes go: an app's address, or a platform
 * resource's identity. Nothing is sent to a resource with neither.
 */
export function targetOf(
  r: Pick<Resource, "baseUrl" | "type" | "name" | "platform">,
): { baseUrl: string } | { resource: ResourceIdentity } | undefined {
  if (r.baseUrl) return { baseUrl: r.baseUrl };
  const resource = identityOf(r);
  return resource && { resource };
}

export class OperationsCatalogues {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    // Tables of their own, with no change to the file's version, so the code
    // before operations still opens it.
    db.exec(`CREATE TABLE IF NOT EXISTS operation_catalogues(connection_id TEXT PRIMARY KEY,at TEXT NOT NULL,seal_key TEXT,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operation_outputs(read_id TEXT PRIMARY KEY,connection_id TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS operation_output_times ON operation_outputs(at);`);
  }
  replace(
    resourceId: string,
    catalogue: Pick<Catalogue, "sealKey" | "operations">,
    at: string,
  ) {
    this.db
      .prepare(
        `INSERT INTO operation_catalogues VALUES(?,?,?,?) ON CONFLICT(connection_id) DO UPDATE SET at=excluded.at,seal_key=excluded.seal_key,data=excluded.data`,
      )
      .run(
        resourceId,
        at,
        catalogue.sealKey ? JSON.stringify(catalogue.sealKey) : null,
        JSON.stringify(catalogue.operations),
      );
  }
  /**
   * The one resource of a project's that offers an operation, and the
   * operation: the one named, or the only one offering it. Several linked
   * resources can offer the same operation, such as repositories of one
   * integration, so then one must be named: nothing is sent to a guess.
   */
  offering<R extends Offering & { name: string }>(
    resources: R[],
    resourceId: string | undefined,
    operation: string,
  ) {
    const found = resources.flatMap((c) => {
      if (resourceId && c.id !== resourceId) return [];
      const spec = this.of(c)?.operations.find((o) => o.id === operation);
      return spec ? [{ c, spec }] : [];
    });
    if (!found.length)
      throw new DomainError(
        resourceId
          ? `That connection offers no operation "${operation}"`
          : `No connection of this project offers an operation "${operation}"`,
        404,
      );
    if (found.length > 1)
      throw new DomainError(
        `Several connections of this project offer "${operation}": ${found
          .map(({ c }) => `${c.name} (${c.id})`)
          .join(", ")}. Name one with its resourceId.`,
        409,
      );
    return found[0];
  }
  /**
   * What a resource offers to be done: the catalogue its app published, as
   * last read, or its integration's own listed operations.
   */
  of(r: Offering): Pick<Catalogue, "sealKey" | "operations"> | undefined {
    if (r.capabilities.includes("operations")) return this.get(r.id);
    const operations = describedCatalogue(r);
    return operations.length ? { operations } : undefined;
  }
  /** Whether a resource has a catalogue, read or not yet. */
  offers(r: Offering) {
    return (
      r.capabilities.includes("operations") || !!describedCatalogue(r).length
    );
  }
  get(resourceId: string): Catalogue | undefined {
    const r = this.db
      .prepare("SELECT * FROM operation_catalogues WHERE connection_id=?")
      .get(resourceId);
    if (!r) return undefined;
    return {
      resourceId,
      at: String(r.at),
      ...(r.seal_key && {
        sealKey: JSON.parse(String(r.seal_key)) as SealKey,
      }),
      operations: JSON.parse(String(r.data)),
    };
  }
  saveOutput(
    readId: string,
    resourceId: string,
    output: Record<string, unknown>,
    at: string,
  ) {
    this.db
      .prepare("INSERT OR REPLACE INTO operation_outputs VALUES(?,?,?,?)")
      .run(readId, resourceId, at, JSON.stringify(output));
  }
  output(readId: string): Record<string, unknown> | undefined {
    const r = this.db
      .prepare("SELECT data FROM operation_outputs WHERE read_id=?")
      .get(readId);
    return r ? JSON.parse(String(r.data)) : undefined;
  }
  forget(resourceId: string) {
    this.db
      .prepare("DELETE FROM operation_catalogues WHERE connection_id=?")
      .run(resourceId);
    this.db
      .prepare("DELETE FROM operation_outputs WHERE connection_id=?")
      .run(resourceId);
  }
  prune(at = Date.now()) {
    this.db
      .prepare("DELETE FROM operation_outputs WHERE at<?")
      .run(new Date(at - readKeptMs).toISOString());
  }
}
