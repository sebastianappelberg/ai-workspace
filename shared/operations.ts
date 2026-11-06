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
const attentionStates = new Set<SignalState>(["down", "degraded", "blocked"]);
const troubled = new Set<ConnectionStatus>([
  "needs_sign_in",
  "clock_skew",
  "failing",
]);
/** One state for a project's dot. A project waiting on a deploy needs nothing. */
export function operationsHealth(
  connections: Pick<Connection, "status" | "provider" | "checks">[],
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
    return checks.length
      ? checks.map((check) => signalState(c, check, at))
      : [c.status === "connected" ? "unknown" : "blocked"];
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
