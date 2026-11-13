// Project operations: what the application, the runner and the UI share. A
// connection is one monitored resource; a project has as many as it needs.
import type { Entity } from "./types.ts";
import type {
  PlatformArea,
  PlatformDomain,
  ProductionSummary,
} from "./platforms.ts";
import type {
  OperationFieldSpec,
  OperationSpec,
} from "../docs/operations/check.mjs";
export type { OperationFieldSpec, OperationSpec };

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
  capabilities: ("health" | "logs" | "queues" | "operations" | "deployments")[];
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
  /** Collecting queues, for an app that offers them. Items are with the samples. */
  queues?: QueueCollection;
  queueErrors?: number;
  nextQueuesAt?: string;
  /** The owner asked for a fresh look, or a batch just changed things. */
  queuesRequestedAt?: string;
  /** A platform resource, such as a Pages project: what was last collected. */
  platform?: PlatformState;
  nextDeploymentsAt?: string;
  deployErrors?: number;
  /** Deployments whose build log is wanted: failed in production, or asked for. */
  logRequests?: string[];
  /** The catalogue of operations, for an app that offers them. It's with the samples. */
  operations?: CatalogueCollection;
  operationErrors?: number;
  nextOperationsAt?: string;
  operationsRequestedAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
export interface PlatformState {
  /** The `platformResources` record it follows. */
  resourceId: string;
  externalAccountId: string;
  name: string;
  tag?: string;
  /** Where production builds come from, if known. */
  productionBranch?: string;
  repository?: string;
  domains: PlatformDomain[];
  /** The deployment serving production, as last seen. */
  live?: string;
  /** A deployment is on its way, so it's looked at more often. */
  active?: boolean;
  /** What the token was refused while collecting, such as builds. */
  missing?: PlatformArea[];
  okAt?: string;
  failedAt?: string;
  error?: string;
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
  | "queueErrors"
  | "nextQueuesAt"
  | "queuesRequestedAt"
  | "nextDeploymentsAt"
  | "deployErrors"
  | "operationErrors"
  | "nextOperationsAt"
  | "operationsRequestedAt"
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
  /** The queues each app offers; empty until one does. */
  queues: QueueSource[];
  /** The operations each app offers, as last read; empty until one does. */
  catalogues: CatalogueSource[];
  /** Batches waiting for Apply or still running, then the latest finished. */
  batches: OpsBatchView[];
  /** What happened lately, newest first. */
  activity: OpsActivity[];
  /** Domains, hosting and what's live, once anything serves the project. */
  production?: ProductionSummary;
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
    (after.status === "needs_sign_in" || after.status === "clock_skew") &&
    // A platform account's token tells the owner once, for all its resources.
    !after.accountId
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
    // A platform's facts count from first sight: a build already failing is news.
    const platform =
      was === check.state
        ? null
        : platformNotice(after, check, was ?? "unknown");
    if (platform !== undefined) {
      if (platform) notices.push({ key: check.id, body: platform });
      continue;
    }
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
/** Platform facts in their own words; `undefined` for any other check. */
function platformNotice(
  c: Connection,
  check: OperationsCheck,
  was: CheckState,
): string | null | undefined {
  if (check.id === "production")
    return check.state === "degraded" || check.state === "down"
      ? `${c.name}: ${check.output || "the latest production build failed"}.`
      : check.state === "ok" && (was === "degraded" || was === "down")
        ? `A production deployment is live again on ${c.name}.`
        : null;
  if (check.id.startsWith("domain:"))
    return check.state === "degraded" || check.state === "down"
      ? `${check.label} has a problem on ${c.name}${check.output ? `: ${check.output}` : ""}.`
      : check.state === "ok" && (was === "degraded" || was === "down")
        ? `${check.label} recovered on ${c.name}.`
        : null;
  return undefined;
}
export const operationsTag = (connectionId: string, key: string) =>
  `ops:${connectionId}:${key}`;
/** Opens a project's operations in the workspace (web/notifications.ts reads it). */
export const operationsLink = (projectId: string) =>
  `/?project=${encodeURIComponent(projectId)}&panel=operations`;

// Queues: decisions an app asks for, such as duplicates to merge or reject. The
// app lists what's open and what may be done; the workbench never interprets it.
export const queuesIntervalMs = 15 * 60_000;
/** The most items of one queue the workbench keeps; the rest are counted. */
export const queueItemsKept = 500;
export interface QueueSummary {
  id: string;
  title: string;
  /** Open items, as the app counts them. */
  open: number;
  /** How many of them were collected. */
  collected: number;
}
export interface QueueCollection {
  okAt?: string;
  failedAt?: string;
  error?: string;
  list?: QueueSummary[];
}
export interface QueueField {
  label: string;
  value: string;
  kind?: "text" | "url" | "time";
}
export interface QueueSection {
  title: string;
  fields: QueueField[];
}
export interface QueueAction {
  id: string;
  label: string;
  /** Only the app can say whether it can be undone; unknown counts as no. */
  reversible: boolean;
}
/** One open item, as collected: named fields only, each clipped. */
export interface QueueItem {
  connectionId: string;
  queue: string;
  id: string;
  title: string;
  summary?: string;
  updatedAt?: string;
  fields: QueueField[];
  sections: QueueSection[];
  actions: QueueAction[];
  /** When the workbench first and last saw it open. */
  firstSeenAt: string;
  lastSeenAt: string;
}
export interface QueueSource {
  connectionId: string;
  name: string;
  state: "live" | "waiting" | "unavailable" | "stale" | "blocked" | "paused";
  okAt?: string;
  since?: string;
  message?: string;
  queues: QueueSummary[];
}

// Batches: decisions on a queue's items that run only once the owner applies
// them with a passkey. The runner checks the signature over exactly what it
// sends, so nothing else can approve a write.
export type BatchItemStatus =
  | "pending"
  | "left"
  | "done"
  | "already_done"
  | "conflict"
  | "refused"
  | "unknown"
  | "failed";
/** Why an app refused an input, field by field. */
export interface FieldError {
  field?: string;
  message: string;
}
export interface OpsBatchItem {
  itemId: string;
  /** As the item was titled when proposed: untrusted text from the app. */
  title: string;
  /** One of the item's actions, or "leave" to keep it queued. */
  action: string;
  actionLabel?: string;
  reversible?: boolean;
  /** Why, in the proposer's words. */
  reason?: string;
  status: BatchItemStatus;
  message?: string;
  at?: string;
  // Operations only: what runs, with what, and what came back.
  operation?: string;
  /** The input without secrets, as proposed. */
  input?: Record<string, unknown>;
  /** Fields the owner fills in when applying, which nobody else sees. */
  secretFields?: string[];
  /** Those of `secretFields` the schema doesn't require: left empty, they aren't sent. */
  optionalSecretFields?: string[];
  destructive?: boolean;
  /** Output properties that come back sealed to the approving device. */
  secretOutputs?: string[];
  errors?: FieldError[];
  /** What the app answered, without secrets, clipped to what's kept. */
  output?: Record<string, unknown>;
  outputClipped?: boolean;
  /** Secret outputs waiting for the approving device to show them. */
  sealedOutputs?: string[];
}
export type BatchStatus =
  | "proposed"
  | "approved"
  | "running"
  | "done"
  | "partial"
  | "failed"
  | "discarded"
  | "expired";
export interface PasskeyAssertion {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}
export interface OpsBatch extends Entity {
  ownerId: string;
  projectId: string;
  connectionId: string;
  connectionName: string;
  /** Queue actions, or operations; older batches are queue actions. */
  kind?: "queue" | "operations";
  /** For operations, empty, and the title is "Operations". */
  queue: string;
  queueTitle: string;
  /** Where its actions go. A batch signed for one address never runs at another. */
  baseUrl: string;
  items: OpsBatchItem[];
  status: BatchStatus;
  proposedBy:
    | { kind: "owner" }
    | { kind: "workspace"; sessionId: string; executionId: string };
  /** The owner's passkey signature over the batch, and when it expires. */
  approval?: PasskeyAssertion & { expiresAt: string; approvedAt: string };
  error?: string;
  finishedAt?: string;
  /** Unapplied proposals expire, so an old one can't be applied by mistake. */
  expiresAt: string;
  reportedAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
export type OpsBatchView = Omit<
  OpsBatch,
  "leaseToken" | "leaseExpiresAt" | "approval"
> & {
  approvedAt?: string;
};
export const batchTerminal = new Set<BatchStatus>([
  "done",
  "partial",
  "failed",
  "discarded",
  "expired",
]);
/** How long an unapplied proposal stays open. */
export const batchProposalMs = 7 * 24 * 3600_000;
/** How long a passkey signature may wait before the runner starts on it. */
export const approvalLifetimeMs = 10 * 60_000;
export const batchItemsMax = 100;
/** Operations carry bodies of up to 256 KB, so a batch of them is smaller. */
export const operationBatchMax = 20;
export const operationBodiesBytes = 1024 * 1024;
/** What of an output is kept and shown to agents: the owner sees it all. */
export const outputKeptBytes = 64 * 1024;
/** How long sealed outputs wait for the approving device, and reads are kept. */
export const sealedOutputMs = 7 * 24 * 3600_000;
export const readKeptMs = 24 * 3600_000;
/** Reads an agent or the owner may run on one connection each minute. */
export const readsPerMinute = 60;
export const idempotencyKey = (batchId: string, index: number) =>
  `${batchId}:${index}`;

// Operations: what an app's admins can do. The runner reads the catalogue and
// keeps only operations normalised to fields a form can draw.
export const catalogueIntervalMs = 15 * 60_000;
export interface CatalogueCollection {
  okAt?: string;
  failedAt?: string;
  error?: string;
  count?: number;
  sealKid?: string;
}
export interface SealKey {
  kty: "OKP";
  crv: "X25519";
  kid: string;
  x: string;
}
export interface Catalogue {
  connectionId: string;
  sealKey?: SealKey;
  operations: OperationSpec[];
  at: string;
}
export interface CatalogueSource {
  connectionId: string;
  name: string;
  state: QueueSource["state"];
  okAt?: string;
  since?: string;
  message?: string;
  count: number;
}
/** One read, run on the app for the owner or an agent. Its output is kept briefly. */
export interface OpsRead extends Entity {
  ownerId: string;
  projectId: string;
  connectionId: string;
  connectionName: string;
  operation: string;
  title: string;
  input: Record<string, unknown>;
  requestedBy:
    | { kind: "owner" }
    | { kind: "workspace"; sessionId: string; executionId: string };
  status: "queued" | "running" | "done" | "failed";
  error?: string;
  errors?: FieldError[];
  finishedAt?: string;
  outputBytes?: number;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
export type OpsReadView = Omit<OpsRead, "leaseToken" | "leaseExpiresAt"> & {
  output?: Record<string, unknown>;
  /** For agents, an output longer than they get: its JSON, cut. */
  outputText?: string;
  outputClipped?: boolean;
};
/** The exact bodies a batch sends, as the owner's browser built and signed them. */
export interface OpsBatchBodies extends Entity {
  ownerId: string;
  batchId: string;
  /** One per item, "" for an item left queued. */
  bodies: string[];
  /** The thumbprint of the app's sealing key the secrets were sealed to. */
  sealKey?: string;
}
/** Secret outputs, sealed to the approving device, until it shows them. */
export interface OpsSealed extends Entity {
  ownerId: string;
  projectId: string;
  batchId: string;
  index: number;
  values: Record<string, string>;
  expiresAt: string;
}
/** The path below the base URL that a batch item is sent to. */
export const queueActionPath = (queue: string, item: string, action: string) =>
  `/queues/${encodeURIComponent(queue)}/items/${encodeURIComponent(item)}/actions/${encodeURIComponent(action)}`;
export const operationPath = (id: string) => `/operations/${id}`;
export const itemPath = (
  b: Pick<OpsBatch, "kind" | "queue">,
  item: Pick<OpsBatchItem, "itemId" | "action" | "operation">,
) =>
  b.kind === "operations"
    ? operationPath(item.operation ?? item.itemId)
    : queueActionPath(b.queue, item.itemId, item.action);
/** A queue action's exact body: the browser builds it, the runner sends it. */
export const queueActionBody = (reason?: string) =>
  JSON.stringify(reason ? { reason } : {});
/** What an X25519 key's RFC 7638 thumbprint hashes. */
export const thumbprintInput = (jwk: { crv: string; kty: string; x: string }) =>
  JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });

export interface OpsActivity extends Entity {
  ownerId: string;
  projectId: string;
  at: string;
  kind:
    | "check.down"
    | "check.recovered"
    | "connection.blocked"
    | "batch.proposed"
    | "batch.applied"
    | "batch.partial"
    | "batch.failed"
    | "connection.discovered"
    | "deployment.failed"
    | "deployment.recovered"
    | "domain.problem"
    | "domain.recovered"
    | "operation.read";
  title: string;
  refs: {
    connectionId?: string;
    checkId?: string;
    batchId?: string;
    sessionId?: string;
    readId?: string;
  };
}

/**
 * What the owner's passkey signs to apply a batch: every request it will send,
 * by its path and the hash of its exact body, where, and until when. The
 * browser hashes this into the challenge, and the runner rebuilds it from the
 * bodies it's about to send, so any change fails. Items left queued send
 * nothing and aren't listed. `sealKey` names the key secrets were sealed to.
 */
export function applyStatement(b: {
  batchId: string;
  baseUrl: string;
  items: { index: number; path: string; bdh: string }[];
  sealKey?: string;
  expiresAt: string;
}) {
  return JSON.stringify({
    format: "workbench-apply/2",
    batch: b.batchId,
    url: b.baseUrl,
    items: b.items.map((item) => [item.index, "POST", item.path, item.bdh]),
    ...(b.sealKey && { sealKey: b.sealKey }),
    expires: b.expiresAt,
  });
}
export type PasskeyPurpose = "register" | "try" | "enroll" | "remove";
/** What a passkey signs for managing passkeys, built the same way. */
export function passkeyStatement(p: {
  purpose: PasskeyPurpose;
  requestId: string;
  expiresAt: string;
  credentialId?: string;
  publicKey?: string;
}) {
  return JSON.stringify({
    format: "workbench-passkey/1",
    purpose: p.purpose,
    request: p.requestId,
    credential: p.credentialId ?? null,
    key: p.publicKey ?? null,
    expires: p.expiresAt,
  });
}
/** How a browser can reach a passkey, as WebAuthn names it ("internal", "hybrid", ...). */
export type PasskeyTransport = string;
export interface PasskeyView {
  credentialId: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
  /**
   * How the browser can reach it, as it said when the passkey was made, so
   * another device's browser offers the right way in. Older passkeys have none.
   */
  transports?: PasskeyTransport[];
}
export interface PasskeyRegistration {
  credentialId: string;
  /** SubjectPublicKeyInfo, base64url, as the browser's getPublicKey() gives it. */
  publicKey: string;
  algorithm: number;
  clientDataJSON: string;
  authenticatorData: string;
  transports?: PasskeyTransport[];
}
export interface PasskeyRequest extends Entity {
  ownerId: string;
  action: "register" | "try" | "remove";
  /**
   * `awaiting`: a new passkey waits for one already enrolled to vouch for it,
   * which can happen on any of the owner's devices; only then is it queued for
   * the runner.
   */
  status: "awaiting" | "queued" | "verified" | "refused";
  expiresAt: string;
  name?: string;
  /** A new passkey: its public key and the browser's registration. */
  registration?: PasskeyRegistration;
  /** The passkey being removed. */
  credentialId?: string;
  /** A signature from a passkey already enrolled, where one is needed. */
  assertion?: PasskeyAssertion;
  error?: string;
  verifiedAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}

type QueueFields = Pick<
  Connection,
  "id" | "name" | "status" | "queues" | "queueErrors" | "lastError"
> & { capabilities?: Connection["capabilities"] };
/** Whether a connection's queues can be trusted to be current, if it has any. */
export function queueSource(
  c: QueueFields,
  at = Date.now(),
): QueueSource | undefined {
  if (!c.capabilities?.includes("queues")) return undefined;
  const state: QueueSource["state"] =
    c.status === "paused"
      ? "paused"
      : c.status === "needs_sign_in" || c.status === "clock_skew"
        ? "blocked"
        : c.status !== "connected" && c.status !== "failing"
          ? "waiting"
          : (c.queueErrors ?? 0) >= logFailuresShown
            ? "unavailable"
            : !c.queues?.okAt
              ? "waiting"
              : at - Date.parse(c.queues.okAt) >
                  queuesIntervalMs * staleIntervals + 5_000
                ? "stale"
                : "live";
  return {
    connectionId: c.id,
    name: c.name,
    state,
    okAt: c.queues?.okAt,
    queues: c.queues?.list ?? [],
    ...(state === "unavailable" && {
      since: c.queues?.failedAt,
      message: c.queues?.error,
    }),
    ...(state === "blocked" && { message: c.lastError }),
  };
}
/** Whether a connection's catalogue can be trusted to be current, if it has one. */
export function catalogueSource(
  c: Pick<
    Connection,
    "id" | "name" | "status" | "operations" | "operationErrors" | "lastError"
  > & { capabilities?: Connection["capabilities"] },
  at = Date.now(),
): CatalogueSource | undefined {
  if (!c.capabilities?.includes("operations")) return undefined;
  const state: CatalogueSource["state"] =
    c.status === "paused"
      ? "paused"
      : c.status === "needs_sign_in" || c.status === "clock_skew"
        ? "blocked"
        : c.status !== "connected" && c.status !== "failing"
          ? "waiting"
          : (c.operationErrors ?? 0) >= logFailuresShown
            ? "unavailable"
            : !c.operations?.okAt
              ? "waiting"
              : at - Date.parse(c.operations.okAt) >
                  catalogueIntervalMs * staleIntervals + 5_000
                ? "stale"
                : "live";
  return {
    connectionId: c.id,
    name: c.name,
    state,
    okAt: c.operations?.okAt,
    count: c.operations?.count ?? 0,
    ...(state === "unavailable" && {
      since: c.operations?.failedAt,
      message: c.operations?.error,
    }),
    ...(state === "blocked" && { message: c.lastError }),
  };
}
/** A batch as owners and agents see it: never its lease or signature. */
export function batchView({
  leaseToken: _l,
  leaseExpiresAt: _e,
  approval,
  ...b
}: OpsBatch): OpsBatchView {
  return {
    ...b,
    // Expired the moment it is, whether or not anything has recorded it yet.
    ...(b.status === "proposed" &&
      Date.parse(b.expiresAt) <= Date.now() && { status: "expired" }),
    ...(approval && { approvedAt: approval.approvedAt }),
  };
}
