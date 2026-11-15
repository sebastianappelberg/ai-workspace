// Project operations in the application: connections, what the runner should
// check next, and what its reports mean. The application decides; the runner
// holds the credentials and makes the calls.
import { signals } from "./signals.ts";
import { z } from "zod";
import { Store, entity, now } from "./store.ts";
import { Domain, DomainError, ensure, redact } from "./domain.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "./leases.ts";
import { OperationsData, type OperationsSample } from "./operations-data.ts";
import {
  addLogsPrompt,
  addOperationsPrompt,
  addQueuesPrompt,
  makeOperablePrompt,
  operationsKit,
} from "./operations-kit.ts";
import {
  runnerProtocol,
  type ConnectionWork,
  type RunnerClaim,
  type RunnerReport,
} from "./runner-protocol.ts";
import {
  batchTerminal,
  batchView,
  catalogueIntervalMs,
  catalogueSource,
  queueSource,
  queuesIntervalMs,
  type OpsActivity,
  type QueueItem,
  logSeverities,
  logSignal,
  logSource,
  logsIntervalMs,
  observeCheck,
  operationsHealth,
  runnerOfflineMs,
  signalState,
  type Catalogue,
  type CheckState,
  type Connection,
  type ConnectionStatus,
  type ConnectionView,
  type OperationsCheck,
  type OperationsHealth,
  type OperationsOverview,
  type RunnerState,
} from "../shared/operations.ts";
import type { Model, Origin } from "../shared/types.ts";

const probeInterval = 60_000,
  healthInterval = 60_000,
  // How often an app not yet live is checked.
  deployInterval = 3 * 60_000,
  conformanceInterval = 60 * 60_000,
  maxBackoff = 15 * 60_000,
  tlsWarningDays = 14,
  // Saved at most this often, so a claim every few seconds doesn't churn.
  runnerSeenEvery = 15_000;

/** An HTTP(S) URL with no credentials or fragment: what connections may name. */
export const connectionUrl = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.hash
      );
    } catch {
      return false;
    }
  }, "Enter a full address, such as https://example.com/healthz");
/** A contract's base URL, which tokens name exactly, without a trailing slash. */
const contractUrl = connectionUrl.transform((value) =>
  value.replace(/\/+$/, ""),
);
export const probeSchema = z.object({
  name: z.string().trim().max(100).optional(),
  url: connectionUrl,
  expectText: z.string().trim().max(200).optional(),
});
export const makeOperableSchema = z.object({
  baseUrl: contractUrl.optional(),
  repositoryId: z.string().optional(),
  requestId: z.string().min(1).max(100),
  /** For an app already connected: what to add. Without it, the first missing. */
  adding: z.enum(["logs", "queues", "operations"]).optional(),
});
/** What can be asked of a project's queues, by the owner's page and by agents. */
export const queueQuerySchema = z.object({
  connectionId: z.string().max(100).optional(),
  queue: z.string().max(64).optional(),
  itemIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});
const logTime = z
  .string()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Enter a date and time")
  .transform((value) => new Date(value).toISOString());
/** What can be asked of a project's logs, by the owner's page and by agents. */
export const logsQuerySchema = z.object({
  from: logTime.optional(),
  to: logTime.optional(),
  severity: z.enum(logSeverities).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  before: z.coerce.number().int().positive().optional(),
  after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const healthFailure: Record<string, string> = {
  invalid: "The app's health response doesn't follow the contract.",
  unreachable: "The app could not be reached.",
  credential_missing:
    "The runner no longer has this project's key. Make the project operable again to issue a new one.",
};
const refusedSignature = "The app refused the workbench's signature.";
const clip = (value: string | undefined, max = 500) =>
  value === undefined ? undefined : redact(value).slice(0, max);
const check = (
  id: string,
  label: string,
  intervalMs: number,
): OperationsCheck => ({ id, label, intervalMs, state: "unknown" });
const stateOf: Record<
  "pass" | "warn" | "fail",
  Exclude<CheckState, "unknown">
> = { pass: "ok", warn: "degraded", fail: "down" };
const after = (ms: number) => new Date(Date.now() + ms).toISOString();
const freshLogs = {
  logs: undefined,
  logErrors: undefined,
  nextLogsAt: undefined,
};
/** What a contract's discovery offers that the workbench can use. */
const offered = (capabilities: string[]): Connection["capabilities"] => [
  "health",
  ...(capabilities.includes("logs") ? (["logs"] as const) : []),
  ...(capabilities.includes("queues") ? (["queues"] as const) : []),
  ...(capabilities.includes("operations") ? (["operations"] as const) : []),
];
const freshQueues = {
  queues: undefined,
  queueErrors: 0,
  nextQueuesAt: undefined,
  queuesRequestedAt: undefined,
  operations: undefined,
  operationErrors: 0,
  nextOperationsAt: undefined,
  operationsRequestedAt: undefined,
};
/** Activity kept per project; older entries go as new ones arrive. */
const activityKept = 500;

export type ProjectOperations = ReturnType<typeof createProjectOperations>;
export function createProjectOperations(
  store: Store,
  domain: Domain,
  data: OperationsData,
) {
  const changed = (c: Connection) =>
    store.event(
      "operations.updated",
      { id: c.id, status: c.status },
      c.projectId,
    );
  const view = ({
    leaseToken: _l,
    leaseExpiresAt: _e,
    pendingSession: _p,
    nextDueAt: _n,
    nextConformanceAt: _c,
    errors: _r,
    logErrors: _f,
    nextLogsAt: _g,
    queueErrors: _q,
    nextQueuesAt: _a,
    queuesRequestedAt: _u,
    operationErrors: _oe,
    nextOperationsAt: _on,
    operationsRequestedAt: _or,
    testRequestedAt,
    ...c
  }: Connection): ConnectionView => ({ ...c, testing: !!testRequestedAt });
  const owned = (id: string, owner: string) => {
    const c = store.get("connections", id);
    ensure(c && c.ownerId === owner, "Connection not found", 404);
    return c;
  };
  const operable = (owner: string, projectId: string) => {
    const p = domain.project(projectId, owner);
    ensure(!p.scope, "The Workspace has no production to operate", 409);
    ensure(!p.archivedAt, "Restore this project first", 409);
    return p;
  };
  function runnerState(at = Date.now()): RunnerState {
    const value = store.get("meta", "runner:status")?.value;
    if (!value) return { status: "never" };
    const r = JSON.parse(value) as {
      seenAt: string;
      version?: string;
      protocol?: number;
    };
    if (r.protocol !== runnerProtocol)
      return {
        status: "outdated",
        seenAt: r.seenAt,
        version: r.version,
        message:
          "The operations runner and the workbench need the same version.",
      };
    return {
      status:
        at - Date.parse(r.seenAt) > runnerOfflineMs ? "offline" : "online",
      seenAt: r.seenAt,
      version: r.version,
    };
  }
  function overview(owner: string, projectId: string): OperationsOverview {
    domain.project(projectId, owner);
    const at = Date.now();
    const connections = store.list("connections", { projectId, limit: 200 });
    const batches = store.list("opsBatches", {
      projectId,
      newest: true,
      limit: 200,
    });
    return {
      runner: runnerState(at),
      connections: connections.map(view),
      logs: connections.flatMap((c) => logSource(c, at) ?? []),
      queues: connections.flatMap((c) => queueSource(c, at) ?? []),
      catalogues: connections.flatMap((c) => catalogueSource(c, at) ?? []),
      // Everything still open, then the latest of what's finished.
      batches: [
        ...batches.filter((b) => !batchTerminal.has(b.status)),
        ...batches.filter((b) => batchTerminal.has(b.status)).slice(0, 20),
      ].map(batchView),
      activity: store.list("opsActivity", {
        projectId,
        newest: true,
        limit: 30,
      }),
      signals: connections.flatMap((c) => {
        const uptime = data.uptime(c.id, at);
        const logs = logSource(c, at);
        return [
          ...Object.values(c.checks).map((k) => ({
            connectionId: c.id,
            connectionName: c.name,
            checkId: k.id,
            label: k.label,
            state: signalState(c, k, at),
            observedAt: k.observedAt,
            sinceAt: k.sinceAt,
            output: k.output,
            value: k.value,
            unit: k.unit,
            ...(uptime[k.id] !== undefined && { uptime24h: uptime[k.id] }),
          })),
          ...(logs ? [logSignal(logs)] : []),
        ];
      }),
    };
  }
  /** A project's production lines. Only its own connections are ever asked for. */
  function logs(
    owner: string,
    projectId: string,
    input: z.input<typeof logsQuerySchema>,
  ) {
    domain.project(projectId, owner);
    const connections = store.list("connections", { projectId, limit: 200 });
    return data.logs.query(
      connections.map((c) => c.id),
      logsQuerySchema.parse(input),
    );
  }
  /** A project's open queue items, from its own connections only. */
  function queueItems(
    owner: string,
    projectId: string,
    input: z.input<typeof queueQuerySchema>,
  ) {
    domain.project(projectId, owner);
    const q = queueQuerySchema.parse(input);
    const connections = store
      .list("connections", { projectId, limit: 200 })
      .filter((c) => c.capabilities.includes("queues"))
      .filter((c) => !q.connectionId || c.id === q.connectionId);
    const items: QueueItem[] = [];
    let more = false;
    for (const c of connections)
      for (const summary of c.queues?.list ?? []) {
        if (q.queue && summary.id !== q.queue) continue;
        const page = data.queues.open(c.id, summary.id, {
          itemIds: q.itemIds,
          limit: (q.limit ?? 100) + 1,
          offset: q.offset,
        });
        if (page.length > (q.limit ?? 100)) more = true;
        items.push(
          ...page
            .slice(0, q.limit ?? 100)
            .map(({ open: _o, closedAt: _c, ...item }) => item),
        );
      }
    return { items, more };
  }
  /** The owner asks for a fresh look at a connection's queues and operations. */
  const refreshQueues = (owner: string, id: string) => {
    const c = owned(id, owner);
    return update(owner, id, {
      ...(c.capabilities.includes("queues") && { queuesRequestedAt: now() }),
      ...(c.capabilities.includes("operations") && {
        operationsRequestedAt: now(),
      }),
    });
  };
  /** What a project's apps offer to be done, as last read, by connection. */
  function catalogues(owner: string, projectId: string) {
    domain.project(projectId, owner);
    const at = Date.now();
    return store
      .list("connections", { projectId, limit: 200 })
      .filter((c) => c.capabilities.includes("operations"))
      .map((c) => {
        const catalogue = data.catalogues.get(c.id);
        return {
          ...catalogueSource(c, at)!,
          ...(catalogue?.sealKey && { sealKey: catalogue.sealKey }),
          operations: catalogue?.operations ?? [],
        };
      });
  }
  /** Records what happened, keeping each project's newest entries. */
  function activity(
    entry: Omit<OpsActivity, keyof import("../shared/types.ts").Entity | "at">,
  ) {
    const at = now();
    store.put("opsActivity", { ...entity(), at, ...entry });
    for (const old of store.list("opsActivity", {
      projectId: entry.projectId,
      newest: true,
      offset: activityKept,
      limit: 50,
    }))
      store.remove("opsActivity", old.id);
  }
  // Activity: what alerts about a connection also goes in the feed, worded
  // the same, whichever change raised it.
  signals(store).subscribe("activity", (signal) => {
    if (
      signal.kind !== "ops.check_down" &&
      signal.kind !== "ops.check_recovered" &&
      signal.kind !== "ops.connection_blocked" &&
      signal.kind !== "ops.production_failed"
    )
      return;
    const c = store.get("connections", signal.facts.connectionId);
    if (!c || !signal.summary) return;
    const { key, checkId } = signal.facts;
    const ok = signal.kind === "ops.check_recovered";
    activity({
      ownerId: c.ownerId,
      projectId: c.projectId,
      kind:
        key === "connection"
          ? "connection.blocked"
          : key === "production"
            ? ok
              ? "deployment.recovered"
              : "deployment.failed"
            : key.startsWith("domain:")
              ? ok
                ? "domain.recovered"
                : "domain.problem"
              : ok
                ? "check.recovered"
                : "check.down",
      title: signal.summary,
      refs: { connectionId: c.id, ...(checkId && { checkId }) },
    });
  });
  /** Each project's dot, for the project list. */
  function health(owner: string): Record<string, OperationsHealth> {
    const byProject = new Map<string, Connection[]>();
    for (const c of store.all("connections", { ownerId: owner }))
      byProject.set(c.projectId, [...(byProject.get(c.projectId) ?? []), c]);
    return Object.fromEntries(
      [...byProject].flatMap(([id, list]) => {
        const value = operationsHealth(list);
        return value ? [[id, value]] : [];
      }),
    );
  }
  function addProbe(
    owner: string,
    projectId: string,
    input: z.input<typeof probeSchema>,
    origin: Connection["origin"] = "owner",
  ) {
    operable(owner, projectId);
    const b = probeSchema.parse(input);
    return store.transaction(() => {
      const c = store.put("connections", {
        ...entity(),
        ownerId: owner,
        projectId,
        name: b.name || new URL(b.url).host,
        provider: "probe",
        baseUrl: b.url,
        origin,
        capabilities: ["health"],
        status: "connected",
        ...(b.expectText && { expectText: b.expectText }),
        checks: {
          reachable: check("reachable", "Reachable", probeInterval),
          ...(b.url.startsWith("https:") && {
            tls: check("tls", "TLS certificate", probeInterval),
          }),
        },
        nextDueAt: now(),
      });
      changed(c);
      return view(c);
    });
  }
  function startSession(
    c: Connection,
    adding?: "logs" | "queues" | "operations",
  ): Connection {
    const pending = c.pendingSession;
    if (!pending) return c;
    const p = store.require("projects", c.projectId);
    try {
      const s = domain.createSession(c.ownerId, {
        projectId: c.projectId,
        repositoryId: pending.repositoryId,
        prompt:
          adding === "logs"
            ? addLogsPrompt({ projectName: p.name, baseUrl: c.baseUrl })
            : adding === "queues"
              ? addQueuesPrompt({ projectName: p.name, baseUrl: c.baseUrl })
              : adding === "operations"
                ? addOperationsPrompt({
                    projectName: p.name,
                    baseUrl: c.baseUrl,
                  })
                : makeOperablePrompt({
                    projectName: p.name,
                    publicKey: c.publicKey!,
                    keyId: c.keyId!,
                    baseUrl: c.baseUrl,
                  }),
        model: pending.model as Model | undefined,
        mode: "build",
        intent: "edit",
        requestId: pending.requestId,
        attachments: operationsKit(),
        ...(pending.origin && { origin: pending.origin as Origin }),
      });
      return { ...c, sessionId: s.id, pendingSession: undefined };
    } catch (error) {
      // Its project changed since it was asked for: say so rather than retry.
      if (!(error instanceof DomainError)) throw error;
      return {
        ...c,
        pendingSession: undefined,
        lastError: clip(`The session couldn't start: ${error.message}`),
      };
    }
  }
  /**
   * Starts making a project operable. The runner makes the project's key, or
   * returns the one it already has, and the session starts once it reports it,
   * so a runner that's away delays the work rather than losing it.
   */
  function makeOperable(
    owner: string,
    projectId: string,
    input: z.input<typeof makeOperableSchema> & {
      model?: Model;
      origin?: Origin;
    },
  ) {
    const p = operable(owner, projectId);
    const b = makeOperableSchema.parse(input);
    ensure(
      p.repositories.length > 0,
      "Connect a repository first: this adds code to the app",
      409,
    );
    const repositoryId =
      b.repositoryId ??
      (p.repositories.length === 1 ? p.repositories[0].id : undefined);
    ensure(
      repositoryId && p.repositories.some((r) => r.id === repositoryId),
      "Select a repository",
    );
    return store.dedupe(`make-operable:${projectId}`, b.requestId, () => {
      const open = store
        .list("connections", { projectId, limit: 200 })
        .find((c) => c.provider === "ops-contract");
      if (open) {
        // Still being set up: its session is working on the contract already.
        ensure(
          open.publicKey &&
            open.status !== "awaiting_key" &&
            open.status !== "awaiting_deploy",
          `${p.name} already has an app connection`,
          409,
        );
        const adding =
          b.adding ??
          (!open.capabilities.includes("logs")
            ? "logs"
            : !open.capabilities.includes("queues")
              ? "queues"
              : !open.capabilities.includes("operations")
                ? "operations"
                : undefined);
        ensure(
          adding && !open.capabilities.includes(adding),
          adding === "logs"
            ? `${p.name} already provides its logs`
            : adding === "queues"
              ? `${p.name} already offers queues`
              : adding === "operations"
                ? `${p.name} already offers operations`
                : `${p.name} already provides its logs, queues and operations`,
          409,
        );
        const next = store.put(
          "connections",
          startSession(
            {
              ...open,
              pendingSession: {
                requestId: b.requestId,
                repositoryId,
                ...(input.model && { model: input.model }),
                ...(input.origin && { origin: input.origin }),
              },
            },
            adding,
          ),
        );
        changed(next);
        return view(next);
      }
      const created: Connection = {
        ...entity(),
        ownerId: owner,
        projectId,
        name: p.name,
        provider: "ops-contract",
        ...(b.baseUrl && { baseUrl: b.baseUrl }),
        origin: input.origin ? "agent" : "owner",
        capabilities: ["health"],
        status: "awaiting_key",
        checks: {},
        pendingSession: {
          requestId: b.requestId,
          repositoryId,
          ...(input.model && { model: input.model }),
          ...(input.origin && { origin: input.origin }),
        },
      };
      const c = store.put("connections", created);
      changed(c);
      return view(c);
    });
  }
  /** The agent making an app operable records where it serves the contract. */
  function setContractUrl(sessionId: string, projectId: string, url: string) {
    const value = contractUrl.parse(url);
    return store.transaction(() => {
      const c = store
        .list("connections", { projectId, limit: 200 })
        .find((x) => x.provider === "ops-contract");
      ensure(
        c && c.sessionId === sessionId,
        "Only the session making this app operable records its address",
        403,
      );
      ensure(
        c.status === "awaiting_deploy" || c.status === "awaiting_key",
        "This app is already connected; the owner can change its address in Connections",
        409,
      );
      // As when the owner changes it: work already out was for the old address.
      const next = store.put("connections", {
        ...c,
        ...releasedLease,
        ...freshLogs,
        ...freshQueues,
        baseUrl: value,
        contract: undefined,
        lastError: undefined,
        nextDueAt: now(),
      });
      data.logs.resetCursor(c.id);
      data.queues.forget(c.id);
      data.catalogues.forget(c.id);
      changed(next);
      return view(next);
    });
  }
  /** The owner changes where a connection points, and it's checked again. */
  function setUrl(owner: string, id: string, url: string) {
    const c = owned(id, owner);
    const value =
      c.provider === "ops-contract"
        ? contractUrl.parse(url)
        : connectionUrl.parse(url);
    // Work already out was for the old address: its report no longer counts,
    // and a new address earns "connected" by passing the checker itself.
    const unproven: ConnectionStatus = c.publicKey
      ? "awaiting_deploy"
      : "awaiting_key";
    // Another address is another log: its cursors mean nothing here.
    data.logs.resetCursor(id);
    data.queues.forget(id);
    data.catalogues.forget(id);
    return update(owner, id, {
      ...releasedLease,
      ...freshLogs,
      ...freshQueues,
      baseUrl: value,
      testRequestedAt: now(),
      nextDueAt: now(),
      errors: 0,
      ...(c.provider === "ops-contract" && {
        contract: undefined,
        lastError: undefined,
        ...(c.status === "paused"
          ? { resumeStatus: unproven }
          : { status: unproven }),
      }),
    });
  }
  function update(owner: string, id: string, patch: Partial<Connection>) {
    return store.transaction(() => {
      const next = store.put("connections", { ...owned(id, owner), ...patch });
      changed(next);
      return view(next);
    });
  }
  const test = (owner: string, id: string) =>
    update(owner, id, { testRequestedAt: now(), nextDueAt: now() });
  function pause(owner: string, id: string, paused: boolean) {
    const c = owned(id, owner);
    if (paused === (c.status === "paused")) return view(c);
    return update(
      owner,
      id,
      paused
        ? { status: "paused", resumeStatus: c.status, ...releasedLease }
        : {
            status: c.resumeStatus ?? "connected",
            resumeStatus: undefined,
            nextDueAt: now(),
          },
    );
  }
  function remove(owner: string, id: string) {
    const c = owned(id, owner);
    store.transaction(() => {
      store.remove("connections", id);
      // A platform resource stays out of this project until linked again.
      if (c.platform)
        store.put("opsDismissals", {
          ...entity(`${c.projectId}:${c.platform.resourceId}`),
          ownerId: c.ownerId,
          projectId: c.projectId,
          resourceId: c.platform.resourceId,
        });
      store.event("operations.updated", { id }, c.projectId);
    });
    data.forget(id);
  }

  function workFor(
    c: Connection,
    at: number,
  ): Exclude<ConnectionWork["kind"], "deployments" | "build-log"> | undefined {
    if (c.status === "paused") return;
    if (c.leaseToken && !leaseExpired(c)) return;
    if (c.status === "awaiting_key") return "key";
    if (!c.baseUrl) return;
    const due = (value?: string) => !value || Date.parse(value) <= at;
    if (c.provider === "probe")
      return due(c.nextDueAt) || c.testRequestedAt ? "probe" : undefined;
    if (c.provider !== "ops-contract") return;
    if (
      c.testRequestedAt ||
      (c.status === "awaiting_deploy"
        ? due(c.nextDueAt)
        : due(c.nextConformanceAt))
    )
      return "conformance";
    if (c.status === "awaiting_deploy") return;
    if (due(c.nextDueAt)) return "health";
    if (c.status !== "connected" && c.status !== "failing") return;
    const queues =
      c.capabilities.includes("queues") &&
      (!!c.queuesRequestedAt || due(c.nextQueuesAt));
    const catalogue =
      c.capabilities.includes("operations") &&
      (!!c.operationsRequestedAt || due(c.nextOperationsAt));
    // The owner waiting on a refresh goes first; otherwise logs keep their pace.
    if (queues && c.queuesRequestedAt) return "queues";
    if (catalogue && c.operationsRequestedAt) return "catalogue";
    if (c.capabilities.includes("logs") && due(c.nextLogsAt)) return "logs";
    return queues ? "queues" : catalogue ? "catalogue" : undefined;
  }
  function seen(claim: RunnerClaim) {
    const stored = store.get("meta", "runner:status")?.value;
    const last = stored ? JSON.parse(stored) : undefined;
    const fresh =
      last &&
      last.protocol === claim.protocol &&
      last.version === claim.version &&
      Date.now() - Date.parse(last.seenAt) < runnerSeenEvery;
    if (fresh) return;
    store.put("meta", {
      ...entity("runner:status"),
      value: JSON.stringify({
        seenAt: now(),
        protocol: claim.protocol,
        version: claim.version,
      }),
    });
    // Tell open pages only when the runner comes back or changes.
    if (
      !last ||
      last.protocol !== claim.protocol ||
      Date.now() - Date.parse(last.seenAt) > runnerOfflineMs
    )
      store.event("operations.runner", { status: "online" });
  }
  const cursorOf = (id: string) => {
    const value = data.logs.cursor(id);
    return value === undefined ? {} : { after: value };
  };
  function claim(b: RunnerClaim): { work: ConnectionWork[] } {
    store.transaction(() => seen(b));
    ensure(
      b.protocol === runnerProtocol,
      "The operations runner and the workbench need the same version",
      409,
    );
    return store.transaction(() => {
      const work: ConnectionWork[] = [];
      if (b.capacity < 1) return { work };
      const at = Date.now();
      const archived = new Set(
        store.list("projects", { archived: true, limit: 500 }).map((p) => p.id),
      );
      const due = store
        .all("connections")
        .filter((c) => !archived.has(c.projectId))
        .sort((a, b) => (a.nextDueAt ?? "").localeCompare(b.nextDueAt ?? ""));
      for (const c of due) {
        if (work.length >= b.capacity) break;
        const kind = workFor(c, at);
        if (!kind) continue;
        const lease = grantLease();
        store.put("connections", { ...c, ...lease });
        const base = {
          connectionId: c.id,
          leaseToken: lease.leaseToken,
        };
        work.push(
          kind === "key"
            ? { ...base, kind, keyName: c.projectId }
            : kind === "probe"
              ? {
                  ...base,
                  kind,
                  url: c.baseUrl!,
                  ...(c.expectText && { expectText: c.expectText }),
                }
              : kind === "logs"
                ? {
                    ...base,
                    kind,
                    baseUrl: c.baseUrl!,
                    keyName: c.projectId,
                    ...cursorOf(c.id),
                  }
                : kind === "queues" || kind === "catalogue"
                  ? { ...base, kind, baseUrl: c.baseUrl!, keyName: c.projectId }
                  : {
                      ...base,
                      kind,
                      baseUrl: c.baseUrl!,
                      keyName: c.projectId,
                    },
        );
      }
      return { work };
    });
  }

  type Observation = {
    id: string;
    label: string;
    intervalMs: number;
    state: Exclude<CheckState, "unknown">;
    output?: string;
    value?: string | number;
    unit?: string;
  };
  /** Applies observations to a connection and records their samples. */
  function apply(c: Connection, observations: Observation[], at: string) {
    const checks = { ...c.checks };
    const samples: OperationsSample[] = [];
    for (const o of observations) {
      const output = clip(o.output);
      checks[o.id] = observeCheck(
        {
          ...(checks[o.id] ?? check(o.id, o.label, o.intervalMs)),
          label: o.label,
        },
        o.state,
        at,
        { output, value: o.value, unit: o.unit },
      );
      samples.push({
        connectionId: c.id,
        checkId: o.id,
        at,
        status: o.state,
        value: o.value,
        unit: o.unit,
        output,
      });
    }
    return { checks, samples };
  }
  const backoff = (errors: number) =>
    Math.min(maxBackoff, healthInterval * 2 ** Math.max(0, errors - 1));
  function reportProbe(
    c: Connection,
    b: Extract<RunnerReport, { kind: "probe" }>,
    at: string,
  ): Partial<Connection> & { samples: OperationsSample[] } {
    const observations: Observation[] = [
      {
        id: "reachable",
        label: "Reachable",
        intervalMs: probeInterval,
        state: b.ok ? "ok" : "down",
        output:
          (!b.ok && b.message) || (b.status ? `HTTP ${b.status}` : "No answer"),
        ...(b.latencyMs !== undefined && {
          value: Math.round(b.latencyMs),
          unit: "ms",
        }),
      },
    ];
    if (b.tlsExpiresAt && c.checks.tls) {
      const days = Math.floor(
        (Date.parse(b.tlsExpiresAt) - Date.now()) / 86_400_000,
      );
      observations.push({
        id: "tls",
        label: "TLS certificate",
        intervalMs: probeInterval,
        state: days < 0 ? "down" : days <= tlsWarningDays ? "degraded" : "ok",
        output: days < 0 ? "Expired" : `Expires in ${days} days`,
      });
    }
    const { checks, samples } = apply(c, observations, at);
    return {
      checks,
      samples,
      status: "connected",
      nextDueAt: after(probeInterval),
      ...(b.ok
        ? { lastSuccessAt: at, lastError: undefined }
        : { lastError: clip(b.message ?? `HTTP ${b.status}`) }),
    };
  }
  function reportHealth(
    c: Connection,
    b: Extract<RunnerReport, { kind: "health" }>,
    at: string,
  ): Partial<Connection> & { samples: OperationsSample[] } {
    if (b.outcome === "ok" && b.status) {
      const observations: Observation[] = [
        {
          id: "service",
          label: "Service",
          intervalMs: healthInterval,
          state: stateOf[b.status],
          ...(b.version && { output: `Version ${b.version}` }),
          ...(b.latencyMs !== undefined && {
            value: Math.round(b.latencyMs),
            unit: "ms",
          }),
        },
        ...(b.checks ?? []).map((k) => ({
          id: `app:${k.id}`,
          label: k.id,
          intervalMs: healthInterval,
          state: stateOf[k.status],
          output: k.output,
          value: k.value,
          unit: k.unit,
        })),
      ];
      const { checks, samples } = apply(c, observations, at);
      // Checks the app no longer reports stop being shown.
      const current = new Set(observations.map((o) => o.id));
      for (const id of Object.keys(checks))
        if (!current.has(id)) delete checks[id];
      return {
        checks,
        samples,
        // Answering isn't enough while the app breaks the contract.
        status: c.contract?.conformance === "fail" ? "failing" : "connected",
        errors: 0,
        lastSuccessAt: at,
        ...(c.contract?.conformance !== "fail" && { lastError: undefined }),
        nextDueAt: after(healthInterval),
      };
    }
    const errors = (c.errors ?? 0) + 1;
    const message = clip(
      b.message ?? healthFailure[b.outcome] ?? refusedSignature,
    );
    const nextDueAt = after(backoff(errors));
    if (b.outcome === "unauthorized" || b.outcome === "credential_missing")
      return {
        samples: [],
        status: "needs_sign_in",
        errors,
        lastError: message,
        nextDueAt,
      };
    if (b.outcome === "clock_skew")
      return {
        samples: [],
        status: "clock_skew",
        errors,
        lastError: message,
        nextDueAt,
      };
    const { checks, samples } = apply(
      c,
      [
        {
          id: "service",
          label: "Service",
          intervalMs: healthInterval,
          state: "down",
          output: message,
        },
      ],
      at,
    );
    return {
      checks,
      samples,
      status: "failing",
      errors,
      lastError: message,
      nextDueAt,
    };
  }
  function reportConformance(
    c: Connection,
    b: Extract<RunnerReport, { kind: "conformance" }>,
    at: string,
  ): Partial<Connection> & { samples: OperationsSample[] } {
    const nextConformanceAt = after(conformanceInterval);
    const passed = b.outcome === "ok" && !b.problems.length;
    const contract = {
      ...(b.contract ?? {}),
      checkedAt: at,
      conformance: passed ? ("pass" as const) : ("fail" as const),
      ...(!passed && {
        problems: b.problems.map((p) => clip(p, 500)!),
      }),
    };
    if (c.status === "awaiting_deploy") {
      if (passed)
        return {
          samples: [],
          contract,
          status: "connected",
          errors: 0,
          lastError: undefined,
          nextDueAt: now(),
          nextConformanceAt,
        };
      return {
        samples: [],
        ...(b.reachable && { contract }),
        ...(b.reachable && { lastError: clip(b.problems[0]) }),
        nextDueAt: after(deployInterval),
      };
    }
    // Unreachable is the health check's story; a missing key blocks both.
    if (!b.reachable)
      return {
        samples: [],
        nextConformanceAt: after(conformanceInterval / 4),
        ...(b.outcome === "credential_missing" && {
          status: "needs_sign_in",
          lastError: clip(healthFailure.credential_missing),
        }),
      };
    if (passed)
      return {
        samples: [],
        contract,
        nextConformanceAt,
        ...(c.status !== "connected" && {
          status: "connected",
          errors: 0,
          lastError: undefined,
          nextDueAt: now(),
        }),
      };
    if (b.outcome === "unauthorized" || b.outcome === "clock_skew")
      return {
        samples: [],
        contract,
        nextConformanceAt,
        status: b.outcome === "clock_skew" ? "clock_skew" : "needs_sign_in",
        lastError: clip(b.problems[0]),
      };
    return {
      samples: [],
      contract,
      status: "failing",
      lastError: clip(
        `Contract problems: ${b.problems[0] ?? "see Connections"}`,
      ),
      nextConformanceAt,
    };
  }
  /**
   * Records a page and moves the cursor as one step, so a lost report can't skip
   * lines or repeat them. A failure says logs are unavailable and nothing more:
   * health decides whether the app is down, and only health alerts.
   */
  function reportLogs(
    c: Connection,
    b: Extract<RunnerReport, { kind: "logs" }>,
    at: string,
  ): Partial<Connection> {
    if (b.outcome === "ok") {
      data.logs.add(c.id, { lines: b.lines ?? [], gap: b.gap }, at);
      return {
        logs: { okAt: at },
        logErrors: 0,
        nextLogsAt: b.more ? now() : after(logsIntervalMs),
      };
    }
    const errors = (c.logErrors ?? 0) + 1;
    return {
      logs: {
        ...c.logs,
        failedAt: c.logs?.failedAt ?? at,
        error: clip(b.message ?? healthFailure[b.outcome] ?? refusedSignature),
      },
      logErrors: errors,
      nextLogsAt: after(
        Math.min(maxBackoff, logsIntervalMs * 2 ** Math.max(0, errors - 1)),
      ),
    };
  }
  /** A snapshot replaces what's open; a failure keeps what was last seen. */
  function reportQueues(
    c: Connection,
    b: Extract<RunnerReport, { kind: "queues" }>,
    at: string,
  ): Partial<Connection> {
    if (b.outcome === "ok") {
      const queues = b.queues ?? [];
      data.queues.replace(c.id, queues, at);
      return {
        queues: {
          okAt: at,
          list: queues.map((q) => ({
            id: q.id,
            title: redact(q.title),
            open: q.open,
            collected: q.items.length,
          })),
        },
        queueErrors: 0,
        queuesRequestedAt: undefined,
        nextQueuesAt: after(queuesIntervalMs),
      };
    }
    const errors = (c.queueErrors ?? 0) + 1;
    return {
      queues: {
        ...c.queues,
        failedAt: c.queues?.failedAt ?? at,
        error: clip(b.message ?? healthFailure[b.outcome] ?? refusedSignature),
      },
      queueErrors: errors,
      queuesRequestedAt: undefined,
      nextQueuesAt: after(
        Math.min(
          maxBackoff * 4,
          queuesIntervalMs * 2 ** Math.max(0, errors - 1),
        ),
      ),
    };
  }
  /** A catalogue replaces the last one; a failure keeps what was last read. */
  function reportCatalogue(
    c: Connection,
    b: Extract<RunnerReport, { kind: "catalogue" }>,
    at: string,
  ): Partial<Connection> {
    if (b.outcome === "ok") {
      const operations = (b.operations ?? []) as Catalogue["operations"];
      data.catalogues.replace(
        c.id,
        { ...(b.sealKey && { sealKey: b.sealKey }), operations },
        at,
      );
      return {
        operations: {
          okAt: at,
          count: operations.length,
          ...(b.sealKey && { sealKid: b.sealKey.kid }),
        },
        operationErrors: 0,
        operationsRequestedAt: undefined,
        nextOperationsAt: after(catalogueIntervalMs),
      };
    }
    const errors = (c.operationErrors ?? 0) + 1;
    return {
      operations: {
        ...c.operations,
        failedAt: c.operations?.failedAt ?? at,
        error: clip(b.message ?? healthFailure[b.outcome] ?? refusedSignature),
      },
      operationErrors: errors,
      operationsRequestedAt: undefined,
      nextOperationsAt: after(
        Math.min(
          maxBackoff * 4,
          catalogueIntervalMs * 2 ** Math.max(0, errors - 1),
        ),
      ),
    };
  }
  /** Keeps a long check's lease, for the runner that still holds it. */
  function renew(connectionId: string, leaseToken: string) {
    return store.transaction(() => {
      const c = store.get("connections", connectionId);
      // Removed while the runner worked on it: nothing left to hold.
      if (!c) return { ok: true };
      requireLease(c, leaseToken, "Connection");
      store.put("connections", { ...c, ...renewLease() });
      return { ok: true };
    });
  }
  /** Platform resources' reports go to server/operations-platforms.ts. */
  let platformReport:
    | ((
        connectionId: string,
        b: Extract<RunnerReport, { kind: "deployments" | "build-log" }>,
      ) => { ok: boolean })
    | undefined;
  function report(connectionId: string, b: RunnerReport) {
    if (b.kind === "deployments" || b.kind === "build-log") {
      ensure(platformReport, "This workbench can't take platform reports", 409);
      return platformReport(connectionId, b);
    }
    let samples: OperationsSample[] = [];
    const result = store.transaction(() => {
      const c = store.get("connections", connectionId);
      // Removed while the runner worked on it: nothing left to update.
      if (!c) return { ok: true };
      requireLease(c, b.leaseToken, "Connection");
      const at = now();
      let next: Connection = { ...c, ...releasedLease };
      if (b.kind === "key") {
        next = startSession({
          ...next,
          status: "awaiting_deploy",
          publicKey: b.publicKey,
          keyId: b.keyId,
          nextDueAt: now(),
        });
      } else if (b.kind === "logs") {
        next = { ...next, ...reportLogs(c, b, at) };
      } else if (b.kind === "queues") {
        next = { ...next, ...reportQueues(c, b, at) };
      } else if (b.kind === "catalogue") {
        next = { ...next, ...reportCatalogue(c, b, at) };
      } else {
        const { samples: recorded, ...patch } =
          b.kind === "probe"
            ? reportProbe(c, b, at)
            : b.kind === "health"
              ? reportHealth(c, b, at)
              : reportConformance(c, b, at);
        samples = recorded;
        next = {
          ...next,
          ...patch,
          ...(b.kind !== "health" && { testRequestedAt: undefined }),
          ...(b.kind === "conformance" &&
            b.contract?.capabilities && {
              capabilities: offered(b.contract.capabilities),
            }),
        };
        // An app back from an outage has its last lines waiting.
        if (c.status !== "connected" && next.status === "connected")
          next.nextLogsAt = now();
        // An app that just started offering queues is read at once.
        if (
          next.capabilities.includes("queues") &&
          !c.capabilities.includes("queues")
        )
          next.queuesRequestedAt = now();
        if (
          next.capabilities.includes("operations") &&
          !c.capabilities.includes("operations")
        )
          next.operationsRequestedAt = now();
      }
      store.put("connections", next);
      if (
        c.status !== next.status ||
        logSource(c)?.state !== logSource(next)?.state ||
        operationsHealth([c]) !== operationsHealth([next]) ||
        c.contract?.checkedAt !== next.contract?.checkedAt ||
        c.queues?.okAt !== next.queues?.okAt ||
        queueSource(c)?.state !== queueSource(next)?.state ||
        c.operations?.okAt !== next.operations?.okAt ||
        catalogueSource(c)?.state !== catalogueSource(next)?.state ||
        c.testRequestedAt !== next.testRequestedAt ||
        Object.values(next.checks).some(
          (k) => c.checks[k.id]?.state !== k.state,
        )
      )
        changed(next);
      return { ok: true };
    });
    if (samples.length) data.record(samples);
    return result;
  }
  return {
    overview,
    logs,
    queueItems,
    refreshQueues,
    catalogues,
    activity,
    health,
    addProbe,
    makeOperable,
    setContractUrl,
    setUrl,
    test,
    pause,
    remove,
    claim,
    renew,
    report,
    usePlatforms(handle: NonNullable<typeof platformReport>) {
      platformReport = handle;
    },
  };
}
