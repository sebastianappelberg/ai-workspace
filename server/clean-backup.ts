import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

function run(program: string, args: string[]) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    maxBuffer: 30_000_000,
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `${program} verification failed: ${result.error?.message || result.stderr.trim()}`,
    );
  return result.stdout;
}
export function verifyCleanBackup(archive: string) {
  const file = resolve(archive);
  const checksum = readFileSync(`${file}.sha256`, "utf8")
    .trim()
    .split(/\s+/)[0];
  const actual = run("sha256sum", [file]).trim().split(/\s+/)[0];
  if (checksum !== actual) throw new Error("Backup checksum mismatch");
  run("gzip", ["-t", file]);
  const entries = run("tar", ["-tzf", file]).split("\n").filter(Boolean);
  const databaseEntry = "var/lib/ai-workspace/workspace.sqlite";
  const current = run("tar", ["-tvzf", file, "opt/ai-workspace/current"]);
  const target = current.split(" -> ")[1]?.trim();
  const release = target?.match(
    /^\/opt\/ai-workspace\/releases\/([^/\s]+)$/,
  )?.[1];
  if (
    !entries.includes(databaseEntry) ||
    !release ||
    !entries.includes(
      `opt/ai-workspace/releases/${release}/server/cleanup-monitoring.ts`,
    )
  )
    throw new Error("Backup lacks a database or compatible release");
  if (
    entries.some(
      (item) => item.startsWith("/") || item.split("/").includes(".."),
    )
  )
    throw new Error("Unsafe archive entry");
  const temp = mkdtempSync(join(tmpdir(), "workspace-backup-check-"));
  try {
    const selected = entries.filter(
      (item) =>
        item === databaseEntry ||
        item === `${databaseEntry}-wal` ||
        item === `${databaseEntry}-shm`,
    );
    run("tar", ["-xzf", file, "-C", temp, "--", ...selected]);
    const dbPath = join(temp, databaseEntry);
    if (!existsSync(dbPath))
      throw new Error("Backup database missing after extraction");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const integrity = db.prepare("PRAGMA integrity_check").get() as {
        integrity_check: string;
      };
      if (integrity.integrity_check !== "ok")
        throw new Error("Backup database integrity check failed");
      const count = db
        .prepare(
          "SELECT count(*) AS total FROM records WHERE kind IN ('monitors','observations','gaps') OR (kind='attention' AND json_extract(data,'$.kind')='incident') OR (kind='workItems' AND json_extract(data,'$.description') LIKE '%Evidence at capture:%' AND json_extract(data,'$.description') LIKE '%Observed status:%') OR (kind='meta' AND id LIKE 'monitoring:%') OR (kind='meta' AND id='cleanup:operations-removal' AND json_extract(data,'$.value')!='complete')",
        )
        .get() as { total: number };
      if (count.total)
        throw new Error(
          "Backup retains legacy operations records or pending cleanup",
        );
    } finally {
      db.close();
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return {
    checksum: actual,
    entries: entries.length,
    database: "ok",
    legacyRecords: 0,
  };
}
