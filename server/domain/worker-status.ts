import { entity, now, type Store } from "../store.ts";

export interface WorkerStatusHost {
  recover(): void;
}

export function createWorkerStatus(store: Store, host: WorkerStatusHost) {
  function workerStatus() {
    const record = store.get("meta", "worker:status");
    const worker = record ? JSON.parse(record.value) : { status: "offline" };
    if (worker.seenAt && Date.now() - Date.parse(worker.seenAt) > 45_000)
      return { ...worker, status: "offline" };
    return worker;
  }

  /** What clients show of the worker, as a comparable key. */
  function workerShown() {
    const w = workerStatus();
    return {
      status: w.status,
      key: JSON.stringify([w.status, w.subscriptions, w.agentImage]),
    };
  }

  // What clients were last told of the worker. They loaded what the stored
  // report shows, so its expiry still counts after a restart.
  let announcedWorker = workerShown().key;

  /**
   * Runs `also`, which may write the worker's report or liveness, and
   * announces a changed worker in the same transaction. A change counts
   * against what was announced and against what clients could read just
   * before: a reader may have seen an overdue worker as offline before
   * anything announced it, and the write that revives it must say so.
   */
  function announceWorker<T>(also: () => T): T {
    let shown = announcedWorker;
    const result = store.transaction(() => {
      const before = workerShown().key;
      const value = also();
      const nowShown = workerShown();
      if (nowShown.key !== announcedWorker || nowShown.key !== before)
        store.event("worker.status", { status: nowShown.status });
      shown = nowShown.key;
      return value;
    });
    // Only an announcement that committed counts as made.
    announcedWorker = shown;
    return result;
  }

  /** Stores the worker's report, announcing what clients show if it changed. */
  function reportWorker(report: Record<string, unknown>) {
    announceWorker(() => {
      store.put("meta", {
        ...entity("worker:status"),
        value: JSON.stringify({ ...report, seenAt: now() }),
      });
      host.recover();
    });
  }

  /**
   * Announces a worker whose shown status changed without a write, one gone
   * overdue; otherwise only reads, taking no write transaction.
   */
  function checkWorker() {
    if (workerShown().key !== announcedWorker) announceWorker(() => {});
  }

  return { workerStatus, announceWorker, reportWorker, checkWorker };
}

export type WorkerStatus = ReturnType<typeof createWorkerStatus>;
