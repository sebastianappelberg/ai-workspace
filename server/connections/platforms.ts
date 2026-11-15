// Hosting platforms in the application: accounts the owner connected, what
// their tokens can see, which project each resource belongs to, and what's
// deployed where. The runner holds the tokens and makes the calls; a token
// reaches the application only sealed to the runner's intake key.
import { createHash } from "node:crypto";
import { z } from "zod";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import {
  entity,
  now,
  projectOf,
  type Ports,
  type ProjectRef,
} from "./ports.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "../leases.ts";
import type { OperationsData } from "./data.ts";
import type { ProjectOperations } from "./project-operations.ts";
import type {
  Job,
  PlatformResourceReport,
  ResourceAddress,
  RunnerClaim,
} from "../../contract/runner-protocol.ts";
import { jobId, type Leased, type Report } from "./jobs.ts";
import {
  signalState,
  type Resource,
  type OperationsCheck,
} from "../../contract/operations.ts";
import {
  deploymentActive,
  githubRepository,
  hostOf,
  platformNames,
  resourceNames,
  settleCheck,
  type DeploymentView,
  type DomainRow,
  type HostingRow,
  type ProductionSummary,
  type ResourcePlacement,
} from "../../contract/platforms.ts";
import {
  linkId,
  tokenAdapters,
  type Connection,
  type ConnectionView,
  type CredentialRequest,
  type ProjectLink,
} from "../../contract/connections.ts";
import {
  linkResource,
  linkedProjects,
  projectResources,
  resourceChanged,
  resourcesInUse,
} from "./links.ts";
import {
  type Deployment,
  type PlatformArea,
  type PlatformDomain,
} from "../../contract/platforms.ts";
import type { IntakeKey } from "../../contract/seal.ts";

const discoverEvery = 60 * 60_000,
  deploymentsEvery = 5 * 60_000,
  // While a build is on its way, so its outcome shows soon after.
  deploymentsActiveEvery = 60_000,
  maxBackoff = 30 * 60_000,
  probesPerResource = 3;
const after = (ms: number) => new Date(Date.now() + ms).toISOString();
const clip = (value: string | undefined, max = 500) =>
  value ? redact(value).slice(0, max) : undefined;
const b64url = z
  .string()
  .regex(/^[\w-]+$/)
  .max(8000);
const point = z.string().regex(/^[\w-]{43}$/);
export const connectionInputSchema = z
  .object({
    requestId: z.string().uuid(),
    adapter: z.enum(["cloudflare"]),
    /** Replaces the token of a connection already made. */
    connectionId: z.string().max(100).optional(),
    name: z.string().trim().max(100).optional(),
    sealed: z.object({
      epk: z.object({
        kty: z.literal("EC"),
        crv: z.literal("P-256"),
        x: point,
        y: point,
      }),
      iv: z.string().regex(/^[\w-]{16}$/),
      data: b64url,
    }),
  })
  .strict();
export const linkSchema = z.object({ projectId: z.string().min(1).max(100) });
export const primaryHostSchema = z.object({
  host: z.string().trim().toLowerCase().max(253),
});
/** A resource's identity, the same however often it's discovered. */
export const resourceKey = (
  connectionId: string,
  r: Pick<PlatformResourceReport, "type" | "externalAccountId" | "name">,
) =>
  `res-${createHash("sha256")
    .update(JSON.stringify([connectionId, r.type, r.externalAccountId, r.name]))
    .digest("hex")
    .slice(0, 32)}`;
const areaOf: Record<string, PlatformArea> = {
  "pages-project": "pages",
  worker: "workers",
};
const okDomain = new Set(["active", "enabled"]);
const badDomain = new Set(["error", "blocked", "deactivated", "disabled"]);
/** Where the platform's own dashboard shows a resource. */
const dashboardUrl = (r: {
  platform: string;
  type: string;
  externalAccountId: string;
  name: string;
}) =>
  r.platform !== "cloudflare"
    ? undefined
    : r.type === "pages-project"
      ? `https://dash.cloudflare.com/${encodeURIComponent(r.externalAccountId)}/pages/view/${encodeURIComponent(r.name)}`
      : `https://dash.cloudflare.com/${encodeURIComponent(r.externalAccountId)}/workers/services/view/${encodeURIComponent(r.name)}/production`;
/** The token template: read-only Pages and Workers, every account, no zones. */
export const templateUrl = (platform: string) =>
  platform === "cloudflare"
    ? `https://dash.cloudflare.com/profile/api-tokens?${new URLSearchParams({
        permissionGroupKeys: JSON.stringify([
          { key: "page", type: "read" },
          { key: "workers_scripts", type: "read" },
        ]),
        accountId: "*",
        zoneId: "all",
        name: "Workbench operations (read)",
      })}`
    : undefined;

export type PlatformOperations = ReturnType<typeof createPlatformOperations>;
export function createPlatformOperations(
  ports: Ports,
  data: OperationsData,
  operations: ProjectOperations,
) {
  const { storage, events } = ports;
  const connectionChanged = (a: Connection) =>
    events.event("connections.updated", { id: a.id, status: a.status });
  const changed = (c: Resource) => resourceChanged(storage, events, c);
  const connectionView = ({
    leaseToken: _l,
    leaseExpiresAt: _e,
    errors: _r,
    nextCheckAt: _n,
    discoverRequestedAt,
    ...a
  }: Connection): ConnectionView => ({
    ...a,
    refreshing: !!discoverRequestedAt,
  });
  const requestView = ({
    leaseToken: _l,
    leaseExpiresAt: _e,
    sealed: _s,
    ...r
  }: CredentialRequest) => r;
  const ownedConnection = (owner: string, id: string) => {
    const a = storage.get("connections", id);
    ensure(
      a && a.ownerId === owner && tokenAdapters.has(a.adapter),
      "Connection not found",
      404,
    );
    return a;
  };
  const intake = (): IntakeKey | undefined => {
    const value = storage.get("meta", "runner:intake")?.value;
    return value ? JSON.parse(value) : undefined;
  };
  /** A platform connection's resources, or every platform resource. */
  const platformResources = (connectionId?: string) =>
    storage
      .all("resources")
      .filter(
        (c) =>
          !!c.platform && (!connectionId || c.connectionId === connectionId),
      );
  /** A project's platform resources. */
  const projectPlatform = (projectId: string) =>
    projectResources(storage, projectId)
      .map((x) => x.resource)
      .filter((c) => !!c.platform);
  const projectsOf = (owner: string) =>
    ports.projects.list(owner).filter((p) => !p.workspace && !p.archived);

  // Connections signed into with a token.
  function connections(owner: string) {
    const list = storage
      .all("connections", { ownerId: owner })
      .filter((a) => tokenAdapters.has(a.adapter))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      /** Whether the runner has said where to seal tokens. */
      intakeKey: intake(),
      templates: { cloudflare: templateUrl("cloudflare")! },
      connections: list.map(connectionView),
      requests: storage
        .list("credentialRequests", { ownerId: owner, newest: true, limit: 5 })
        .map(requestView),
      resources: placements(owner),
    };
  }
  function addConnection(owner: string, input: unknown) {
    const b = connectionInputSchema.parse(input);
    return storage.transaction(() => {
      const known = storage.get("credentialRequests", b.requestId);
      if (known) {
        ensure(known.ownerId === owner, "Request not found", 404);
        return requestView(known);
      }
      ensure(
        intake(),
        "The operations runner hasn't reported in yet, so there's nowhere safe to send a token. Check that it's running, then try again.",
        409,
      );
      const existing = b.connectionId
        ? ownedConnection(owner, b.connectionId)
        : undefined;
      // One change per connection at a time, so versions stay in step with
      // the runner's vault and a refused replacement restores the token in use.
      const pending = existing && pendingRequests(existing.id);
      ensure(
        !pending?.some((r) => r.action === "remove"),
        "This connection is being disconnected.",
        409,
      );
      ensure(
        !pending?.length,
        "The runner is still checking this connection's last token. Wait for it to finish, then try again.",
        409,
      );
      const credentialVersion = (existing?.credentialVersion ?? 0) + 1;
      const account = storage.put("connections", {
        ...(existing ?? {
          ...entity(),
          ownerId: owner,
          adapter: b.adapter,
          name: b.name || platformNames[b.adapter] || b.adapter,
          status: "connecting" as const,
          accounts: [],
          proven: [],
          missing: [],
        }),
        ...(b.name && { name: b.name }),
        credentialVersion,
      });
      const r = storage.put("credentialRequests", {
        ...entity(b.requestId),
        ownerId: owner,
        connectionId: account.id,
        adapter: account.adapter,
        action: "add",
        status: "queued",
        sealed: b.sealed,
        credentialVersion,
      });
      connectionChanged(account);
      return requestView(r);
    });
  }
  function credentialRequest(owner: string, id: string) {
    const r = storage.get("credentialRequests", id);
    ensure(r && r.ownerId === owner, "Request not found", 404);
    return requestView(r);
  }
  function refresh(owner: string, id: string) {
    return storage.transaction(() => {
      const a = storage.put("connections", {
        ...ownedConnection(owner, id),
        discoverRequestedAt: now(),
      });
      connectionChanged(a);
      return connectionView(a);
    });
  }
  /** A connection's token changes still to run, oldest first. */
  const pendingRequests = (connectionId: string) =>
    storage
      .all("credentialRequests", { status: "queued" })
      .filter((r) => r.connectionId === connectionId);
  /** Forgets the token in the runner, then the connection and its resources. */
  function removeConnection(owner: string, id: string) {
    return storage.transaction(() => {
      const a = ownedConnection(owner, id);
      const pending = pendingRequests(a.id);
      const removing = pending.find((r) => r.action === "remove");
      if (removing) return requestView(removing);
      // A token the runner hasn't started on is dropped; one it's checking
      // finishes first, because the runner takes a connection's work in order.
      for (const r of pending)
        if (!r.leaseToken || leaseExpired(r)) {
          const { sealed: _sealed, ...rest } = r;
          storage.put("credentialRequests", {
            ...rest,
            ...releasedLease,
            status: "refused",
            error: "Disconnected before the runner checked it.",
          });
        }
      const r = storage.put("credentialRequests", {
        ...entity(),
        ownerId: owner,
        connectionId: a.id,
        adapter: a.adapter,
        action: "remove",
        status: "queued",
        credentialVersion: a.credentialVersion,
      });
      return requestView(r);
    });
  }
  function forgetConnection(a: Connection) {
    for (const c of platformResources(a.id)) forgetResource(c);
    storage.remove("connections", a.id);
    events.event("connections.updated", { id: a.id, status: "removed" });
  }

  /** Removes a platform resource, its links and what was collected about it. */
  function forgetResource(c: Resource) {
    const projects = linkedProjects(storage, c.id);
    for (const l of storage
      .all("projectLinks")
      .filter((l) => l.resourceId === c.id))
      storage.remove("projectLinks", l.id);
    storage.remove("resources", c.id);
    data.forget(c.id);
    for (const projectId of projects)
      events.event(
        "operations.updated",
        { id: c.id, status: "removed" },
        projectId,
      );
  }

  // Which project a resource belongs to.
  const repoOf = (r: Resource) => r.platform?.repository;
  const hostsOf = (r: Resource) =>
    (r.platform?.domains ?? [])
      .map((d) => d.host)
      .filter((h) => !h.includes("*"));
  function evidence(owner: string) {
    const projects = projectsOf(owner);
    const byRepo = new Map<string, ProjectRef[]>(),
      byHost = new Map<string, ProjectRef[]>();
    for (const p of projects)
      for (const repo of p.repositories) {
        const name = githubRepository(repo.remote);
        if (name) byRepo.set(name, [...(byRepo.get(name) ?? []), p]);
      }
    const byId = new Map(projects.map((p) => [p.id, p]));
    for (const l of storage.all("projectLinks", { ownerId: owner })) {
      // Only addresses the owner or an agent gave, never ones found here.
      const p = byId.get(l.projectId);
      if (l.dismissed || l.origin === "discovered" || !p) continue;
      const c = storage.get("resources", l.resourceId);
      const host = c && !c.platform ? hostOf(c.baseUrl) : undefined;
      if (!host) continue;
      const known = byHost.get(host) ?? [];
      if (!known.includes(p)) byHost.set(host, [...known, p]);
    }
    return { projects, byRepo, byHost };
  }
  /** Who a resource matches, strongest evidence first. */
  function candidates(
    r: Resource,
    e: ReturnType<typeof evidence>,
  ): { projects: ProjectRef[]; by: "repository" | "domain" | "none" } {
    const repo = repoOf(r);
    const byRepo = repo ? (e.byRepo.get(repo) ?? []) : [];
    if (byRepo.length) return { projects: byRepo, by: "repository" };
    const byHost = [
      ...new Set(hostsOf(r).flatMap((h) => e.byHost.get(h) ?? [])),
    ];
    return byHost.length
      ? { projects: byHost, by: "domain" }
      : { projects: [], by: "none" };
  }
  const dismissed = (projectId: string, resourceId: string) =>
    !!storage.get("projectLinks", linkId(projectId, resourceId))?.dismissed;
  /** Links a platform resource to a project, with site checks on its domains. */
  function linkTo(
    r: Resource,
    project: ProjectRef,
    origin: ProjectLink["origin"],
  ) {
    const kind = resourceNames[r.type] ?? r.type;
    // Collected from now on, if no project was using it.
    if (!linkedProjects(storage, r.id).length)
      storage.put("resources", { ...r, nextDeploymentsAt: now() });
    linkResource(storage, r, project.id, origin);
    // Site checks on its own domains, or its platform address without any.
    const probed = new Set(
      projectResources(storage, project.id)
        .filter((x) => x.resource.adapter === "site")
        .map((x) => hostOf(x.resource.baseUrl)),
    );
    const usable = (r.platform?.domains ?? []).filter(
      (d) => !d.host.includes("*") && !badDomain.has(d.status ?? ""),
    );
    const custom = usable.filter((d) => d.kind === "custom");
    for (const d of (custom.length ? custom : usable).slice(
      0,
      probesPerResource,
    )) {
      if (probed.has(d.host)) continue;
      probed.add(d.host);
      operations.addProbe(
        r.ownerId,
        project.id,
        { url: `https://${d.host}/`, name: d.host },
        "discovered",
      );
    }
    operations.activity({
      ownerId: r.ownerId,
      projectId: project.id,
      kind: "resource.linked",
      title:
        origin === "discovered"
          ? `Found the ${kind} ${r.name} on ${platformNames[r.adapter] ?? r.adapter} and started monitoring it.`
          : `Linked the ${kind} ${r.name} on ${platformNames[r.adapter] ?? r.adapter}.`,
      refs: { resourceId: r.id },
    });
    changed(r);
  }
  const ownersPlatform = (owner: string) =>
    storage.all("resources", { ownerId: owner }).filter((c) => !!c.platform);
  /** Links what matches one project clearly; the rest wait as suggestions. */
  function place(owner: string) {
    const e = evidence(owner);
    for (const r of ownersPlatform(owner)) {
      if (linkedProjects(storage, r.id).length) continue;
      const { projects } = candidates(r, e);
      const open = projects.filter((p) => !dismissed(p.id, r.id));
      if (projects.length === 1 && open.length === 1)
        linkTo(r, open[0], "discovered");
    }
  }
  function placements(owner: string): ResourcePlacement[] {
    const e = evidence(owner);
    return ownersPlatform(owner)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((r) => {
        const linked = linkedProjects(storage, r.id);
        const repo = repoOf(r);
        const { projects, by } = candidates(r, e);
        const reason = linked.length
          ? undefined
          : projects.length > 1
            ? `More than one project ${by === "repository" ? `uses ${repo}` : "checks its domains"}: ${projects.map((p) => p.name).join(", ")}.`
            : projects.length === 1
              ? dismissed(projects[0].id, r.id)
                ? `Removed from ${projects[0].name}, so it isn't added back by itself.`
                : `Matches ${projects[0].name}; it's linked on the next refresh.`
              : repo
                ? `No project uses the repository ${repo}.`
                : "It names no repository, and no project checks one of its domains.";
        return {
          resourceId: r.id,
          connectionId: r.connectionId,
          type: r.type,
          name: r.name,
          ...(r.platform?.externalAccountName && {
            externalAccountName: r.platform.externalAccountName,
          }),
          ...(repo && { repository: repo }),
          hosts: hostsOf(r),
          projects: linked.flatMap((id) => {
            const p = ports.projects.get(owner, id);
            return p ? [{ id: p.id, name: p.name }] : [];
          }),
          ...(reason && { reason }),
        };
      });
  }
  /** The owner links a platform resource to a project themselves. */
  function link(owner: string, resourceId: string, input: unknown) {
    const { projectId } = linkSchema.parse(input);
    const r = storage.get("resources", resourceId);
    ensure(r && r.ownerId === owner && r.platform, "Resource not found", 404);
    const p = projectOf(ports.projects, owner, projectId);
    ensure(!p.workspace, "The Workspace has no production to operate", 409);
    ensure(!p.archived, "Restore this project first", 409);
    return storage.transaction(() => {
      const known = storage.get("projectLinks", linkId(projectId, r.id));
      ensure(
        !known || known.dismissed,
        "It's already linked to this project",
        409,
      );
      linkTo(r, p, "owner");
      return { resourceId: r.id };
    });
  }

  // The runner's work: what the owner waits on first.
  function seenIntake(key?: IntakeKey) {
    if (!key) return;
    const value = JSON.stringify(key);
    if (storage.get("meta", "runner:intake")?.value === value) return;
    storage.put("meta", { ...entity("runner:intake"), value });
  }
  const due = (value?: string) => !value || Date.parse(value) <= Date.now();
  const address = (c: Resource): ResourceAddress => ({
    resourceType: c.type,
    externalAccountId: c.platform!.externalAccountId,
    name: c.name,
    ...(c.platform!.tag && { tag: c.platform!.tag }),
    ...(c.platform!.productionBranch && {
      productionBranch: c.platform!.productionBranch,
    }),
  });
  function claim(b: RunnerClaim) {
    return storage.transaction(() => {
      seenIntake(b.intakeKey);
      const work: Job[] = [];
      // One request per connection at a time, oldest first: a disconnect waits
      // for a replacement the runner is still checking, and so on.
      const changing = new Set<string>();
      for (const r of storage.all("credentialRequests", { status: "queued" })) {
        if (changing.has(r.connectionId)) continue;
        changing.add(r.connectionId);
        if (work.length >= b.capacity) continue;
        if (r.leaseToken && !leaseExpired(r)) continue;
        const lease = grantLease();
        storage.put("credentialRequests", { ...r, ...lease });
        const base = {
          id: jobId("credential", r.id),
          leaseToken: lease.leaseToken,
          adapter: r.adapter,
          credential: r.connectionId,
        };
        work.push(
          r.action === "add"
            ? {
                ...base,
                operation: "connect",
                input: {
                  requestId: r.id,
                  credentialVersion: r.credentialVersion,
                  ...(r.sealed && { sealed: r.sealed }),
                },
              }
            : {
                ...base,
                operation: "disconnect",
                input: {
                  requestId: r.id,
                  credentialVersion: r.credentialVersion,
                },
              },
        );
      }
      const used = resourcesInUse(storage, ports.projects);
      const resources = platformResources().filter(
        (c) =>
          used.has(c.id) &&
          c.status !== "paused" &&
          !(c.leaseToken && !leaseExpired(c)),
      );
      // A build log the owner is waiting on.
      for (const c of resources) {
        if (work.length >= b.capacity) break;
        const wanted = c.logRequests?.[0];
        if (!wanted || c.status === "needs_sign_in") continue;
        const lease = grantLease();
        storage.put("resources", { ...c, ...lease });
        const known = data.deployments.get(c.id, wanted);
        work.push({
          id: jobId("resource", c.id),
          leaseToken: lease.leaseToken,
          adapter: c.adapter,
          operation: "build-log",
          credential: c.connectionId,
          input: {
            ...address(c),
            deploymentId: wanted,
            ...(known?.build && { build: known.build }),
          },
        });
      }
      for (const a of storage.all("connections")) {
        if (work.length >= b.capacity) break;
        if (!tokenAdapters.has(a.adapter)) continue;
        if (a.leaseToken && !leaseExpired(a)) continue;
        if (a.status === "connecting" || changing.has(a.id)) continue;
        if (!a.discoverRequestedAt && !due(a.nextCheckAt)) continue;
        const lease = grantLease();
        storage.put("connections", { ...a, ...lease });
        work.push({
          id: jobId("connection", a.id),
          leaseToken: lease.leaseToken,
          adapter: a.adapter,
          operation: "resources",
          credential: a.id,
          input: { credentialVersion: a.credentialVersion },
        });
      }
      for (const c of resources.sort((x, y) =>
        (x.nextDeploymentsAt ?? "").localeCompare(y.nextDeploymentsAt ?? ""),
      )) {
        if (work.length >= b.capacity) break;
        if (c.status === "needs_sign_in" || !due(c.nextDeploymentsAt)) continue;
        const current = storage.get("resources", c.id)!;
        if (current.leaseToken && !leaseExpired(current)) continue;
        const lease = grantLease();
        storage.put("resources", { ...current, ...lease });
        work.push({
          id: jobId("resource", c.id),
          leaseToken: lease.leaseToken,
          adapter: c.adapter,
          operation: "deployments",
          credential: c.connectionId,
          input: address(c),
        });
      }
      return work;
    });
  }
  function renewRequest(id: string, leaseToken: string) {
    return storage.transaction(() => {
      const r = storage.get("credentialRequests", id);
      if (!r) return { ok: true };
      requireLease(r, leaseToken, "Credential request");
      storage.put("credentialRequests", { ...r, ...renewLease() });
      return { ok: true };
    });
  }
  function renewConnection(id: string, leaseToken: string) {
    return storage.transaction(() => {
      const a = storage.get("connections", id);
      if (!a) return { ok: true };
      requireLease(a, leaseToken, "Connection");
      storage.put("connections", { ...a, ...renewLease() });
      return { ok: true };
    });
  }
  /** A token stored or forgotten in the runner. The sealed copy goes now. */
  function reportRequest(id: string, b: Leased<"connect" | "disconnect">) {
    return storage.transaction(() => {
      const r = storage.get("credentialRequests", id);
      if (!r) return { ok: true };
      requireLease(r, b.leaseToken, "Credential request");
      const { sealed: _sealed, ...rest } = r;
      storage.put("credentialRequests", {
        ...rest,
        ...releasedLease,
        status: b.ok ? "done" : "refused",
        ...(!b.ok && { error: clip(b.error ?? "Refused") }),
      });
      const a = storage.get("connections", r.connectionId);
      if (!a) return { ok: true };
      if (r.action === "remove") {
        if (b.ok) forgetConnection(a);
        return { ok: true };
      }
      if (a.credentialVersion !== r.credentialVersion) return { ok: true };
      if (b.ok) {
        const next = storage.put("connections", {
          ...a,
          status: "connected",
          accounts: b.accounts ?? a.accounts,
          lastError: undefined,
          errors: 0,
          // What the token can see is listed straight away.
          discoverRequestedAt: now(),
        });
        connectionChanged(next);
      } else if (a.status === "connecting") {
        // A first token that failed leaves nothing behind.
        storage.remove("connections", a.id);
        events.event("connections.updated", { id: a.id, status: "removed" });
      } else {
        // A replacement that failed leaves the old token, still in use.
        const next = storage.put("connections", {
          ...a,
          credentialVersion: a.credentialVersion - 1,
          lastError: clip(b.error),
        });
        connectionChanged(next);
      }
      return { ok: true };
    });
  }
  /** Moves a connection's resources with it when its token stops or starts working. */
  function blockResources(a: Connection, message?: string) {
    for (const c of platformResources(a.id)) {
      if (c.status === "paused") continue;
      if (message && c.status !== "needs_sign_in") {
        const next = storage.put("resources", {
          ...c,
          status: "needs_sign_in",
          lastError: message,
        });
        changed(next);
      } else if (!message && c.status === "needs_sign_in") {
        const next = storage.put("resources", {
          ...c,
          status: "connected",
          lastError: undefined,
          nextDeploymentsAt: now(),
        });
        changed(next);
      }
    }
  }
  function reportDiscovery(id: string, b: Leased<"resources">) {
    return storage.transaction(() => {
      const a = storage.get("connections", id);
      if (!a) return { ok: true };
      requireLease(a, b.leaseToken, "Connection");
      const at = now();
      const base: Connection = {
        ...a,
        ...releasedLease,
        checkedAt: at,
        discoverRequestedAt: undefined,
      };
      // About a token since replaced: look again with the new one.
      if (b.credentialVersion < a.credentialVersion) {
        storage.put("connections", { ...base, discoverRequestedAt: at });
        return { ok: true };
      }
      if (b.outcome !== "ok") {
        const signIn =
          b.outcome === "unauthorized" || b.outcome === "credential_missing";
        const errors = (a.errors ?? 0) + 1;
        const message = clip(
          b.message ??
            (signIn
              ? `${platformNames[a.adapter] ?? a.adapter} no longer accepts the token.`
              : "The platform couldn't be reached."),
        );
        const next = storage.put("connections", {
          ...base,
          status: signIn
            ? "needs_sign_in"
            : errors >= 2
              ? "failing"
              : a.status === "connecting"
                ? "connected"
                : a.status,
          errors,
          lastError: message,
          nextCheckAt: after(
            signIn
              ? discoverEvery
              : Math.min(maxBackoff, 60_000 * 2 ** Math.min(errors, 10)),
          ),
        });
        if (signIn) blockResources(next, message);
        connectionChanged(next);
        return { ok: true };
      }
      const next = storage.put("connections", {
        ...base,
        status: "connected",
        accounts: b.accounts,
        proven: b.proven,
        missing: b.missing,
        lastSuccessAt: at,
        lastError: undefined,
        errors: 0,
        nextCheckAt: after(discoverEvery),
      });
      const seen = new Set<string>();
      for (const found of b.resources) {
        const key = resourceKey(a.id, found);
        seen.add(key);
        const known = storage.get("resources", key);
        const repository =
          found.repository && /^(github|git)$/i.test(found.repository.provider)
            ? `${found.repository.owner}/${found.repository.name}`.toLowerCase()
            : undefined;
        storage.put("resources", {
          ...(known ?? {
            ...entity(key),
            ownerId: a.ownerId,
            connectionId: a.id,
            adapter: a.adapter,
            type: found.type,
            name: found.name,
            capabilities: ["deployments"],
            status:
              a.status === "needs_sign_in" ? "needs_sign_in" : "connected",
            checks: {},
          }),
          platform: {
            ...known?.platform,
            externalAccountId: found.externalAccountId,
            ...(found.externalAccountName && {
              externalAccountName: found.externalAccountName,
            }),
            tag: found.tag,
            repository,
            productionBranch:
              found.productionBranch ?? known?.platform?.productionBranch,
            // Once collected, its domains' statuses come from collecting.
            domains: known?.platform?.okAt
              ? known.platform.domains
              : found.domains,
            details: found.details,
            seenAt: at,
          },
        });
      }
      // Gone from the platform, where the listing was complete. One a project
      // still uses stays, so what was collected about it isn't lost unasked.
      for (const r of platformResources(a.id))
        if (
          !seen.has(r.id) &&
          b.complete.includes(areaOf[r.type]) &&
          !linkedProjects(storage, r.id).length
        )
          forgetResource(r);
      blockResources(next);
      place(a.ownerId);
      connectionChanged(next);
      return { ok: true };
    });
  }

  // A platform resource's deployments and build logs.
  /**
   * From everything stored, not only the latest report: a failure a later
   * collection couldn't see (builds refused, or older than it reads) stands
   * until a newer production deployment settles.
   */
  const productionCheck = (
    c: Resource,
    at: string,
  ): OperationsCheck | undefined => {
    const { settled, live } = data.deployments.production(c.id);
    const known: OperationsCheck = c.checks.production ?? {
      id: "production",
      label: "Production deployment",
      intervalMs: deploymentsEvery,
      state: "unknown",
    };
    if (!settled) return c.checks.production;
    const short = settled.commit?.slice(0, 7);
    if (settled.status === "failed") {
      return settleCheck(known, "degraded", at, {
        output: [
          `Latest production build failed${settled.stage ? ` (${settled.stage})` : ""}${short ? ` at ${short}` : ""}`,
          live ? "previous still live" : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }
    return settleCheck(known, "ok", at, {
      output: `Live${short ? `: ${short}` : ""}`,
    });
  };
  const domainChecks = (
    c: Resource,
    domains: PlatformDomain[],
    at: string,
  ): Record<string, OperationsCheck> => {
    const checks: Record<string, OperationsCheck> = {};
    for (const d of domains) {
      if (d.kind !== "custom" || !d.status) continue;
      const id = `domain:${d.host}`;
      const state = okDomain.has(d.status)
        ? ("ok" as const)
        : badDomain.has(d.status)
          ? ("degraded" as const)
          : undefined;
      // Pending and other passing states are shown, not alerted on.
      if (!state) continue;
      checks[id] = settleCheck(
        c.checks[id] ?? {
          id,
          label: d.host,
          intervalMs: deploymentsEvery,
          state: "unknown",
        },
        state,
        at,
        {
          output:
            state === "ok"
              ? d.status
              : [d.status, d.message].filter(Boolean).join(": "),
        },
      );
    }
    return checks;
  };
  const backoff = (errors: number) =>
    Math.min(maxBackoff, deploymentsEvery * 2 ** Math.max(0, errors - 1));
  function reportResource(
    resourceId: string,
    b: Report<"deployments" | "build-log">,
  ) {
    return storage.transaction(() => {
      const c = storage.get("resources", resourceId);
      if (!c?.platform) return { ok: true };
      requireLease(c, b.leaseToken, "Resource");
      const at = now();
      let next: Resource = { ...c, ...releasedLease };
      const signIn =
        b.outcome === "unauthorized" || b.outcome === "credential_missing";
      if (b.kind === "build-log") {
        next.logRequests = (c.logRequests ?? []).filter(
          (id) => id !== b.deploymentId,
        );
        if (!next.logRequests.length) next.logRequests = undefined;
        if (b.outcome === "ok")
          data.deployments.saveLog(c.id, b.deploymentId, at, {
            lines: b.lines ?? [],
            truncated: b.truncated,
            incomplete: b.incomplete,
          });
        else
          data.deployments.saveLog(c.id, b.deploymentId, at, {
            lines: [],
            error: b.message ?? "The platform didn't return a log.",
          });
      } else if (b.outcome === "ok") {
        const deployments = b.deployments ?? [];
        data.deployments.record(c.id, deployments);
        const domains = b.domains ?? c.platform.domains;
        const production = productionCheck(c, at);
        const checks: Record<string, OperationsCheck> = {
          ...(production && { production }),
          ...domainChecks(c, domains, at),
        };
        const active = deployments.some((d) => deploymentActive.has(d.status));
        next = {
          ...next,
          status: "connected",
          checks,
          lastSuccessAt: at,
          lastError: undefined,
          deployErrors: 0,
          platform: {
            ...c.platform,
            domains,
            ...(b.live && { live: b.live }),
            active,
            missing: b.missing,
            okAt: at,
            failedAt: undefined,
            error: undefined,
          },
          nextDeploymentsAt: after(
            active ? deploymentsActiveEvery : deploymentsEvery,
          ),
        };
        // A failed production build's log is fetched without being asked.
        const failed = deployments
          .filter((d) => d.environment === "production")
          .sort((x, y) => y.createdOn.localeCompare(x.createdOn))
          .find((d) => d.status !== "queued" && d.status !== "building");
        const log = failed && data.deployments.log(c.id, failed.id);
        if (
          failed?.status === "failed" &&
          failed.build &&
          (!log || log.error) &&
          !(next.logRequests ?? []).includes(failed.id)
        )
          next.logRequests = [...(next.logRequests ?? []), failed.id].slice(-5);
      } else {
        const errors = (c.deployErrors ?? 0) + 1;
        const message = clip(
          b.message ??
            (b.outcome === "not_found"
              ? `${c.name} wasn't found on ${platformNames[c.adapter] ?? c.adapter}.`
              : "The platform couldn't be reached."),
        );
        next = {
          ...next,
          status: signIn
            ? "needs_sign_in"
            : b.outcome === "not_found" || errors >= 2
              ? "failing"
              : c.status,
          lastError: message,
          deployErrors: errors,
          platform: { ...c.platform, failedAt: at, error: message },
          nextDeploymentsAt: after(backoff(errors)),
        };
        // The account's token as a whole may be the problem: look at once.
        if (signIn && c.connectionId) {
          const a = storage.get("connections", c.connectionId);
          if (a && !a.discoverRequestedAt)
            storage.put("connections", { ...a, discoverRequestedAt: at });
        }
      }
      storage.put("resources", next);
      operations.alerted(c, next);
      changed(next);
      return { ok: true };
    });
  }

  // What the owner and Workspace see.
  function deliveriesByCommit(projectId: string) {
    const map = new Map<string, { id: string; sessionId: string }>();
    for (const m of ports.projects.merged(projectId))
      map.set(m.revision.toLowerCase(), {
        id: m.deliveryId,
        sessionId: m.sessionId,
      });
    return map;
  }
  function deploymentViews(
    projectId: string,
    resources: Resource[],
    limit: number,
  ): DeploymentView[] {
    const ids = resources.map((c) => c.id);
    const names = new Map(resources.map((c) => [c.id, c.name]));
    const deliveries = deliveriesByCommit(projectId);
    const logged = data.deployments.logged(ids);
    return data.deployments
      .list(ids, limit)
      .map((d) => deploymentView(d, names, deliveries, logged));
  }
  function deploymentView(
    d: Deployment & { resourceId: string },
    names: Map<string, string>,
    deliveries: ReturnType<typeof deliveriesByCommit>,
    logged: Set<string>,
  ): DeploymentView {
    const delivery = d.commit && deliveries.get(d.commit.toLowerCase());
    return {
      ...d,
      resourceName: names.get(d.resourceId) ?? "",
      ...(delivery && d.environment === "production" && { delivery }),
      hasLog: logged.has(`${d.resourceId}:${d.id}`),
    };
  }
  function deployments(
    owner: string,
    projectId: string,
    input: { limit?: number | string; resourceId?: string } = {},
  ) {
    projectOf(ports.projects, owner, projectId);
    const limit = Math.max(1, Math.min(200, Number(input.limit) || 50));
    const resources = projectPlatform(projectId).filter(
      (c) => !input.resourceId || c.id === input.resourceId,
    );
    return {
      sources: resources.map((c) => ({
        resourceId: c.id,
        name: c.name,
        type: c.type,
        status: c.status,
        okAt: c.platform?.okAt,
        error: c.platform?.error ?? c.lastError,
        missing: c.platform?.missing,
        state: signalState(
          c,
          c.checks.production ?? {
            id: "production",
            label: "Production deployment",
            intervalMs: deploymentsEvery,
            state: "unknown",
            ...(c.platform?.okAt && { observedAt: c.platform.okAt }),
          },
        ),
      })),
      deployments: deploymentViews(projectId, resources, limit),
    };
  }
  /** One of a project's own platform resources, or nothing. */
  const projectResource = (
    owner: string,
    projectId: string,
    resourceId: string,
  ) => {
    projectOf(ports.projects, owner, projectId);
    const c = projectPlatform(projectId).find((r) => r.id === resourceId);
    ensure(c, "Resource not found", 404);
    return c;
  };
  function buildLog(
    owner: string,
    projectId: string,
    resourceId: string,
    deploymentId: string,
  ) {
    const c = projectResource(owner, projectId, resourceId);
    const d = data.deployments.get(c.id, deploymentId);
    ensure(d, "Deployment not found", 404);
    const log = data.deployments.log(c.id, deploymentId);
    return {
      untrusted: true,
      requested: (c.logRequests ?? []).includes(deploymentId),
      ...(log && { log }),
    };
  }
  function requestLog(
    owner: string,
    projectId: string,
    resourceId: string,
    deploymentId: string,
  ) {
    return storage.transaction(() => {
      const c = projectResource(owner, projectId, resourceId);
      ensure(
        data.deployments.get(c.id, deploymentId),
        "Deployment not found",
        404,
      );
      if (!(c.logRequests ?? []).includes(deploymentId))
        storage.put("resources", {
          ...c,
          logRequests: [...(c.logRequests ?? []), deploymentId].slice(-5),
        });
      changed(c);
      return { requested: true };
    });
  }
  function production(
    owner: string,
    projectId: string,
  ): ProductionSummary | undefined {
    projectOf(ports.projects, owner, projectId);
    const resources = projectResources(storage, projectId).map(
      (x) => x.resource,
    );
    const platformsOf = resources.filter((c) => !!c.platform);
    // Each resource's live deployment, however much history the others have.
    const names = new Map(platformsOf.map((c) => [c.id, c.name]));
    const deliveries = deliveriesByCommit(projectId);
    const logged = data.deployments.logged(platformsOf.map((c) => c.id));
    const rows = new Map<string, DomainRow>();
    const row = (host: string) => {
      const known = rows.get(host);
      if (known) return known;
      const fresh: DomainRow = {
        host,
        url: `https://${host}/`,
        servedBy: [],
        primary: false,
      };
      rows.set(host, fresh);
      return fresh;
    };
    const order = new Map<string, number>();
    const hosting: HostingRow[] = platformsOf.map((c) => {
      for (const d of c.platform!.domains) {
        if (d.host.includes("*")) continue;
        const target = row(d.host);
        target.servedBy.push({
          kind: c.type,
          name: c.name,
          resourceId: c.id,
        });
        if (d.status) target.status = d.status;
        if (d.message) target.problem = d.message;
        if (d.zone) target.zone = d.zone;
        order.set(
          d.host,
          Math.min(order.get(d.host) ?? 9, d.kind === "custom" ? 1 : 3),
        );
      }
      const found = data.deployments.live(c.id, c.platform!.live);
      const live =
        found &&
        deploymentView(
          { ...found, resourceId: c.id },
          names,
          deliveries,
          logged,
        );
      return {
        resourceId: c.id,
        platform: c.adapter,
        type: c.type,
        name: c.name,
        ...(c.platform!.externalAccountName && {
          account: c.platform!.externalAccountName,
        }),
        ...(c.platform!.repository && { repository: c.platform!.repository }),
        ...(c.platform!.productionBranch && {
          productionBranch: c.platform!.productionBranch,
        }),
        details: c.platform!.details ?? {},
        ...(live && { live }),
        ...(dashboardUrl({
          platform: c.adapter,
          type: c.type,
          externalAccountId: c.platform!.externalAccountId,
          name: c.name,
        }) && {
          dashboardUrl: dashboardUrl({
            platform: c.adapter,
            type: c.type,
            externalAccountId: c.platform!.externalAccountId,
            name: c.name,
          }),
        }),
      };
    });
    for (const c of resources) {
      if (c.platform) continue;
      const host = hostOf(c.baseUrl);
      if (!host) continue;
      const target = row(host);
      if (c.adapter === "ops-app") {
        target.servedBy.unshift({
          kind: "app",
          name: c.name,
          resourceId: c.id,
        });
        order.set(host, Math.min(order.get(host) ?? 9, 2));
      } else if (c.adapter === "site") {
        const reachable = c.checks.reachable;
        if (reachable) target.reachable = signalState(c, reachable);
        if (c.checks.tls)
          target.tls = {
            state: signalState(c, c.checks.tls),
            ...(c.checks.tls.output && { output: c.checks.tls.output }),
          };
        if (!target.servedBy.length)
          target.servedBy.push({
            kind: "site",
            name: c.name,
            resourceId: c.id,
          });
        order.set(host, Math.min(order.get(host) ?? 9, 4));
      }
    }
    if (!rows.size && !hosting.length) return undefined;
    const chosen = storage.get("meta", `primary-host:${projectId}`)?.value;
    const domains = [...rows.values()].sort(
      (a, b) =>
        (order.get(a.host) ?? 9) - (order.get(b.host) ?? 9) ||
        a.host.localeCompare(b.host),
    );
    // The owner's choice, else the first custom domain that's working.
    const primary =
      (chosen && rows.get(chosen)) ||
      domains.find(
        (d) => !badDomain.has(d.status ?? "") && d.servedBy.length,
      ) ||
      domains[0];
    if (primary) primary.primary = true;
    return {
      ...(primary && { primaryHost: primary.host }),
      domains: primary
        ? [primary, ...domains.filter((d) => d !== primary)]
        : domains,
      hosting,
    };
  }
  function setPrimaryHost(owner: string, projectId: string, input: unknown) {
    const { host } = primaryHostSchema.parse(input);
    const summary = production(owner, projectId);
    ensure(
      summary?.domains.some((d) => d.host === host),
      "That isn't one of this project's domains",
      400,
    );
    return storage.transaction(() => {
      storage.put("meta", {
        ...entity(`primary-host:${projectId}`),
        value: host,
      });
      events.event("operations.updated", { id: projectId }, projectId);
      return production(owner, projectId);
    });
  }
  return {
    connections,
    addConnection,
    credentialRequest,
    refresh,
    removeConnection,
    link,
    claim,
    renewRequest,
    renewConnection,
    reportRequest,
    reportDiscovery,
    reportResource,
    deployments,
    buildLog,
    requestLog,
    production,
    setPrimaryHost,
  };
}
