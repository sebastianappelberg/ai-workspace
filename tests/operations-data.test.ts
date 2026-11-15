import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { OperationsData } from "../server/connections/data.ts";

test("an operations file from before resources keeps its history, and moves it once when asked", () => {
  const root = mkdtempSync(resolve(tmpdir(), "ops-data-"));
  try {
    const path = resolve(root, "operations.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`
      CREATE TABLE samples(connection_id TEXT NOT NULL,check_id TEXT NOT NULL,at TEXT NOT NULL,status TEXT NOT NULL,value TEXT,unit TEXT,output TEXT);
      CREATE INDEX sample_checks ON samples(connection_id,check_id,at);
      CREATE TABLE rollups(connection_id TEXT NOT NULL,check_id TEXT NOT NULL,hour TEXT NOT NULL,n INTEGER NOT NULL,ok_n INTEGER NOT NULL,degraded_n INTEGER NOT NULL,down_n INTEGER NOT NULL,PRIMARY KEY(connection_id,check_id,hour));
      CREATE TABLE deployments(connection_id TEXT NOT NULL,deployment_id TEXT NOT NULL,created_on TEXT NOT NULL,environment TEXT NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(connection_id,deployment_id));
      INSERT INTO samples VALUES('watch-a','production','2026-01-01T00:00:00.000Z','ok',NULL,NULL,NULL);
      INSERT INTO samples VALUES('watch-b','production','2026-01-01T00:00:00.000Z','down',NULL,NULL,NULL);
      INSERT INTO deployments VALUES('watch-a','dep-1','2026-01-01T00:00:00.000Z','production','live','{"id":"dep-1","environment":"production","status":"live","createdOn":"2026-01-01T00:00:00.000Z"}');
      PRAGMA user_version=1;`);
    old.close();
    const data = new OperationsData(path);
    assert.equal(data.samples("watch-a", "production").length, 1);
    data.rekey({ "watch-a": "res-1", "watch-b": null });
    assert.equal(data.samples("watch-a", "production").length, 0);
    assert.equal(data.samples("res-1", "production").length, 1);
    assert.equal(data.samples("watch-b", "production").length, 0);
    assert.equal(data.deployments.get("res-1", "dep-1")?.status, "live");
    data.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// What the release before resources asks of the operations files. A release
// that doesn't become healthy is rolled back with the main database only, so
// these files must keep answering it after this release opened them.
const previousReleaseQueries: [
  file: "data" | "logs",
  sql: string,
  ...args: string[],
][] = [
  [
    "data",
    "SELECT at,status,value,unit,output FROM samples WHERE connection_id=? AND check_id=?",
    "res-1",
    "production",
  ],
  [
    "data",
    "SELECT check_id, SUM(n) n, SUM(ok_n) ok FROM rollups WHERE connection_id=? GROUP BY check_id",
    "res-1",
  ],
  [
    "data",
    "SELECT connection_id,data FROM deployments WHERE connection_id=?",
    "res-1",
  ],
  [
    "data",
    "SELECT connection_id,deployment_id FROM build_logs WHERE connection_id=?",
    "res-1",
  ],
  [
    "data",
    "SELECT * FROM queue_items WHERE connection_id=? AND queue_id=? AND open=1",
    "res-1",
    "q",
  ],
  ["data", "SELECT * FROM operation_catalogues WHERE connection_id=?", "res-1"],
  ["data", "DELETE FROM operation_outputs WHERE connection_id=?", "res-1"],
  [
    "logs",
    "SELECT body FROM log_lines WHERE connection_id=? ORDER BY id",
    "res-1",
  ],
  [
    "logs",
    "SELECT cursor,time FROM log_cursors WHERE connection_id=?",
    "res-1",
  ],
  ["logs", "SELECT connection_id FROM log_forgotten LIMIT 1"],
];

test("the release before still reads the operations files this one opened, so a rollback keeps monitoring", () => {
  const root = mkdtempSync(resolve(tmpdir(), "ops-data-"));
  try {
    const path = resolve(root, "operations.sqlite");
    const data = new OperationsData(path);
    const at = "2026-11-01T00:00:00.000Z";
    data.record([
      { resourceId: "res-1", checkId: "production", at, status: "ok" },
    ]);
    data.logs.add("res-1", {
      lines: [{ cursor: "1", time: at, severity: 9, body: "started" }],
    });
    data.catalogues.replace("res-1", { operations: [] }, at);
    data.close();
    const files = {
      data: new DatabaseSync(path),
      logs: new DatabaseSync(resolve(root, "operations-logs.sqlite")),
    };
    try {
      // The version the release before refuses anything newer than.
      assert.equal(
        Number(files.data.prepare("PRAGMA user_version").get()!.user_version),
        1,
      );
      // Each fails with "no such column" when the schema moved on.
      for (const [file, sql, ...args] of previousReleaseQueries)
        files[file].prepare(sql).all(...args);
      assert.equal(
        files.data
          .prepare("SELECT COUNT(*) n FROM samples WHERE connection_id=?")
          .get("res-1")!.n,
        1,
      );
      assert.deepEqual(
        files.logs
          .prepare("SELECT body FROM log_lines WHERE connection_id=?")
          .all("res-1")
          .map((r) => r.body),
        ["started"],
      );
    } finally {
      files.data.close();
      files.logs.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("operations files an earlier build renamed get their compatible column back, with their history", () => {
  const root = mkdtempSync(resolve(tmpdir(), "ops-data-"));
  try {
    const path = resolve(root, "operations.sqlite");
    const data = new OperationsData(path);
    const at = "2026-11-01T00:00:00.000Z";
    data.record([
      { resourceId: "res-1", checkId: "production", at, status: "down" },
    ]);
    data.logs.add("res-1", {
      lines: [{ cursor: "1", time: at, severity: 9, body: "started" }],
    });
    data.close();
    for (const file of ["operations.sqlite", "operations-logs.sqlite"]) {
      const db = new DatabaseSync(resolve(root, file));
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => String(r.name));
      for (const table of tables)
        if (
          db
            .prepare(
              "SELECT 1 FROM pragma_table_info(?) WHERE name='connection_id'",
            )
            .get(table)
        )
          db.exec(
            `ALTER TABLE "${table}" RENAME COLUMN connection_id TO resource_id`,
          );
      db.close();
    }
    const reopened = new OperationsData(path);
    assert.equal(reopened.samples("res-1", "production").length, 1);
    assert.deepEqual(
      reopened.logs.query(["res-1"], {}).lines.map((l) => l.body),
      ["started"],
    );
    reopened.close();
    for (const file of ["operations.sqlite", "operations-logs.sqlite"]) {
      const db = new DatabaseSync(resolve(root, file));
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) n FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type='table' AND c.name='resource_id'",
          )
          .get()!.n,
        0,
        file,
      );
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
