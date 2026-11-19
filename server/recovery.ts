import { Domain, redact } from "./domain.ts";
import { entity, eventRetentionMs, type Store } from "./store.ts";

/**
 * The application owns lease expiry even when no worker is alive to poll it;
 * the same tick fires due automation schedules.
 */
export function startLeaseRecovery(domain: Domain, intervalMs = 5000) {
  let untimed = false;
  const recover = () => {
    try {
      domain.store.transaction(() => domain.recover());
    } catch (error) {
      console.error(`Execution recovery: ${redact(String(error))}`);
    }
    try {
      // Due automation schedules fire on the same tick. Automations install
      // it on the application's Domain; recovery on any other fires nothing.
      if (domain.tick) domain.store.transaction(() => domain.tick!());
      else if (!untimed) {
        untimed = true;
        console.error(
          "Automation schedules: no schedule tick is installed on this Domain, so scheduled automations will not fire; start recovery on the application's Domain.",
        );
      }
    } catch (error) {
      console.error(`Automation schedules: ${redact(String(error))}`);
    }
  };
  recover();
  const timer = setInterval(recover, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * When freed space is worth returning to the disk. Vacuuming rewrites the
 * whole database and pauses the application for as long, so it runs only
 * when a quarter of the file, and at least 50 MB, is free, at most weekly,
 * and never while an agent turn runs.
 */
export const vacuumPolicy = {
  minFreeFraction: 0.25,
  minFreeBytes: 50 * 1024 * 1024,
  intervalMs: 7 * 24 * 60 * 60_000,
};
/** Vacuums the database if the policy allows it now; reports whether it did. */
export function compactIfWorthwhile(
  store: Store,
  policy = vacuumPolicy,
  at = Date.now(),
) {
  const { total, free } = store.space();
  if (free < policy.minFreeBytes || free < total * policy.minFreeFraction)
    return false;
  const last = store.get("meta", "maintenance:vacuum");
  if (last && at - Date.parse(JSON.parse(last.value).at) < policy.intervalMs)
    return false;
  if (store.list("executions", { status: "running", limit: 1 }).length)
    return false;
  // Recorded first, so a vacuum that fails (a full disk) waits a week too.
  store.put("meta", {
    ...entity("maintenance:vacuum"),
    value: JSON.stringify({ at: new Date(at).toISOString() }),
  });
  const started = Date.now();
  store.vacuum();
  const mb = (bytes: number) => Math.round(bytes / 1e6);
  console.log(
    `Compacted the workbench database from ${mb(total)} MB to ${mb(store.space().total)} MB in ${((Date.now() - started) / 1000).toFixed(1)} s.`,
  );
  return true;
}
/** Removes expired events, then compacts when worthwhile, at start and hourly. */
export function startEventRetention(store: Store, intervalMs = 60 * 60_000) {
  const prune = () => {
    try {
      store.pruneEvents(new Date(Date.now() - eventRetentionMs).toISOString());
    } catch (error) {
      console.error(`Event retention: ${redact(String(error))}`);
    }
    try {
      compactIfWorthwhile(store);
    } catch (error) {
      console.error(`Database compaction: ${redact(String(error))}`);
    }
  };
  prune();
  const timer = setInterval(prune, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
