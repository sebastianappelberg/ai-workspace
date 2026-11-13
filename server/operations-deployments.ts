// Deployments and build logs collected from hosting platforms, beside the
// samples in operations.sqlite. Each collection replaces what it lists; the
// newest are kept per connection, and a build log only for the latest builds.
import type { DatabaseSync } from "node:sqlite";
import { redact } from "./domain-error.ts";
import {
  buildDeploymentId,
  type BuildLog,
  type Deployment,
} from "../shared/platforms.ts";

export const deploymentsKept = 100;
export const buildLogsKept = 20;
type Row = Record<string, any>;

export class OperationsDeployments {
  constructor(private db: DatabaseSync) {
    // Tables of their own, with no change to the file's version, so the code
    // before them still opens it.
    db.exec(`CREATE TABLE IF NOT EXISTS deployments(connection_id TEXT NOT NULL,deployment_id TEXT NOT NULL,created_on TEXT NOT NULL,environment TEXT NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(connection_id,deployment_id));
      CREATE INDEX IF NOT EXISTS deployment_times ON deployments(connection_id,created_on);
      CREATE TABLE IF NOT EXISTS build_logs(connection_id TEXT NOT NULL,deployment_id TEXT NOT NULL,fetched_at TEXT NOT NULL,error TEXT,data TEXT NOT NULL,PRIMARY KEY(connection_id,deployment_id));`);
  }
  /** Records what a collection listed, newest first, and keeps the newest. */
  record(connectionId: string, deployments: Deployment[]) {
    const upsert = this.db.prepare(
      `INSERT INTO deployments VALUES(?,?,?,?,?,?) ON CONFLICT(connection_id,deployment_id) DO UPDATE SET
       created_on=excluded.created_on,environment=excluded.environment,status=excluded.status,data=excluded.data`,
    );
    this.db.exec("BEGIN");
    try {
      for (const d of deployments)
        upsert.run(
          connectionId,
          d.id,
          d.createdOn,
          d.environment,
          d.status,
          JSON.stringify({
            ...d,
            ...(d.message !== undefined && { message: redact(d.message) }),
          }),
        );
      // A Worker's build and the deployment it makes have different ids.
      // Once the deployment represents it, remove the earlier build-only row
      // so its last queued/building state doesn't remain in history.
      const removeBuild = this.db.prepare(
        `DELETE FROM deployments WHERE connection_id=? AND deployment_id=? AND deployment_id<>?
         AND json_extract(data,'$.build')=?`,
      );
      for (const d of deployments)
        if (
          d.environment === "production" &&
          (d.status === "live" || d.status === "superseded")
        )
          for (const build of new Set([
            d.build,
            ...(d.versions ?? []).map((v) => v.build),
          ]))
            if (build)
              removeBuild.run(
                connectionId,
                buildDeploymentId(build),
                d.id,
                build,
              );
      // Only the deployment listed as live is; one listed before it isn't now.
      const live = deployments.find(
        (d) => d.environment === "production" && d.status === "live",
      );
      if (live)
        this.db
          .prepare(
            `UPDATE deployments SET status='superseded',data=json_set(data,'$.status','superseded')
             WHERE connection_id=? AND environment='production' AND status='live' AND deployment_id<>?`,
          )
          .run(connectionId, live.id);
      // The newest are kept, and what's live in production and the latest
      // production outcome, however old they are.
      const latest = this.production(connectionId).settled?.id ?? "";
      this.db
        .prepare(
          `DELETE FROM deployments WHERE connection_id=? AND NOT (environment='production' AND status='live')
           AND deployment_id<>? AND deployment_id NOT IN
           (SELECT deployment_id FROM deployments WHERE connection_id=? ORDER BY created_on DESC LIMIT ?)`,
        )
        .run(connectionId, latest, connectionId, deploymentsKept);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
  list(
    connectionIds: string[],
    limit = 50,
  ): (Deployment & {
    connectionId: string;
  })[] {
    if (!connectionIds.length) return [];
    return this.db
      .prepare(
        `SELECT connection_id,data FROM deployments WHERE connection_id IN (${connectionIds.map(() => "?").join(",")})
         ORDER BY created_on DESC LIMIT ?`,
      )
      .all(...connectionIds, Math.min(limit, 200))
      .map((r: Row) => ({
        ...(JSON.parse(String(r.data)) as Deployment),
        connectionId: String(r.connection_id),
      }));
  }
  /**
   * One connection's production as far as anything collected shows: the
   * newest that settled (live, failed or since replaced) and what's live. A
   * collection that couldn't see as far back still leaves these in place.
   */
  production(connectionId: string): {
    settled?: Deployment;
    live?: Deployment;
  } {
    const one = (sql: string) => {
      const r = this.db
        .prepare(
          `SELECT data FROM deployments WHERE connection_id=? AND environment='production' AND ${sql}
           ORDER BY created_on DESC LIMIT 1`,
        )
        .get(connectionId) as Row | undefined;
      return r ? (JSON.parse(String(r.data)) as Deployment) : undefined;
    };
    const settled = one("status IN ('live','failed','superseded')");
    const live = one("status='live'");
    return { ...(settled && { settled }), ...(live && { live }) };
  }
  /** What's live in production on one connection: the one named, or the newest live. */
  live(connectionId: string, deploymentId?: string): Deployment | undefined {
    const named = deploymentId && this.get(connectionId, deploymentId);
    if (named) return named;
    const r = this.db
      .prepare(
        `SELECT data FROM deployments WHERE connection_id=? AND environment='production' AND status='live'
         ORDER BY created_on DESC LIMIT 1`,
      )
      .get(connectionId) as Row | undefined;
    return r ? JSON.parse(String(r.data)) : undefined;
  }
  get(connectionId: string, deploymentId: string): Deployment | undefined {
    const r = this.db
      .prepare(
        "SELECT data FROM deployments WHERE connection_id=? AND deployment_id=?",
      )
      .get(connectionId, deploymentId) as Row | undefined;
    return r ? JSON.parse(String(r.data)) : undefined;
  }
  saveLog(
    connectionId: string,
    deploymentId: string,
    at: string,
    log: {
      lines: BuildLog["lines"];
      truncated?: boolean;
      incomplete?: boolean;
      error?: string;
    },
  ) {
    this.db
      .prepare(
        `INSERT INTO build_logs VALUES(?,?,?,?,?) ON CONFLICT(connection_id,deployment_id) DO UPDATE SET
         fetched_at=excluded.fetched_at,error=excluded.error,data=excluded.data`,
      )
      .run(
        connectionId,
        deploymentId,
        at,
        log.error ? redact(log.error).slice(0, 500) : null,
        JSON.stringify({
          lines: log.lines.map((l) => ({ ...l, line: redact(l.line) })),
          ...(log.truncated && { truncated: true }),
          ...(log.incomplete && { incomplete: true }),
        }),
      );
    this.db
      .prepare(
        `DELETE FROM build_logs WHERE connection_id=? AND deployment_id NOT IN
         (SELECT deployment_id FROM build_logs WHERE connection_id=? ORDER BY fetched_at DESC LIMIT ?)`,
      )
      .run(connectionId, connectionId, buildLogsKept);
  }
  log(
    connectionId: string,
    deploymentId: string,
  ): (BuildLog & { error?: string }) | undefined {
    const r = this.db
      .prepare(
        "SELECT fetched_at,error,data FROM build_logs WHERE connection_id=? AND deployment_id=?",
      )
      .get(connectionId, deploymentId) as Row | undefined;
    if (!r) return undefined;
    const data = JSON.parse(String(r.data));
    return {
      connectionId,
      deploymentId,
      fetchedAt: String(r.fetched_at),
      lines: data.lines ?? [],
      ...(data.truncated && { truncated: true }),
      ...(data.incomplete && { incomplete: true }),
      ...(r.error && { error: String(r.error) }),
    };
  }
  /** Which of these deployments have a log stored. */
  logged(connectionIds: string[]): Set<string> {
    if (!connectionIds.length) return new Set();
    return new Set(
      this.db
        .prepare(
          `SELECT connection_id,deployment_id FROM build_logs WHERE connection_id IN (${connectionIds.map(() => "?").join(",")})`,
        )
        .all(...connectionIds)
        .map((r: Row) => `${r.connection_id}:${r.deployment_id}`),
    );
  }
  forget(connectionId: string) {
    this.db
      .prepare("DELETE FROM deployments WHERE connection_id=?")
      .run(connectionId);
    this.db
      .prepare("DELETE FROM build_logs WHERE connection_id=?")
      .run(connectionId);
  }
}
