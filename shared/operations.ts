// Project operations: what the application, the runner and the UI share. A
// connection is one monitored resource; a project has as many as it needs.
import type { Entity } from "./types.ts";

/** What a check last concluded, after its debounce. */
export type CheckState = "ok" | "degraded" | "down" | "unknown";
/** What the owner sees: a check's state, or why it can't be trusted right now. */
export type SignalState = CheckState | "stale" | "blocked";
export type ConnectionStatus =
  | "awaiting_key"
  | "awaiting_deploy"
  | "connected"
  | "needs_sign_in"
  | "clock_skew"
  | "failing"
  | "paused";
export type OperationsHealth = "ok" | "attention" | "stale";

export interface OperationsCheck {
  id: string;
  label: string;
  state: CheckState;
  /** How often it should be observed; three missed intervals make it stale. */
  intervalMs: number;
  observedAt?: string;
  okAt?: string;
  /** When it entered its current state. */
  sinceAt?: string;
  /** A different result seen once, and how often, before the state changes. */
  pending?: CheckState;
  pendingCount?: number;
  output?: string;
  value?: string | number;
  unit?: string;
}
export interface ContractState {
  format?: string;
  app?: string;
  build?: string;
  capabilities?: string[];
  checkedAt: string;
  conformance: "pass" | "fail";
  /** Each thing the app gets wrong, in the checker's words. */
  problems?: string[];
}
export interface LogCollection {
  /** When the app last answered. */
  okAt?: string;
  /** Since when it hasn't, and why. */
  failedAt?: string;
  error?: string;
}
export interface Connection extends Entity {
  ownerId: string;
  projectId: string;
  name: string;
  /** Who answers it: `probe`, `ops-contract`, later a platform's provider. */
  provider: string;
  /** A platform's own resource, for providers with an account. */
  resourceType?: string;
  resourceId?: string;
  accountId?: string;
  /** The only origin its requests may reach. */
  baseUrl?: string;
  origin: "discovered" | "owner" | "agent";
  capabilities: ("health" | "logs" | "queues" | "deployments")[];
  status: ConnectionStatus;
  /** What a paused connection returns to. */
  resumeStatus?: ConnectionStatus;
  /** Probes: the text a healthy response must contain, if any. */
  expectText?: string;
  /** Contract apps: the project's public key, which is not a secret. */
  publicKey?: string;
  keyId?: string;
  contract?: ContractState;
  checks: Record<string, OperationsCheck>;
  /** The session implementing the contract, and the request that starts it. */
  sessionId?: string;
  pendingSession?: {
    requestId: string;
    repositoryId?: string;
    model?: unknown;
    origin?: { sessionId: string; executionId?: string; followUp?: boolean };
  };
  testRequestedAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  /** Failures in a row, which space out checks of a failing app. */
  errors?: number;
  nextDueAt?: string;
  nextConformanceAt?: string;
  /** Collecting logs, for an app that offers them. The cursor is with the lines. */
  logs?: LogCollection;
  logErrors?: number;
  nextLogsAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
/** A connection as owners and agents see it: never its lease or schedule. */
export type ConnectionView = Omit<
  Connection,
  | "leaseToken"
  | "leaseExpiresAt"
  | "pendingSession"
  | "nextDueAt"
  | "nextConformanceAt"
  | "errors"
  | "testRequestedAt"
  | "logErrors"
  | "nextLogsAt"
> & { testing: boolean };
export interface OperationsSignal {
  connectionId: string;
  connectionName: string;
  checkId: string;
  label: string;
  state: SignalState;
  observedAt?: string;
  sinceAt?: string;
  output?: string;
  value?: string | number;
  unit?: string;
  /** The share of the last 24 hours it passed, once there are samples. */
  uptime24h?: number;
}
export interface RunnerState {
  status: "online" | "offline" | "never" | "outdated";
  seenAt?: string;
  version?: string;
  message?: string;
}
export interface OperationsOverview {
  runner: RunnerState;
  connections: ConnectionView[];
  signals: OperationsSignal[];
  /** Where this project's logs come from; empty until an app offers them. */
  logs: LogSource[];
}
/** One stored log line. A gap marks lines the app no longer had. */
export interface LogLine {
  id: number;
  connectionId: string;
  time: string;
  severity: number;
  severityText?: string;
  body: string;
  attributes?: Record<string, string>;
  gap?: boolean;
  /** A gap's start: its end is `time`. */
  gapFrom?: string;
}
export const logSeverities = ["debug", "info", "warn", "error"] as const;
export type LogSeverity = (typeof logSeverities)[number];
/** OpenTelemetry's severity numbers, where each level starts. */
export const logFloors = {
  debug: 5,
  info: 9,
  warn: 13,
  error: 17,
  fatal: 21,
} as const;
/** A level's name for lines that gave only a number. */
export const logLevelName = (severity: number) =>
  severity >= logFloors.fatal
    ? "FATAL"
    : severity >= logFloors.error
      ? "ERROR"
      : severity >= logFloors.warn
        ? "WARN"
        : severity >= logFloors.info
          ? "INFO"
          : severity >= logFloors.debug
            ? "DEBUG"
            : severity >= 1
              ? "TRACE"
              : "";
export const logsIntervalMs = 30_000;
/** Failures in a row before logs count as unavailable, so one blip stays quiet. */
const logFailuresShown = 2;
export interface LogSource {
  connectionId: string;
  name: string;
  state: "live" | "waiting" | "unavailable" | "stale" | "blocked" | "paused";
  okAt?: string;
  /** When they became unavailable. */
  since?: string;
  message?: string;
}

/** Silence after which the owner is told monitoring has paused. */
export const runnerOfflineMs = 2 * 60_000;
/** Two results in a row change a check's state, so one blip never alerts. */
export const debounceCount = 2;
export const staleIntervals = 3;
/** The checks of these connection states wait on the connection, not the app. */
const blockedStatus = new Set<ConnectionStatus>([
  "awaiting_key",
  "awaiting_deploy",
  "needs_sign_in",
  "clock_skew",
]);

/** Moves a check by one observation, debounced; the first success counts at once. */
export function observeCheck(
  check: OperationsCheck,
  observed: Exclude<CheckState, "unknown">,
  at: string,
  detail: Pick<OperationsCheck, "output" | "value" | "unit"> = {},
): OperationsCheck {
  const next: OperationsCheck = {
    ...check,
    observedAt: at,
    output: detail.output,
    value: detail.value,
    unit: detail.unit,
    ...(observed === "ok" && { okAt: at }),
  };
  if (observed === check.state)
    return { ...next, pending: undefined, pendingCount: undefined };
  if (check.state === "unknown" && observed === "ok")
    return {
      ...next,
      state: "ok",
      sinceAt: at,
      pending: undefined,
      pendingCount: undefined,
    };
  const count = check.pending === observed ? (check.pendingCount ?? 0) + 1 : 1;
  if (count >= debounceCount)
    return {
      ...next,
      state: observed,
      sinceAt: at,
      pending: undefined,
      pendingCount: undefined,
    };
  return { ...next, pending: observed, pendingCount: count };
}

/** What the owner should believe about a check at this moment. */
export function signalState(
  connection: Pick<Connection, "status" | "provider">,
  check: OperationsCheck,
  at = Date.now(),
): SignalState {
  if (connection.status === "paused") return "unknown";
  if (blockedStatus.has(connection.status)) return "blocked";
  // A failing app is checked less often; its last conclusion still holds.
  if (connection.status === "failing")
    return check.id === "service" ? check.state : "blocked";
  if (!check.observedAt) return "unknown";
  return at - Date.parse(check.observedAt) >
    check.intervalMs * staleIntervals + 5_000
    ? "stale"
    : check.state;
}
type LogFields = Pick<Connection, "status" | "logs" | "logErrors"> & {
  capabilities?: Connection["capabilities"];
};
/** Whether logs can be trusted to be current, for an app offering them. */
function logState(c: LogFields, at: number): LogSource["state"] | undefined {
  if (!c.capabilities?.includes("logs")) return undefined;
  if (c.status === "paused") return "paused";
  if (c.status === "needs_sign_in" || c.status === "clock_skew")
    return "blocked";
  if (c.status !== "connected" && c.status !== "failing") return "waiting";
  if ((c.logErrors ?? 0) >= logFailuresShown) return "unavailable";
  if (!c.logs?.okAt) return "waiting";
  return at - Date.parse(c.logs.okAt) > logsIntervalMs * staleIntervals + 5_000
    ? "stale"
    : "live";
}
export function logSource(
  c: LogFields & Pick<Connection, "id" | "name" | "lastError">,
  at = Date.now(),
): LogSource | undefined {
  const state = logState(c, at);
  if (!state) return undefined;
  return {
    connectionId: c.id,
    name: c.name,
    state,
    okAt: c.logs?.okAt,
    ...(state === "unavailable" && {
      since: c.logs?.failedAt,
      message: c.logs?.error,
    }),
    ...(state === "blocked" && { message: c.lastError }),
  };
}
const logSignalStates: Record<LogSource["state"], SignalState> = {
  live: "ok",
  waiting: "unknown",
  unavailable: "down",
  stale: "stale",
  blocked: "blocked",
  paused: "unknown",
};
/** A log source as one line of the Overview. */
export const logSignal = (source: LogSource): OperationsSignal => ({
  connectionId: source.connectionId,
  connectionName: source.name,
  checkId: "logs",
  label: "Logs",
  state: logSignalStates[source.state],
  observedAt: source.okAt,
  sinceAt: source.since,
  output: source.message,
});
const attentionStates = new Set<SignalState>(["down", "degraded", "blocked"]);
const troubled = new Set<ConnectionStatus>([
  "needs_sign_in",
  "clock_skew",
  "failing",
]);
/** One state for a project's dot. A project waiting on a deploy needs nothing. */
export function operationsHealth(
  connections: (Pick<Connection, "status" | "provider" | "checks"> &
    Partial<LogFields>)[],
  at = Date.now(),
): OperationsHealth | undefined {
  const live = connections.filter(
    (c) =>
      c.status !== "paused" &&
      c.status !== "awaiting_key" &&
      c.status !== "awaiting_deploy",
  );
  if (!live.length) return undefined;
  // A connection in trouble needs a look whatever its last checks said.
  if (live.some((c) => troubled.has(c.status))) return "attention";
  const states = live.flatMap((c) => {
    const checks = Object.values(c.checks);
    const logs = logState(c, at);
    return [
      ...(checks.length
        ? checks.map((check) => signalState(c, check, at))
        : [c.status === "connected" ? "unknown" : "blocked"]),
      ...(logs ? [logSignalStates[logs]] : []),
    ];
  });
  if (states.some((s) => attentionStates.has(s as SignalState)))
    return "attention";
  if (states.some((s) => s === "stale")) return "stale";
  return "ok";
}
/** What to tell the owner when a connection changed, or nothing. */
export function operationsNotification(
  before: Connection | undefined,
  after: Connection,
): { key: string; body: string }[] {
  const notices: { key: string; body: string }[] = [];
  if (after.status === "paused") return notices;
  if (
    before?.status !== after.status &&
    (after.status === "needs_sign_in" || after.status === "clock_skew")
  )
    notices.push({
      key: "connection",
      body:
        after.status === "clock_skew"
          ? `${after.name}: the app's clock looks wrong, so it refused the workbench.`
          : `${after.name}: the app no longer accepts the workbench's signature.`,
    });
  for (const check of Object.values(after.checks)) {
    const was = before?.checks[check.id]?.state;
    if (was === check.state || !was) continue;
    if (check.state === "down")
      notices.push({
        key: check.id,
        body: `${check.label} is down on ${after.name}.`,
      });
    else if (check.state === "degraded" && was !== "down")
      notices.push({
        key: check.id,
        body: `${check.label} is degraded on ${after.name}.`,
      });
    else if (check.state === "ok" && (was === "down" || was === "degraded"))
      notices.push({
        key: check.id,
        body: `${check.label} recovered on ${after.name}.`,
      });
  }
  return notices;
}
export const operationsTag = (connectionId: string, key: string) =>
  `ops:${connectionId}:${key}`;
/** Opens a project's operations in the workspace (web/notifications.ts reads it). */
export const operationsLink = (projectId: string) =>
  `/?project=${encodeURIComponent(projectId)}&panel=operations`;
