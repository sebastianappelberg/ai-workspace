// Project operations in the application: the resources projects watch, what
// the runner should check next, and what its reports mean. The application decides; the runner
// holds the credentials and makes the calls.
import { z } from "zod";
import { DomainError, ensure } from "../../contract/errors.ts";
import type { HostOrigin } from "../../contract/records.ts";
import { redact } from "../../contract/redact.ts";
import { entity, now, projectOf, type Ports } from "./ports.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "../leases.ts";
import { OperationsData, type OperationsSample } from "./data.ts";
import { describedCatalogue } from "./catalogues.ts";
import {
  addLogsPrompt,
  addOperationsPrompt,
  addQueuesPrompt,
  makeOperablePrompt,
  operationsKit,
} from "./kit.ts";
import {
  runnerProtocol,
  type Job,
  type RunnerClaim,
} from "../../contract/runner-protocol.ts";
import {
  jobId,
  type Report,
  type ResourceOperation,
  type CheckOperation,
} from "./job-types.ts";
import {
  approvalTerminal,
  connectionApprovalView,
  catalogueIntervalMs,
  catalogueSource,
  describedSource,
  queueSource,
  queuesIntervalMs,
  type OpsActivity,
  type QueueItem,
  logSeverities,
  logSignal,
  logSource,
  logsIntervalMs,
  observeCheck,
  operationsNotification,
  operationsHealth,
  runnerOfflineMs,
  signalState,
  type Catalogue,
  type CheckState,
  type Resource,
  type ResourceStatus,
  type ResourceView,
  type OperationsCheck,
  type OperationsHealth,
  type OperationsOverview,
  type RunnerState,
} from "../../contract/operations.ts";
import { linkId, type ProjectLink } from "../../contract/connections.ts";
import {
  appConnection,
  keyNameOf,
  linkResource,
  linkedProjects,
  projectResources,
  resourceChanged,
  resourcesInUse,
  siteConnection,
} from "./links.ts";
import {
  appIntegration,
  appType,
  checkIntegration,
  describe,
  checkType,
} from "../../integrations/index.ts";

const probeInterval = 60_000,
  healthInterval = 60_000,
  // How often an app not yet live is checked.
  deployInterval = 3 * 60_000,
  conformanceInterval = 60 * 60_000,
  maxBackoff = 15 * 60_000,
  tlsWarningDays = 14,
  // Saved at most this often, so a claim every few seconds doesn't churn.
  runnerSeenEvery = 15_000;

/** An HTTP(S) URL with no credentials or fragment: what resources may name. */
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
  sourceId: z.string().optional(),
  requestId: z.string().min(1).max(100),
  /** For an app already connected: what to add. Without it, the first missing. */
  adding: z.enum(["logs", "queues", "operations"]).optional(),
});
/** What can be asked of a project's queues, by the owner's page and by agents. */
export const queueQuerySchema = z.object({
  resourceId: z.string().max(100).optional(),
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
const offered = (capabilities: string[]): Resource["capabilities"] => [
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
export function createProjectOperations(ports: Ports, data: OperationsData) {
  const { storage, events, projects, sessions } = ports;
  const changed = (c: Resource) => resourceChanged(storage, events, c);
  /** A project's own resources: nothing it doesn't link to is ever asked for. */
  const resourcesOf = (projectId: string) =>
    projectResources(storage, projectId).map((x) => x.resource);
  const view = (
    {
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
    }: Resource,
    origin?: ProjectLink["origin"],
  ): ResourceView => ({
    ...c,
    testing: !!testRequestedAt,
    origin: origin ?? firstOrigin(c.id),
  });
  const firstOrigin = (id: string) => {
    const projectId = linkedProjects(storage, id)[0];
    return (
      (projectId &&
        storage.get("projectLinks", linkId(projectId, id))?.origin) ||
      "owner"
    );
  };
  /** A resource as one project sees it. */
  const viewIn = (c: Resource, projectId: string) =>
    view(c, storage.get("projectLinks", linkId(projectId, c.id))?.origin);
  const owned = (id: string, owner: string) => {
    const c = storage.get("resources", id);
    ensure(c && c.ownerId === owner, "Resource not found", 404);
    return c;
  };
  const operable = (owner: string, projectId: string) => {
    const p = projectOf(projects, owner, projectId);
    ensure(!p.workspace, "The Workspace has no production to operate", 409);
    ensure(!p.archived, "Restore this project first", 409);
    return p;
  };
  function runnerState(at = Date.now()): RunnerState {
    const value = storage.get("meta", "runner:status")?.value;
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
    projectOf(projects, owner, projectId);
    const at = Date.now();
    const linked = projectResources(storage, projectId);
    const resources = linked.map((x) => x.resource);
    const batches = storage.list("approvals", {
      projectId,
      newest: true,
      limit: 200,
    });
    return {
      runner: runnerState(at),
      resources: linked.map((x) => view(x.resource, x.link.origin)),
      logs: resources.flatMap((c) => logSource(c, at) ?? []),
      queues: resources.flatMap((c) => queueSource(c, at) ?? []),
      catalogues: resources.flatMap((c) => sourceOf(c, at) ?? []),
      // Everything still open, then the latest of what's finished.
      batches: [
        ...batches.filter((b) => !approvalTerminal.has(b.status)),
        ...batches.filter((b) => approvalTerminal.has(b.status)).slice(0, 20),
      ].map(connectionApprovalView),
      activity: storage.list("opsActivity", {
        projectId,
        newest: true,
        limit: 30,
      }),
      signals: resources.flatMap((c) => {
        const uptime = data.uptime(c.id, at);
        const logs = logSource(c, at);
        return [
          ...Object.values(c.checks).map((k) => ({
            resourceId: c.id,
            resourceName: c.name,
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
  /** A project's production lines, from its own resources only. */
  function logs(
    owner: string,
    projectId: string,
    input: z.input<typeof logsQuerySchema>,
  ) {
    projectOf(projects, owner, projectId);
    return data.logs.query(
      resourcesOf(projectId).map((c) => c.id),
      logsQuerySchema.parse(input),
    );
  }
  /** A project's open queue items, from its own resources only. */
  function queueItems(
    owner: string,
    projectId: string,
    input: z.input<typeof queueQuerySchema>,
  ) {
    projectOf(projects, owner, projectId);
    const q = queueQuerySchema.parse(input);
    const resources = resourcesOf(projectId)
      .filter((c) => c.capabilities.includes("queues"))
      .filter((c) => !q.resourceId || c.id === q.resourceId);
    const items: QueueItem[] = [];
    let more = false;
    for (const c of resources)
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
  /** The owner asks for a fresh look at a resource's queues and operations. */
  const refreshQueues = (owner: string, id: string) => {
    const c = owned(id, owner);
    return update(owner, id, {
      ...(c.capabilities.includes("queues") && { queuesRequestedAt: now() }),
      ...(c.capabilities.includes("operations") && {
        operationsRequestedAt: now(),
      }),
    });
  };
  /**
   * Where a resource's catalogue stands: an app's, as last read, or the
   * operations its integration's description lists.
   */
  function sourceOf(c: Resource, at: number) {
    const listed = describedCatalogue(c);
    return (
      catalogueSource(c, at) ??
      (listed.length
        ? describedSource(c, listed.length, describe(c.adapter)?.resources)
        : undefined)
    );
  }
  /** What a project's resources offer to be done, by resource. */
  function catalogues(owner: string, projectId: string) {
    projectOf(projects, owner, projectId);
    const at = Date.now();
    return resourcesOf(projectId).flatMap((c) => {
      const source = sourceOf(c, at);
      if (!source) return [];
      const catalogue = data.catalogues.of(c);
      return [
        {
          ...source,
          ...(catalogue?.sealKey && { sealKey: catalogue.sealKey }),
          operations: catalogue?.operations ?? [],
        },
      ];
    });
  }
  /** Records what happened, keeping each project's newest entries. */
  function activity(
    entry: Omit<
      OpsActivity,
      keyof import("../../contract/records.ts").Entity | "at"
    >,
  ) {
    const at = now();
    storage.put("opsActivity", { ...entity(), at, ...entry });
    for (const old of storage.list("opsActivity", {
      projectId: entry.projectId,
      newest: true,
      offset: activityKept,
      limit: 50,
    }))
      storage.remove("opsActivity", old.id);
  }
  /**
   * Activity: what alerts about a resource also goes in each linked project's
   * feed, worded the same, whichever change raised it.
   */
  function alerted(before: Resource | undefined, after: Resource) {
    const projects = linkedProjects(storage, after.id);
    for (const { key, body } of operationsNotification(before, after)) {
      const check = after.checks[key];
      const ok = check?.state === "ok";
      for (const projectId of projects)
        activity({
          ownerId: after.ownerId,
          projectId,
          kind:
            key === "sign-in"
              ? "resource.blocked"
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
          title: body,
          refs: { resourceId: after.id, ...(check && { checkId: check.id }) },
        });
    }
  }
  /** Each project's dot, for the project list. */
  function health(owner: string): Record<string, OperationsHealth> {
    const byProject = new Map<string, Resource[]>();
    const resources = new Map(
      storage.all("resources", { ownerId: owner }).map((r) => [r.id, r]),
    );
    for (const l of storage.all("projectLinks", { ownerId: owner })) {
      const c = resources.get(l.resourceId);
      if (!c || l.dismissed) continue;
      // Nothing is watched on it, such as a repository only acted on.
      if (!c.capabilities.length && !Object.keys(c.checks).length) continue;
      byProject.set(l.projectId, [...(byProject.get(l.projectId) ?? []), c]);
    }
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
    origin: ProjectLink["origin"] = "owner",
  ) {
    operable(owner, projectId);
    const b = probeSchema.parse(input);
    return storage.transaction(() => {
      // The same check for another project is the same resource, checked once.
      const same = storage
        .all("resources", { ownerId: owner })
        .find(
          (r) =>
            r.adapter === checkIntegration &&
            r.baseUrl === b.url &&
            (r.expectText ?? "") === (b.expectText ?? ""),
        );
      if (same) {
        const link = linkResource(storage, same, projectId, origin);
        changed(same);
        return view(same, link.origin);
      }
      const c = storage.put("resources", {
        ...entity(),
        ownerId: owner,
        connectionId: siteConnection(storage, owner).id,
        adapter: checkIntegration,
        type: checkType,
        name: b.name || new URL(b.url).host,
        baseUrl: b.url,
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
      linkResource(storage, c, projectId, origin);
      changed(c);
      return view(c, origin);
    });
  }
  /** Starts the session an app's resource is waiting for, in its project. */
  function startSession(
    c: Resource,
    adding?: "logs" | "queues" | "operations",
  ): Resource {
    const pending = c.pendingSession;
    if (!pending) return c;
    const projectId = linkedProjects(storage, c.id)[0];
    const key = storage.get("connections", c.connectionId);
    if (!projectId || !key) return { ...c, pendingSession: undefined };
    const p = projects.get(c.ownerId, projectId);
    if (!p) return { ...c, pendingSession: undefined };
    try {
      const s = sessions.start(c.ownerId, {
        projectId,
        sourceId: pending.sourceId,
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
                    publicKey: key.publicKey!,
                    keyId: key.keyId!,
                    baseUrl: c.baseUrl,
                  }),
        model: pending.model,
        requestId: pending.requestId,
        attachments: operationsKit(),
        ...(pending.origin && { origin: pending.origin }),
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
      model?: unknown;
      origin?: HostOrigin;
    },
  ) {
    const p = operable(owner, projectId);
    const b = makeOperableSchema.parse(input);
    ensure(
      p.sources.length > 0,
      "Connect a repository first: this adds code to the app",
      409,
    );
    const sourceId =
      b.sourceId ?? (p.sources.length === 1 ? p.sources[0].id : undefined);
    ensure(
      sourceId && p.sources.some((r) => r.id === sourceId),
      "Select a repository",
    );
    return storage.dedupe(`make-operable:${projectId}`, b.requestId, () => {
      const open = resourcesOf(projectId).find(
        (c) => c.adapter === appIntegration,
      );
      if (open) {
        // Still being set up: its session is working on the contract already.
        ensure(
          storage.get("connections", open.connectionId)?.publicKey &&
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
        const next = storage.put(
          "resources",
          startSession(
            {
              ...open,
              pendingSession: {
                requestId: b.requestId,
                sourceId,
                ...(input.model !== undefined && { model: input.model }),
                ...(input.origin && { origin: input.origin }),
              },
            },
            adding,
          ),
        );
        changed(next);
        return viewIn(next, projectId);
      }
      const origin = input.origin ? "agent" : "owner";
      const created: Resource = {
        ...entity(),
        ownerId: owner,
        connectionId: appConnection(storage, owner, projectId, p.name).id,
        adapter: appIntegration,
        type: appType,
        name: p.name,
        ...(b.baseUrl && { baseUrl: b.baseUrl }),
        capabilities: ["health"],
        status: "awaiting_key",
        checks: {},
        pendingSession: {
          requestId: b.requestId,
          sourceId,
          ...(input.model !== undefined && { model: input.model }),
          ...(input.origin && { origin: input.origin }),
        },
      };
      const c = storage.put("resources", created);
      linkResource(storage, c, projectId, origin);
      changed(c);
      return view(c, origin);
    });
  }
  /** The agent making an app operable records where it serves the contract. */
  function setContractUrl(sessionId: string, projectId: string, url: string) {
    const value = contractUrl.parse(url);
    return storage.transaction(() => {
      const c = resourcesOf(projectId).find(
        (x) => x.adapter === appIntegration,
      );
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
      const next = storage.put("resources", {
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
      return viewIn(next, projectId);
    });
  }
  /** The owner changes where a resource points, and it's checked again. */
  function setUrl(owner: string, id: string, url: string) {
    const c = owned(id, owner);
    const value =
      c.adapter === appIntegration
        ? contractUrl.parse(url)
        : connectionUrl.parse(url);
    // Work already out was for the old address: its report no longer counts,
    // and a new address earns "connected" by passing the checker itself.
    const unproven: ResourceStatus = storage.get("connections", c.connectionId)
      ?.publicKey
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
      ...(c.adapter === appIntegration && {
        contract: undefined,
        lastError: undefined,
        ...(c.status === "paused"
          ? { resumeStatus: unproven }
          : { status: unproven }),
      }),
    });
  }
  function update(owner: string, id: string, patch: Partial<Resource>) {
    return storage.transaction(() => {
      const next = storage.put("resources", { ...owned(id, owner), ...patch });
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
  /**
   * Takes a resource out of a project. A platform's resource stays on its
   * connection, out of this project until the owner links it again; anything
   * else goes once no project uses it, with what was collected about it.
   */
  function unlink(owner: string, projectId: string, id: string) {
    projectOf(projects, owner, projectId);
    const c = owned(id, owner);
    const key = linkId(projectId, id);
    const link = storage.get("projectLinks", key);
    ensure(link && !link.dismissed, "Resource not found", 404);
    const gone = storage.transaction(() => {
      if (c.platform) storage.put("projectLinks", { ...link, dismissed: true });
      else storage.remove("projectLinks", key);
      events.event("operations.updated", { id }, projectId);
      if (c.platform || linkedProjects(storage, id).length) return false;
      storage.remove("resources", id);
      return true;
    });
    if (gone) data.forget(id);
  }

  function workFor(c: Resource, at: number): CheckOperation | undefined {
    if (c.status === "paused") return;
    if (c.leaseToken && !leaseExpired(c)) return;
    if (c.status === "awaiting_key") return "key";
    if (!c.baseUrl) return;
    const due = (value?: string) => !value || Date.parse(value) <= at;
    if (c.adapter === checkIntegration)
      return due(c.nextDueAt) || c.testRequestedAt ? "probe" : undefined;
    if (c.adapter !== appIntegration) return;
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
    const stored = storage.get("meta", "runner:status")?.value;
    const last = stored ? JSON.parse(stored) : undefined;
    const fresh =
      last &&
      last.protocol === claim.protocol &&
      last.version === claim.version &&
      Date.now() - Date.parse(last.seenAt) < runnerSeenEvery;
    if (fresh) return;
    storage.put("meta", {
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
      events.event("operations.runner", { status: "online" });
  }
  const cursorOf = (id: string) => {
    const value = data.logs.cursor(id);
    return value === undefined ? {} : { after: value };
  };
  function claim(b: RunnerClaim): Job[] {
    storage.transaction(() => seen(b));
    ensure(
      b.protocol === runnerProtocol,
      "The operations runner and the workbench need the same version",
      409,
    );
    return storage.transaction(() => {
      const work: Job[] = [];
      if (b.capacity < 1) return work;
      const at = Date.now();
      const used = resourcesInUse(storage, projects);
      const due = storage
        .all("resources")
        .filter((c) => used.has(c.id))
        .sort((a, b) => (a.nextDueAt ?? "").localeCompare(b.nextDueAt ?? ""));
      for (const c of due) {
        if (work.length >= b.capacity) break;
        const kind = workFor(c, at);
        if (!kind) continue;
        const keyName = keyNameOf(storage, c);
        if (kind !== "probe" && !keyName) continue;
        const lease = grantLease();
        storage.put("resources", { ...c, ...lease });
        const base = {
          id: jobId("resource", c.id),
          leaseToken: lease.leaseToken,
        };
        const app = { ...base, adapter: appIntegration, credential: keyName! };
        const baseUrl = c.baseUrl!;
        work.push(
          kind === "key"
            ? { ...app, operation: kind, input: {} }
            : kind === "probe"
              ? {
                  ...base,
                  adapter: checkIntegration,
                  operation: kind,
                  input: {
                    url: baseUrl,
                    ...(c.expectText && { expectText: c.expectText }),
                  },
                }
              : kind === "logs"
                ? {
                    ...app,
                    operation: kind,
                    input: { baseUrl, ...cursorOf(c.id) },
                  }
                : { ...app, operation: kind, input: { baseUrl } },
        );
      }
      return work;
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
  function apply(c: Resource, observations: Observation[], at: string) {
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
        resourceId: c.id,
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
    c: Resource,
    b: Report<"probe">,
    at: string,
  ): Partial<Resource> & { samples: OperationsSample[] } {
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
    c: Resource,
    b: Report<"health">,
    at: string,
  ): Partial<Resource> & { samples: OperationsSample[] } {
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
    c: Resource,
    b: Report<"conformance">,
    at: string,
  ): Partial<Resource> & { samples: OperationsSample[] } {
    const nextConformanceAt = after(conformanceInterval);
    const passed = b.outcome === "ok" && !b.problems.length;
    const contract = {
      ...b.contract,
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
    c: Resource,
    b: Report<"logs">,
    at: string,
  ): Partial<Resource> {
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
    c: Resource,
    b: Report<"queues">,
    at: string,
  ): Partial<Resource> {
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
    c: Resource,
    b: Report<"catalogue">,
    at: string,
  ): Partial<Resource> {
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
  function renew(resourceId: string, leaseToken: string) {
    return storage.transaction(() => {
      const c = storage.get("resources", resourceId);
      // Removed while the runner worked on it: nothing left to hold.
      if (!c) return { ok: true };
      requireLease(c, leaseToken, "Resource");
      storage.put("resources", { ...c, ...renewLease() });
      return { ok: true };
    });
  }
  /** Platform resources' reports go to server/connections/platforms.ts. */
  let platformReport:
    | ((
        resourceId: string,
        b: Report<"deployments" | "build-log">,
      ) => { ok: boolean })
    | undefined;
  function report(resourceId: string, b: Report<ResourceOperation>) {
    if (b.kind === "deployments" || b.kind === "build-log") {
      ensure(platformReport, "This workbench can't take platform reports", 409);
      return platformReport(resourceId, b);
    }
    let samples: OperationsSample[] = [];
    const result = storage.transaction(() => {
      const c = storage.get("resources", resourceId);
      // Removed while the runner worked on it: nothing left to update.
      if (!c) return { ok: true };
      requireLease(c, b.leaseToken, "Resource");
      const at = now();
      let next: Resource = { ...c, ...releasedLease };
      if (b.kind === "key") {
        // The key is the connection's: every app it signs for trusts it.
        const key = storage.get("connections", c.connectionId);
        if (key)
          storage.put("connections", {
            ...key,
            publicKey: b.publicKey,
            keyId: b.keyId,
          });
        next = startSession({
          ...next,
          status: "awaiting_deploy",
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
      storage.put("resources", next);
      alerted(c, next);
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
    alerted,
    health,
    addProbe,
    makeOperable,
    setContractUrl,
    setUrl,
    test,
    pause,
    unlink,
    claim,
    renew,
    report,
    usePlatforms(handle: NonNullable<typeof platformReport>) {
      platformReport = handle;
    },
  };
}
