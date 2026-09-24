import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Store } from "../server/store.ts";
import {
  applyMonitoringCleanup,
  inventoryMonitoring,
  manifestDigest,
  type CleanupManifest,
} from "../server/cleanup-monitoring.ts";
const [mode, dataArg, executionArg, repositoryArg, manifestArg] =
  process.argv.slice(2);
if (
  !(
    ["inventory", "apply"].includes(mode) &&
    dataArg &&
    executionArg &&
    repositoryArg &&
    manifestArg
  )
)
  throw new Error(
    "Usage: cleanup-monitoring.ts inventory|apply DATA_DIR EXECUTION_DIR REPOSITORY_ROOT MANIFEST.json (all absolute; services stopped for apply)",
  );
const [dataDir, executionDir, repositoryRoot, manifestPath] = [
  dataArg,
  executionArg,
  repositoryArg,
  manifestArg,
].map((p) => resolve(p));
const database = resolve(dataDir, "workspace.sqlite");
if (!existsSync(database)) throw new Error("Database does not exist");
const store = new Store(database, { allowLegacy: true });
try {
  if (mode === "inventory") {
    const manifest = inventoryMonitoring(
      store,
      database,
      dataDir,
      executionDir,
      repositoryRoot,
    );
    writeFileSync(
      manifestPath,
      JSON.stringify(
        { ...manifest, digest: manifestDigest(manifest) },
        null,
        2,
      ),
      { flag: "wx", mode: 0o600 },
    );
    console.log(
      `Inventory written to ${manifestPath}. Review ${manifest.review.length} affected records and external locations before apply.`,
    );
  } else {
    const { digest, ...manifest } = JSON.parse(
      readFileSync(manifestPath, "utf8"),
    ) as CleanupManifest & { digest: string };
    if (digest !== manifestDigest(manifest) || manifest.database !== database)
      throw new Error("Manifest checksum or database path mismatch");
    applyMonitoringCleanup(store, manifest, dataDir, executionDir);
    console.log(
      "Database and listed filesystem cleanup complete. External copies and schedulers still require operator review.",
    );
  }
} finally {
  store.close();
}
