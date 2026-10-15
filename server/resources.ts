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
