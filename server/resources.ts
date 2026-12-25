import { cpus, freemem, loadavg, totalmem } from "node:os";
import { readFileSync } from "node:fs";

/** CPU and memory one session's containers use, from `docker stats`. */
export interface SessionResources {
  sessionId: string;
  cpuPercent: number;
  memoryBytes: number;
  containers: {
    /** runtime, engine, agent, or service:<name>. */
    role: string;
    cpuPercent: number;
    memoryBytes: number;
    memoryLimitBytes?: number;
  }[];
}
export interface ResourceReport {
  checkedAt: string;
  host: {
    cpus: number;
    load: [number, number, number];
    memoryTotalBytes: number;
    memoryAvailableBytes: number;
    swapTotalBytes?: number;
    swapFreeBytes?: number;
  };
  sessions: SessionResources[];
}

// The busiest sessions are kept when there are more than a report holds.
const maxSessions = 100;
const units: Record<string, number> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};
export function parseBytes(value: string) {
  const m = /^\s*([\d.]+)\s*([a-z]+)\s*$/i.exec(value);
  const unit = m && units[m[2].toLowerCase()];
  return unit ? Math.round(Number(m[1]) * unit) : undefined;
}

/**
 * Groups `docker stats` rows by session. `listed` is tab-separated
 * `ID, name, workbench.session label, workbench.role label` from `docker ps`.
 */
export function sessionResources(
  listed: string,
  stats: string,
): SessionResources[] {
  const containers = new Map<string, { sessionId: string; role: string }>();
  for (const line of listed.split("\n")) {
    const [id, name, sessionId, label] = line.trim().split("\t");
    if (!id || !name || !sessionId) continue;
    const suffix = name.startsWith(`workbench-${sessionId}-`)
      ? name.slice(`workbench-${sessionId}-`.length)
      : "";
    const role =
      label === "agent"
        ? "agent"
        : suffix === "runtime" || suffix === "engine"
          ? suffix
          : suffix
            ? `service:${suffix}`
            : label || "other";
    containers.set(id.slice(0, 12), { sessionId, role });
  }
  const sessions = new Map<string, SessionResources>();
  for (const line of stats.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let row: Record<string, string>;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const known = containers.get(String(row.ID ?? "").slice(0, 12));
    if (!known) continue;
    const [used, limit] = String(row.MemUsage ?? "").split("/");
    const memoryBytes = parseBytes(used ?? "") ?? 0;
    const memoryLimitBytes = parseBytes(limit ?? "");
    const cpuPercent = Number.parseFloat(String(row.CPUPerc ?? "")) || 0;
    const session = sessions.get(known.sessionId) ?? {
      sessionId: known.sessionId,
      cpuPercent: 0,
      memoryBytes: 0,
      containers: [],
    };
    session.cpuPercent =
      Math.round((session.cpuPercent + cpuPercent) * 100) / 100;
    session.memoryBytes += memoryBytes;
    session.containers.push({
      role: known.role,
      cpuPercent,
      memoryBytes,
      ...(memoryLimitBytes && { memoryLimitBytes }),
    });
    sessions.set(known.sessionId, session);
  }
  return [...sessions.values()]
    .sort((a, b) => b.memoryBytes - a.memoryBytes)
    .slice(0, maxSessions);
}

/** Memory and load of the machine the worker runs on. */
export function hostResources(): ResourceReport["host"] {
  const host: ResourceReport["host"] = {
    cpus: cpus().length,
    load: loadavg().map((x) => Math.round(x * 100) / 100) as [
      number,
      number,
      number,
    ],
    memoryTotalBytes: totalmem(),
    memoryAvailableBytes: freemem(),
  };
  // Linux reports reclaimable memory and swap; elsewhere free memory stands in.
  try {
    const info = readFileSync("/proc/meminfo", "utf8");
    const kib = (key: string) => {
      const m = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(info);
      return m ? Number(m[1]) * 1024 : undefined;
    };
    host.memoryAvailableBytes =
      kib("MemAvailable") ?? host.memoryAvailableBytes;
    host.swapTotalBytes = kib("SwapTotal");
    host.swapFreeBytes = kib("SwapFree");
  } catch {
    /* Not Linux. */
  }
  return host;
}

export const defaultMaxLowMemoryWatermarkBytes = Math.round(1.5 * 1024 ** 3);
export const defaultLowMemoryFraction = 0.2;

export function defaultLowMemoryWatermark(totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.min(
    defaultMaxLowMemoryWatermarkBytes,
    Math.floor(totalBytes * defaultLowMemoryFraction),
  );
}

const watermarkUnits: Record<string, number> = {
  m: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gib: 1024 ** 3,
  mb: 1e6,
  gb: 1e9,
};

/** Parses MEMORY_LOW_WATERMARK (e.g. 1536m, 2g, or "off"). */
export function parseMemoryWatermark(value?: string): number | undefined {
  if (value === undefined) return undefined;
  if (value === "off") return 0;
  const m = /^([1-9]\d*)(m|g|mb|gb|mib|gib)$/i.exec(value);
  const unit = m && watermarkUnits[m[2].toLowerCase()];
  if (!m || !unit)
    throw new Error(
      'MEMORY_LOW_WATERMARK must be a size such as 1536m, 2g, or "off"',
    );
  const bytes = Number(m[1]) * unit;
  if (!Number.isSafeInteger(bytes))
    throw new Error(
      'MEMORY_LOW_WATERMARK must be a size such as 1536m, 2g, or "off"',
    );
  return bytes;
}

export function memoryWatermarkBytes(
  totalBytes: number,
  configuredBytes?: number,
): number {
  return configuredBytes !== undefined
    ? configuredBytes
    : defaultLowMemoryWatermark(totalBytes);
}

export function memoryDeficitBytes(
  host: Pick<
    ResourceReport["host"],
    "memoryTotalBytes" | "memoryAvailableBytes"
  >,
  configuredWatermarkBytes?: number,
): number {
  const watermark = memoryWatermarkBytes(
    host.memoryTotalBytes,
    configuredWatermarkBytes,
  );
  if (!(watermark > 0)) return 0;
  return Math.max(0, watermark - host.memoryAvailableBytes);
}

export interface PressureCandidate {
  id: string;
  lastUsedAt: string;
}

export type OrderedPressureCandidate<
  T extends PressureCandidate = PressureCandidate,
> = T & { memoryBytes: number };

const lastUsedMs = (value: string) => {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
};

/** Orders idle candidates heaviest-first by memoryBytes, falling back to LRU. */
export function orderByMemoryPressure<T extends PressureCandidate>(
  candidates: readonly T[],
  sessions: readonly Pick<SessionResources, "sessionId" | "memoryBytes">[] = [],
): OrderedPressureCandidate<T>[] {
  const memoryBySession = new Map(
    sessions.map((session) => [session.sessionId, session.memoryBytes]),
  );
  return candidates
    .map((candidate) => ({
      ...candidate,
      memoryBytes: memoryBySession.get(candidate.id) ?? 0,
    }))
    .sort(
      (a, b) =>
        b.memoryBytes - a.memoryBytes ||
        lastUsedMs(a.lastUsedAt) - lastUsedMs(b.lastUsedAt) ||
        a.id.localeCompare(b.id),
    );
}

/** Evicts idle candidates heaviest-first until memory recovers above watermark. */
export async function evictUnderMemoryPressure<
  T extends PressureCandidate,
>(options: {
  candidates: readonly T[];
  sessions?: readonly Pick<SessionResources, "sessionId" | "memoryBytes">[];
  host: () => Pick<
    ResourceReport["host"],
    "memoryTotalBytes" | "memoryAvailableBytes"
  >;
  watermarkBytes?: number;
  canEvict?: (candidate: OrderedPressureCandidate<T>) => boolean;
  evict: (candidate: OrderedPressureCandidate<T>) => Promise<boolean>;
  stopping?: () => boolean;
}): Promise<OrderedPressureCandidate<T>[]> {
  const deficit = memoryDeficitBytes(options.host(), options.watermarkBytes);
  if (deficit <= 0 || !options.candidates.length) return [];
  const evicted: OrderedPressureCandidate<T>[] = [];
  let reclaimed = 0;
  for (const candidate of orderByMemoryPressure(
    options.candidates,
    options.sessions,
  )) {
    if (options.stopping?.() || reclaimed >= deficit) break;
    if (
      evicted.length > 0 &&
      memoryDeficitBytes(options.host(), options.watermarkBytes) <= 0
    )
      break;
    if (options.canEvict && !options.canEvict(candidate)) continue;
    if (await options.evict(candidate)) {
      evicted.push(candidate);
      reclaimed += candidate.memoryBytes;
    }
  }
  return evicted;
}

export interface SessionActivity {
  readonly operationsCount: number;
  busy(sessionId: string): boolean;
  trackOperation<T>(
    sessionId: string | undefined,
    run: () => Promise<T>,
  ): Promise<T>;
  trackRpc<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
}

/**
 * Tracks active environment operations and overlapping short RPC calls per
 * session so maintenance never sleeps a session while work is still running.
 */
export function createSessionActivity(): SessionActivity {
  const operations = new Set<{ sessionId?: string }>();
  const rpcs = new Map<string, number>();
  const releaseRpc = (sessionId: string) => {
    const remaining = (rpcs.get(sessionId) ?? 1) - 1;
    if (remaining > 0) rpcs.set(sessionId, remaining);
    else rpcs.delete(sessionId);
  };
  return {
    get operationsCount() {
      return operations.size;
    },
    busy(sessionId: string) {
      if ((rpcs.get(sessionId) ?? 0) > 0) return true;
      for (const operation of operations) {
        if (operation.sessionId === sessionId) return true;
      }
      return false;
    },
    trackOperation<T>(
      sessionId: string | undefined,
      run: () => Promise<T>,
    ): Promise<T> {
      const entry = { sessionId };
      operations.add(entry);
      let promise: Promise<T>;
      try {
        promise = run();
      } catch (error) {
        operations.delete(entry);
        return Promise.reject(error);
      }
      return promise.finally(() => {
        operations.delete(entry);
      });
    },
    trackRpc<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
      rpcs.set(sessionId, (rpcs.get(sessionId) ?? 0) + 1);
      let promise: Promise<T>;
      try {
        promise = run();
      } catch (error) {
        releaseRpc(sessionId);
        return Promise.reject(error);
      }
      return promise.finally(() => {
        releaseRpc(sessionId);
      });
    },
  };
}

export interface MemoryMaintenanceOptions<E> {
  listEnvironments: () => Promise<E>;
  host: () => Pick<
    ResourceReport["host"],
    "memoryTotalBytes" | "memoryAvailableBytes"
  >;
  watermarkBytes?: number;
  stopUnusedPreviews: (environments: E) => Promise<unknown>;
  sleepNormalIdle: (environments: E) => Promise<PressureCandidate[]>;
  pressureCandidates: (environments: E) => PressureCandidate[];
  sessions: () =>
    readonly Pick<SessionResources, "sessionId" | "memoryBytes">[] | undefined;
  canEvict: (candidate: OrderedPressureCandidate) => boolean;
  evict: (candidate: OrderedPressureCandidate) => Promise<boolean>;
  maintainStorage?: (environments: E) => Promise<unknown> | void;
  stopping?: () => boolean;
}

/**
 * Coordinates one worker maintenance pass under memory pressure:
 * - Always attempts unused preview reclamation before pressure-evicting idle
 *   environments, even when memory drops below the watermark mid-pass.
 * - Refreshes the environment listing after stopping unused previews before
 *   acting on it so work that began during preview stops is respected.
 */
export async function runMemoryMaintenance<E>(
  options: MemoryMaintenanceOptions<E>,
): Promise<{
  environments: E;
  previewsStopped: boolean;
  evicted: OrderedPressureCandidate[];
}> {
  const underPressure = () =>
    memoryDeficitBytes(options.host(), options.watermarkBytes) > 0;
  let environments = await options.listEnvironments();
  let previewsStopped = false;
  let evicted: OrderedPressureCandidate[] = [];
  if (options.stopping?.()) return { environments, previewsStopped, evicted };
  if (underPressure()) {
    await options.stopUnusedPreviews(environments);
    previewsStopped = true;
    if (options.stopping?.()) return { environments, previewsStopped, evicted };
    environments = await options.listEnvironments();
    if (options.stopping?.()) return { environments, previewsStopped, evicted };
  }
  let candidates = await options.sleepNormalIdle(environments);
  if (options.stopping?.()) return { environments, previewsStopped, evicted };
  if (underPressure()) {
    if (!previewsStopped) {
      await options.stopUnusedPreviews(environments);
      previewsStopped = true;
      if (options.stopping?.())
        return { environments, previewsStopped, evicted };
      if (underPressure()) {
        environments = await options.listEnvironments();
        if (options.stopping?.())
          return { environments, previewsStopped, evicted };
        candidates = options.pressureCandidates(environments);
      } else {
        candidates = [];
      }
    }
    if (candidates.length > 0 && underPressure()) {
      evicted = await evictUnderMemoryPressure({
        candidates,
        sessions: options.sessions(),
        host: options.host,
        watermarkBytes: options.watermarkBytes,
        canEvict: options.canEvict,
        evict: options.evict,
        stopping: options.stopping,
      });
    }
  }
  if (options.stopping?.()) return { environments, previewsStopped, evicted };
  await options.maintainStorage?.(environments);
  if (options.stopping?.()) return { environments, previewsStopped, evicted };
  if (!previewsStopped) await options.stopUnusedPreviews(environments);
  return { environments, previewsStopped, evicted };
}
