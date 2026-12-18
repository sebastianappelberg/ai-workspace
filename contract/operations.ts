// Project operations: what the application, the runner and the UI share about
// the resources projects link to: checks, logs, queues and operations.
import type { Entity, HostOrigin } from "./records.ts";
import type { AccessPrincipal } from "./access.ts";
import type {
  PlatformArea,
  PlatformDomain,
  PlatformDetails,
  ProductionSummary,
} from "./platforms.ts";
import type { CheckState, SignalState } from "./signals.ts";
import type { SealKey } from "./seal.ts";
export type { CheckState, SignalState, SealKey };
export { thumbprintInput } from "./seal.ts";
import type {
  ApprovalKind,
  PasskeyAssertion,
  PasskeyRegistration,
} from "./approvals.ts";
import type {
  OperationFieldSpec,
  OperationSpec,
} from "../docs/operations/check.mjs";
export type { OperationFieldSpec, OperationSpec };

/** Found by matching, linked by the owner, or added by an agent. */
export type LinkOrigin = "discovered" | "owner" | "agent";
export type ResourceStatus =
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
/**
 * Something on a connection that projects watch and act on: a site, an app, or
 * a platform's Pages project or Worker. What's collected about it lives here,
 * once, whichever projects link to it (contract/connections.ts).
 */
export interface Resource extends Entity {
  ownerId: string;
  connectionId: string;
  /** Its connection's adapter, so work can be chosen without reading it. */
  /** Its integration's id. */
  adapter: string;
  /** One of the resource types its integration describes. */
  type: string;
  name: string;
  /** The only origin its requests may reach. */
  baseUrl?: string;
  capabilities: ("health" | "logs" | "queues" | "operations" | "deployments")[];
  status: ResourceStatus;
  /** What a paused resource returns to. */
  resumeStatus?: ResourceStatus;
  /** Sites: the text a healthy response must contain, if any. */
  expectText?: string;
  contract?: ContractState;
  checks: Record<string, OperationsCheck>;
  /** The session implementing the contract, and the request that starts it. */
  sessionId?: string;
  pendingSession?: {
    requestId: string;
    sourceId?: string;
    model?: unknown;
    origin?: HostOrigin;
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
/** A platform resource: what the platform lists, and what was last collected. */
export interface PlatformState {
  externalAccountId: string;
  externalAccountName?: string;
  /** A Worker's tag, which its builds are addressed by. */
  tag?: string;
  /** Where production builds come from, if known. */
  productionBranch?: string;
  /** The GitHub repository it builds from, as `owner/name`, lowercased. */
  repository?: string;
  domains: PlatformDomain[];
  details: PlatformDetails;
  /** When the connection's listing last included it. */
  seenAt: string;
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
/** A resource as owners and agents see it in a project: never its lease or schedule. */
export type ResourceView = Omit<
  Resource,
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
> & {
  testing: boolean;
  /** How it came to this project. */
  origin: LinkOrigin;
};
export interface OperationsSignal {
  resourceId: string;
  resourceName: string;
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
  resources: ResourceView[];
  signals: OperationsSignal[];
  /** Where this project's logs come from; empty until an app offers them. */
  logs: LogSource[];
  /** The queues each app offers; empty until one does. */
  queues: QueueSource[];
  /** The operations each app offers, as last read; empty until one does. */
  catalogues: CatalogueSource[];
  /** Batches waiting for Apply or still running, then the latest finished. */
  batches: ConnectionApprovalView[];
  /** What happened lately, newest first. */
  activity: OpsActivity[];
  /** Domains, hosting and what's live, once anything serves the project. */
  production?: ProductionSummary;
}
/** One stored log line. A gap marks lines the app no longer had. */
export interface LogLine {
  id: number;
  resourceId: string;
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
  resourceId: string;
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
/** The checks of a resource in these states wait on its credential, not the app. */
const blockedStatus = new Set<ResourceStatus>([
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
  resource: Pick<Resource, "status">,
  check: OperationsCheck,
  at = Date.now(),
): SignalState {
  if (resource.status === "paused") return "unknown";
  if (blockedStatus.has(resource.status)) return "blocked";
  // A failing app is checked less often; its last conclusion still holds.
  if (resource.status === "failing")
    return check.id === "service" ? check.state : "blocked";
  if (!check.observedAt) return "unknown";
  return at - Date.parse(check.observedAt) >
    check.intervalMs * staleIntervals + 5_000
    ? "stale"
    : check.state;
}
type LogFields = Pick<Resource, "status" | "logs" | "logErrors"> & {
  capabilities?: Resource["capabilities"];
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
  c: LogFields & Pick<Resource, "id" | "name" | "lastError">,
  at = Date.now(),
): LogSource | undefined {
  const state = logState(c, at);
  if (!state) return undefined;
  return {
    resourceId: c.id,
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
  resourceId: source.resourceId,
  resourceName: source.name,
  checkId: "logs",
  label: "Logs",
  state: logSignalStates[source.state],
  observedAt: source.okAt,
  sinceAt: source.since,
  output: source.message,
});
const attentionStates = new Set<SignalState>(["down", "degraded", "blocked"]);
const troubled = new Set<ResourceStatus>([
  "needs_sign_in",
  "clock_skew",
  "failing",
]);
/** One state for a project's dot. A project waiting on a deploy needs nothing. */
export function operationsHealth(
  resources: (Pick<Resource, "status" | "checks"> & Partial<LogFields>)[],
  at = Date.now(),
): OperationsHealth | undefined {
  const live = resources.filter(
    (c) =>
      c.status !== "paused" &&
      c.status !== "awaiting_key" &&
      c.status !== "awaiting_deploy",
  );
  if (!live.length) return undefined;
  // A resource in trouble needs a look whatever its last checks said.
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
/** What to tell the owner when a resource changed, or nothing. */
export function operationsNotification(
  before: Resource | undefined,
  after: Resource,
): { key: string; body: string }[] {
  const notices: { key: string; body: string }[] = [];
  if (after.status === "paused") return notices;
  if (
    before?.status !== after.status &&
    (after.status === "needs_sign_in" || after.status === "clock_skew") &&
    // A resource that signs in itself, as an app does; a platform's
    // connection tells the owner once, for all its resources.
    !after.platform
  )
    notices.push({
      key: "sign-in",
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
  c: Resource,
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
export const operationsTag = (resourceId: string, key: string) =>
  `ops:${resourceId}:${key}`;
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
  resourceId: string;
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
  resourceId: string;
  name: string;
  state: "live" | "waiting" | "unavailable" | "stale" | "blocked" | "paused";
  okAt?: string;
  since?: string;
  message?: string;
  queues: QueueSummary[];
}

// Connection approvals: decisions on a queue's items, or writes to an app's
// operations, that run only once the owner approves them with a passkey. The
// runner checks the signature over exactly what it runs, so nothing else can
// approve a write. The owner's UI calls a group of them a batch.
export type ApprovalItemStatus =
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
export interface ConnectionApprovalItem {
  itemId: string;
  /** As the item was titled when proposed: untrusted text from the app. */
  title: string;
  /** One of the item's actions, or "leave" to keep it queued. */
  action: string;
  actionLabel?: string;
  reversible?: boolean;
  /** Why, in the proposer's words. */
  reason?: string;
  status: ApprovalItemStatus;
  message?: string;
  at?: string;
  // Writes only: what runs, with what, and what came back.
  operation?: string;
  /** The input without secrets, as proposed. */
  input?: Record<string, unknown>;
  /** Fields the owner fills in when applying, which nobody else sees. */
  secretFields?: string[];
  /** Those of `secretFields` the schema doesn't require: left empty, they aren't sent. */
  optionalSecretFields?: string[];
  destructive?: boolean;
  /** It acts outside the app, so it always needs the owner's passkey. */
  external?: boolean;
  /** Output properties that come back sealed to the approving device. */
  secretOutputs?: string[];
  errors?: FieldError[];
  /** What the app answered, without secrets, clipped to what's kept. */
  output?: Record<string, unknown>;
  outputClipped?: boolean;
  /** Secret outputs waiting for the approving device to show them. */
  sealedOutputs?: string[];
}
export type ConnectionApprovalStatus =
  | "proposed"
  | "approved"
  | "running"
  | "done"
  | "partial"
  | "failed"
  | "discarded"
  | "expired";
export interface ConnectionApproval extends Entity {
  ownerId: string;
  projectId: string;
  /** The connection the resource is on, which the passkey's statement names. */
  connectionId: string;
  resourceId: string;
  resourceName: string;
  kind: ApprovalKind;
  /** For writes, empty, and the title is "Operations". */
  queue: string;
  queueTitle: string;
  /**
   * Where its items go, for an app. One signed for one address never runs
   * at another. A platform resource has none: its id, which the passkey
   * signs and the runner checks against what it names, is enough.
   */
  baseUrl?: string;
  items: ConnectionApprovalItem[];
  status: ConnectionApprovalStatus;
  /** The work that proposed it, as the host recorded it; absent: the owner. */
  proposedBy?: HostOrigin;
  /** The owner's passkey signature over it, and when that expires. */
  approval?: PasskeyAssertion & { expiresAt: string; approvedAt: string };
  /**
   * Approved with no passkey, by an access grant that lets its writes run
   * on their own for this work. The runner checks the grant instead.
   */
  auto?: {
    accessId: string;
    principal: AccessPrincipal;
    approvedAt: string;
    expiresAt: string;
  };
  error?: string;
  finishedAt?: string;
  /** Unapplied proposals expire, so an old one can't be applied by mistake. */
  expiresAt: string;
  reportedAt?: string;
  /** When a runner took it up again after another stopped mid-way. */
  resumedAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
export type ConnectionApprovalView = Omit<
  ConnectionApproval,
  "leaseToken" | "leaseExpiresAt" | "approval"
> & {
  approvedAt?: string;
};
export const approvalTerminal = new Set<ConnectionApprovalStatus>([
  "done",
  "partial",
  "failed",
  "discarded",
  "expired",
]);
export const approvalItemsMax = 100;
/** Writes carry inputs of up to 256 KB, so an approval of them holds fewer. */
export const writeItemsMax = 20;
export const writeInputsBytes = 1024 * 1024;
/** How long sealed outputs wait for the approving device, and reads are kept. */
export const sealedOutputMs = 7 * 24 * 3600_000;
export const readKeptMs = 24 * 3600_000;
/** Reads an agent or the owner may run on one resource each minute. */
export const readsPerMinute = 60;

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
export interface Catalogue {
  resourceId: string;
  sealKey?: SealKey;
  operations: OperationSpec[];
  at: string;
}
export interface CatalogueSource {
  resourceId: string;
  name: string;
  state: QueueSource["state"];
  okAt?: string;
  since?: string;
  message?: string;
  count: number;
  /** Listed by its integration's description: never read, so never stale. */
  described?: true;
}
/** One read, run on the app for the owner or an agent. Its output is kept briefly. */
export interface OpsRead extends Entity {
  ownerId: string;
  projectId: string;
  resourceId: string;
  resourceName: string;
  operation: string;
  title: string;
  input: Record<string, unknown>;
  requestedBy:
    | { kind: "owner" }
    | { kind: "workspace" | "session"; sessionId: string; executionId: string };
  /**
   * The access grant it runs under, when the read isn't built in, and whose
   * work it is: checked again when the runner takes it.
   */
  access?: { accessId: string; principal: AccessPrincipal };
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
/**
 * Each item's input exactly as the owner's browser built and signed it, kept
 * apart from every view until the approval finishes.
 */
export interface ApprovalInputs extends Entity {
  ownerId: string;
  approvalId: string;
  /** One per item, null for an item left queued. */
  inputs: (Record<string, unknown> | null)[];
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
/** Where an app takes a queue decision and a write, below its base URL. */
export const queueActionPath = (queue: string, item: string, action: string) =>
  `/queues/${encodeURIComponent(queue)}/items/${encodeURIComponent(item)}/actions/${encodeURIComponent(action)}`;
export const operationPath = (id: string) => `/operations/${id}`;
/** The operation a queue decision runs: the queues profile's `decide`. */
export const decideOperation = "decide";
/** What a queue decision's input is: the browser signs it, the runner sends it. */
export const decisionInput = (
  a: Pick<ConnectionApproval, "queue">,
  item: Pick<ConnectionApprovalItem, "itemId" | "action" | "reason">,
) => ({
  queue: a.queue,
  item: item.itemId,
  action: item.action,
  ...(item.reason && { reason: item.reason }),
});
/** The operation an item runs. */
export const itemOperation = (
  a: Pick<ConnectionApproval, "kind">,
  item: Pick<ConnectionApprovalItem, "itemId" | "operation">,
) => (a.kind === "write" ? (item.operation ?? item.itemId) : decideOperation);
export interface OpsActivity extends Entity {
  ownerId: string;
  projectId: string;
  at: string;
  kind:
    | "check.down"
    | "check.recovered"
    | "resource.blocked"
    | "batch.proposed"
    | "batch.applied"
    | "batch.partial"
    | "batch.failed"
    | "resource.linked"
    | "deployment.failed"
    | "deployment.recovered"
    | "domain.problem"
    | "domain.recovered"
    | "operation.read";
  title: string;
  refs: {
    resourceId?: string;
    checkId?: string;
    batchId?: string;
    sessionId?: string;
    readId?: string;
  };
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
  Resource,
  "id" | "name" | "status" | "queues" | "queueErrors" | "lastError"
> & { capabilities?: Resource["capabilities"] };
/** Whether a resource's queues can be trusted to be current, if it has any. */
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
    resourceId: c.id,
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
/** Whether a resource can be acted on now, from its status alone. */
const reachable = (status: Resource["status"]) =>
  status === "paused"
    ? "paused"
    : status === "needs_sign_in" || status === "clock_skew"
      ? "blocked"
      : status !== "connected" && status !== "failing"
        ? "waiting"
        : undefined;
/**
 * A resource as the owner sees it wherever they choose or confirm one: a
 * platform resource with its type's name when its integration's description
 * lists more than one type, and its account's stable id, with the display
 * name beside it when there is one. A resource is one name of one type in
 * one account, so no two share a label; a display name never tells two
 * apart alone. `types` is the description's resource types, which every
 * caller passes, so none can leave the type out.
 */
export function destinationOf(
  c: Pick<Resource, "name" | "type" | "platform">,
  types: readonly { type: string; name: string }[] | undefined,
) {
  const p = c.platform;
  if (!p) return c.name;
  const shown = p.externalAccountName?.trim();
  const account =
    shown && shown !== p.externalAccountId
      ? `${shown} (${p.externalAccountId})`
      : p.externalAccountId;
  const type =
    types && types.length > 1
      ? (types.find((t) => t.type === c.type)?.name ?? c.type)
      : undefined;
  return `${c.name}${type ? ` (${type})` : ""} · ${account}`;
}
/**
 * A resource whose integration's description lists its operations: they're
 * there whenever the resource can be reached.
 */
export function describedSource(
  c: Pick<
    Resource,
    "id" | "name" | "type" | "status" | "lastError" | "platform"
  >,
  count: number,
  types: Parameters<typeof destinationOf>[1],
): CatalogueSource {
  const state = reachable(c.status) ?? "live";
  return {
    resourceId: c.id,
    name: destinationOf(c, types),
    state,
    count,
    described: true,
    ...(state === "blocked" && { message: c.lastError }),
  };
}
/**
 * What changes when a project's catalogues need reading again: one read
 * since, or a resource in or out. A described one is never read, so its
 * resource being swapped for another is the only change it makes.
 */
export const catalogueStamp = (
  sources: Pick<CatalogueSource, "resourceId" | "okAt">[],
) => sources.map((s) => `${s.resourceId}@${s.okAt ?? ""}`).join();
/** Whether a resource's catalogue can be trusted to be current, if it has one. */
export function catalogueSource(
  c: Pick<
    Resource,
    "id" | "name" | "status" | "operations" | "operationErrors" | "lastError"
  > & { capabilities?: Resource["capabilities"] },
  at = Date.now(),
): CatalogueSource | undefined {
  if (!c.capabilities?.includes("operations")) return undefined;
  const state: CatalogueSource["state"] =
    reachable(c.status) ??
    ((c.operationErrors ?? 0) >= logFailuresShown
      ? "unavailable"
      : !c.operations?.okAt
        ? "waiting"
        : at - Date.parse(c.operations.okAt) >
            catalogueIntervalMs * staleIntervals + 5_000
          ? "stale"
          : "live");
  return {
    resourceId: c.id,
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
/** An approval as owners and agents see it: never its lease or signature. */
export function connectionApprovalView({
  leaseToken: _l,
  leaseExpiresAt: _e,
  approval,
  ...b
}: ConnectionApproval): ConnectionApprovalView {
  return {
    ...b,
    // Expired the moment it is, whether or not anything has recorded it yet.
    ...(b.status === "proposed" &&
      Date.parse(b.expiresAt) <= Date.now() && { status: "expired" }),
    ...((approval ?? b.auto) && {
      approvedAt: (approval ?? b.auto)!.approvedAt,
    }),
  };
}
/**
 * Whether a write could ever run without asking: one its catalogue says
 * isn't destructive or external, and that takes and gives no secrets. The
 * application holds a grant and a proposal to it, and the runner holds a
 * write the adapter can't vet itself to it, from the description it runs.
 */
export function automaticProblem(spec: OperationSpec | undefined) {
  if (!spec) return "Not offered now";
  if (spec.kind !== "write") return "Not a write";
  if (spec.destructive !== false) return "Destructive: always asks you";
  if (
    spec.fields.some((f) => "secret" in f && f.secret) ||
    spec.secretOutputs?.length
  )
    return "Takes or gives secrets: always asks you";
  if (spec.external !== false && spec.external !== undefined)
    return "Acts outside the app: always asks you";
  return undefined;
}
