// A process-lifetime OS lock, independent of ports and work records. SQLite
// releases its file lock even after SIGKILL; never unlink this file, since
// another process may already have it open. It contains no application state.
import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function acquireInstallation(database: string): () => void {
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  let canonical: string;
  try {
    canonical = realpathSync(database);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    canonical = resolve(realpathSync(dirname(database)), basename(database));
  }
  const lock = new DatabaseSync(`${canonical}.ownership`);
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  } catch (error) {
    lock.close();
    if ([5, 6].includes((error as { errcode: number }).errcode))
      throw new Error(
        "Another workbench application owns this database. Stop its launcher before starting another instance, even on different ports.",
        { cause: error },
      );
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lock.close();
  };
}
