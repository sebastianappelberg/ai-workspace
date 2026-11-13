// Hosting platforms in the application: accounts the owner connected, what
// their tokens can see, which project each resource belongs to, and what's
// deployed where. The runner holds the tokens and makes the calls; a token
// reaches the application only sealed to the runner's intake key.
import { createHash } from "node:crypto";
import { z } from "zod";
import { Store, entity, now } from "./store.ts";
import { Domain, ensure, redact } from "./domain.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "./leases.ts";
import type { OperationsData } from "./operations-data.ts";
import type { ProjectOperations } from "./project-operations.ts";
import type {
  AccountWork,
  ConnectionWork,
  DiscoverWork,
  PlatformResourceReport,
  RunnerAccountRequestReport,
  RunnerClaim,
  RunnerDiscoveryReport,
  RunnerReport,
} from "./runner-protocol.ts";
import {
  operationsNotification,
  signalState,
  type Connection,
  type OperationsCheck,
} from "../shared/operations.ts";
import {
  deploymentActive,
  githubRepository,
  hostOf,
  platformNames,
  resourceNames,
  settleCheck,
  type AccountRequest,
  type Deployment,
  type DeploymentView,
  type DomainRow,
  type HostingRow,
  type PlatformArea,
  type PlatformDomain,
  type PlatformResource,
  type ProductionSummary,
  type ProviderAccount,
  type ProviderAccountView,
  type ResourcePlacement,
} from "../shared/platforms.ts";
import type { IntakeKey } from "../shared/seal.ts";
import type { Project } from "../shared/types.ts";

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
export const accountInputSchema = z
  .object({
    requestId: z.string().uuid(),
    platform: z.enum(["cloudflare"]),
    /** Replaces the token of an account already connected. */
    accountId: z.string().max(100).optional(),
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
  accountId: string,
  r: Pick<PlatformResourceReport, "type" | "externalAccountId" | "name">,
) =>
  `res-${createHash("sha256")
    .update(JSON.stringify([accountId, r.type, r.externalAccountId, r.name]))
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
  store: Store,
  domain: Domain,
  data: OperationsData,
  operations: ProjectOperations,
) {
  const accountChanged = (a: ProviderAccount) =>
    store.event("accounts.updated", { id: a.id, status: a.status });
  const connectionChanged = (c: Connection) =>
    store.event(
      "operations.updated",
      { id: c.id, status: c.status },
      c.projectId,
    );
  const accountView = ({
    leaseToken: _l,
    leaseExpiresAt: _e,
    errors: _r,
    nextCheckAt: _n,
    discoverRequestedAt,
    ...a
  }: ProviderAccount): ProviderAccountView => ({
    ...a,
    refreshing: !!discoverRequestedAt,
  });
  const requestView = ({
    leaseToken: _l,
    leaseExpiresAt: _e,
    sealed: _s,
    ...r
  }: AccountRequest) => r;
  const ownedAccount = (owner: string, id: string) => {
    const a = store.get("providerAccounts", id);
    ensure(a && a.ownerId === owner, "Account not found", 404);
    return a;
  };
  const intake = (): IntakeKey | undefined => {
    const value = store.get("meta", "runner:intake")?.value;
    return value ? JSON.parse(value) : undefined;
  };
  const platformConnections = (filter: { projectId?: string } = {}) =>
    store.all("connections", filter).filter((c) => !!c.platform);
  const projectsOf = (owner: string) =>
    store
      .list("projects", { ownerId: owner, limit: 500 })
      .filter((p) => !p.scope && !p.archivedAt);

  // Accounts.
  function accounts(owner: string) {
    const list = store
      .all("providerAccounts", { ownerId: owner })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      /** Whether the runner has said where to seal tokens. */
      intakeKey: intake(),
      templates: { cloudflare: templateUrl("cloudflare")! },
      accounts: list.map(accountView),
      requests: store
        .list("accountRequests", { ownerId: owner, newest: true, limit: 5 })
        .map(requestView),
      resources: placements(owner),
    };
  }
  function addAccount(owner: string, input: unknown) {
    const b = accountInputSchema.parse(input);
    return store.transaction(() => {
      const known = store.get("accountRequests", b.requestId);
      if (known) {
        ensure(known.ownerId === owner, "Request not found", 404);
        return requestView(known);
      }
      ensure(
        intake(),
        "The operations runner hasn't reported in yet, so there's nowhere safe to send a token. Check that it's running, then try again.",
        409,
      );
      const existing = b.accountId
        ? ownedAccount(owner, b.accountId)
        : undefined;
      // One change per account at a time, so versions stay in step with the
      // runner's vault and a refused replacement restores the token in use.
      const pending = existing && pendingRequests(existing.id);
      ensure(
        !pending?.some((r) => r.action === "remove"),
        "This account is being disconnected.",
        409,
      );
      ensure(
        !pending?.length,
        "The runner is still checking this account's last token. Wait for it to finish, then try again.",
        409,
      );
      const credentialVersion = (existing?.credentialVersion ?? 0) + 1;
      const account = store.put("providerAccounts", {
        ...(existing ?? {
          ...entity(),
          ownerId: owner,
          platform: b.platform,
          name: b.name || platformNames[b.platform] || b.platform,
          status: "connecting" as const,
          accounts: [],
          proven: [],
          missing: [],
        }),
        ...(b.name && { name: b.name }),
        credentialVersion,
      });
      const r = store.put("accountRequests", {
        ...entity(b.requestId),
        ownerId: owner,
        accountId: account.id,
        platform: account.platform,
        action: "add",
        status: "queued",
        sealed: b.sealed,
        credentialVersion,
      });
      accountChanged(account);
      return requestView(r);
    });
  }
  function accountRequest(owner: string, id: string) {
    const r = store.get("accountRequests", id);
    ensure(r && r.ownerId === owner, "Request not found", 404);
    return requestView(r);
  }
  function refresh(owner: string, id: string) {
    return store.transaction(() => {
      const a = store.put("providerAccounts", {
        ...ownedAccount(owner, id),
        discoverRequestedAt: now(),
      });
      accountChanged(a);
      return accountView(a);
    });
  }
  /** An account's token changes still to run, oldest first. */
  const pendingRequests = (accountId: string) =>
    store
      .all("accountRequests", { status: "queued" })
      .filter((r) => r.accountId === accountId);
  /** Forgets the token in the runner, then the account and what it found. */
  function removeAccount(owner: string, id: string) {
    return store.transaction(() => {
      const a = ownedAccount(owner, id);
      const pending = pendingRequests(a.id);
      const removing = pending.find((r) => r.action === "remove");
      if (removing) return requestView(removing);
      // A token the runner hasn't started on is dropped; one it's checking
      // finishes first, because the runner takes an account's work in order.
      for (const r of pending)
        if (!r.leaseToken || leaseExpired(r)) {
          const { sealed: _sealed, ...rest } = r;
          store.put("accountRequests", {
            ...rest,
            ...releasedLease,
            status: "refused",
            error: "Disconnected before the runner checked it.",
          });
        }
      const r = store.put("accountRequests", {
        ...entity(),
        ownerId: owner,
        accountId: a.id,
        platform: a.platform,
        action: "remove",
        status: "queued",
        credentialVersion: a.credentialVersion,
      });
      return requestView(r);
    });
  }
  function forgetAccount(a: ProviderAccount) {
    for (const c of platformConnections().filter((c) => c.accountId === a.id)) {
      store.remove("connections", c.id);
      data.forget(c.id);
      connectionChanged(c);
    }
    for (const r of store
      .all("platformResources", { ownerId: a.ownerId })
      .filter((r) => r.accountId === a.id))
      store.remove("platformResources", r.id);
    store.remove("providerAccounts", a.id);
    store.event("accounts.updated", { id: a.id, status: "removed" });
  }

  // Which project a resource belongs to.
  const repoOf = (r: Pick<PlatformResource, "repository">) =>
    r.repository && /^(github|git)$/i.test(r.repository.provider)
      ? `${r.repository.owner}/${r.repository.name}`.toLowerCase()
      : undefined;
  const hostsOf = (r: Pick<PlatformResource, "domains">) =>
    r.domains.map((d) => d.host).filter((h) => !h.includes("*"));
  function evidence(owner: string) {
    const projects = projectsOf(owner);
    const byRepo = new Map<string, Project[]>(),
      byHost = new Map<string, Project[]>();
    for (const p of projects)
      for (const repo of p.repositories) {
        const name = githubRepository(repo.remote);
        if (name) byRepo.set(name, [...(byRepo.get(name) ?? []), p]);
      }
    const ids = new Set(projects.map((p) => p.id));
    for (const c of store.all("connections", { ownerId: owner })) {
      // Only addresses the owner or an agent gave, never ones found here.
      if (c.origin === "discovered" || c.platform || !ids.has(c.projectId))
        continue;
      const host = hostOf(c.baseUrl);
      const p = projects.find((p) => p.id === c.projectId);
      if (!host || !p) continue;
      const known = byHost.get(host) ?? [];
      if (!known.includes(p)) byHost.set(host, [...known, p]);
    }
    return { projects, byRepo, byHost };
  }
  /** Who a resource matches, strongest evidence first. */
  function candidates(
    r: PlatformResource,
    e: ReturnType<typeof evidence>,
  ): { projects: Project[]; by: "repository" | "domain" | "none" } {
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
    !!store.get("opsDismissals", `${projectId}:${resourceId}`);
  /** Connects a resource to a project, with site checks on its domains. */
  function connect(
    r: PlatformResource,
    project: Project,
    origin: Connection["origin"],
  ) {
    const kind = resourceNames[r.type] ?? r.type;
    const c = store.put("connections", {
      ...entity(),
      ownerId: r.ownerId,
      projectId: project.id,
      name: r.name,
      provider: r.platform,
      resourceType: r.type,
      resourceId: r.name,
      accountId: r.accountId,
      origin,
      capabilities: ["deployments"],
      status: "connected",
      checks: {},
      platform: {
        resourceId: r.id,
        externalAccountId: r.externalAccountId,
        name: r.name,
        ...(r.tag && { tag: r.tag }),
        ...(r.productionBranch && { productionBranch: r.productionBranch }),
        ...(repoOf(r) && { repository: repoOf(r) }),
        domains: r.domains,
      },
      nextDeploymentsAt: now(),
    });
    // Site checks on its own domains, or its platform address without any.
    const probed = new Set(
      store
        .all("connections", { projectId: project.id })
        .filter((p) => p.provider === "probe")
        .map((p) => hostOf(p.baseUrl)),
    );
    const usable = r.domains.filter(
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
      kind: "connection.discovered",
      title:
        origin === "discovered"
          ? `Found the ${kind} ${r.name} on ${platformNames[r.platform] ?? r.platform} and started monitoring it.`
          : `Linked the ${kind} ${r.name} on ${platformNames[r.platform] ?? r.platform}.`,
      refs: { connectionId: c.id },
    });
    connectionChanged(c);
    return c;
  }
  /** Connects what matches one project clearly; the rest wait as suggestions. */
  function place(owner: string) {
    const e = evidence(owner);
    const connected = new Set(
      platformConnections().map((c) => c.platform!.resourceId),
    );
    for (const r of store.all("platformResources", { ownerId: owner })) {
      if (connected.has(r.id)) continue;
      const { projects } = candidates(r, e);
      const open = projects.filter((p) => !dismissed(p.id, r.id));
      if (projects.length === 1 && open.length === 1)
        connect(r, open[0], "discovered");
    }
  }
  function placements(owner: string): ResourcePlacement[] {
    const e = evidence(owner);
    const byResource = new Map<string, Connection[]>();
    for (const c of platformConnections())
      if (c.ownerId === owner)
        byResource.set(c.platform!.resourceId, [
          ...(byResource.get(c.platform!.resourceId) ?? []),
          c,
        ]);
    return store
      .all("platformResources", { ownerId: owner })
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((r) => {
        const linked = byResource.get(r.id) ?? [];
        const repo = repoOf(r);
        const { projects, by } = candidates(r, e);
        const reason = linked.length
          ? undefined
          : projects.length > 1
            ? `More than one project ${by === "repository" ? `uses ${repo}` : "checks its domains"}: ${projects.map((p) => p.name).join(", ")}.`
            : projects.length === 1
              ? dismissed(projects[0].id, r.id)
                ? `Removed from ${projects[0].name}, so it isn't added back by itself.`
                : `Matches ${projects[0].name}; it connects on the next refresh.`
              : repo
                ? `No project uses the repository ${repo}.`
                : "It names no repository, and no project checks one of its domains.";
        return {
          resourceId: r.id,
          accountId: r.accountId,
          type: r.type,
          name: r.name,
          ...(r.externalAccountName && {
            externalAccountName: r.externalAccountName,
          }),
          ...(repo && { repository: repo }),
          hosts: hostsOf(r),
          projects: linked.flatMap((c) => {
            const p = store.get("projects", c.projectId);
            return p ? [{ id: p.id, name: p.name, connectionId: c.id }] : [];
          }),
          ...(reason && { reason }),
        };
      });
  }
  /** The owner places a resource in a project themselves. */
  function link(owner: string, resourceId: string, input: unknown) {
    const { projectId } = linkSchema.parse(input);
    const r = store.get("platformResources", resourceId);
    ensure(r && r.ownerId === owner, "Resource not found", 404);
    const p = domain.project(projectId, owner);
    ensure(!p.scope, "The Workspace has no production to operate", 409);
    ensure(!p.archivedAt, "Restore this project first", 409);
    return store.transaction(() => {
      ensure(
        !platformConnections({ projectId }).some(
          (c) => c.platform!.resourceId === r.id,
        ),
        "It's already connected to this project",
        409,
      );
      store.remove("opsDismissals", `${projectId}:${r.id}`);
      return { connectionId: connect(r, p, "owner").id };
    });
  }

  // The runner's work: what the owner waits on first.
  function seenIntake(key?: IntakeKey) {
    if (!key) return;
    const value = JSON.stringify(key);
    if (store.get("meta", "runner:intake")?.value === value) return;
    store.put("meta", { ...entity("runner:intake"), value });
  }
  const due = (value?: string) => !value || Date.parse(value) <= Date.now();
  const address = (c: Connection) => ({
    platform: c.provider,
    accountId: c.accountId!,
    resourceType: c.resourceType!,
    externalAccountId: c.platform!.externalAccountId,
    name: c.platform!.name,
    ...(c.platform!.tag && { tag: c.platform!.tag }),
    ...(c.platform!.productionBranch && {
      productionBranch: c.platform!.productionBranch,
    }),
  });
  function claim(b: RunnerClaim) {
    return store.transaction(() => {
      seenIntake(b.intakeKey);
      const work: (AccountWork | DiscoverWork | ConnectionWork)[] = [];
      // One request per account at a time, oldest first: a disconnect waits
      // for a replacement the runner is still checking, and so on.
      const changing = new Set<string>();
      for (const r of store.all("accountRequests", { status: "queued" })) {
        if (changing.has(r.accountId)) continue;
        changing.add(r.accountId);
        if (work.length >= b.capacity) continue;
        if (r.leaseToken && !leaseExpired(r)) continue;
        const lease = grantLease();
        store.put("accountRequests", { ...r, ...lease });
        work.push({
          kind: "account",
          requestId: r.id,
          leaseToken: lease.leaseToken,
          accountId: r.accountId,
          platform: r.platform,
          action: r.action,
          credentialVersion: r.credentialVersion,
          ...(r.sealed && { sealed: r.sealed }),
        });
      }
      const archived = new Set(
        store.list("projects", { archived: true, limit: 500 }).map((p) => p.id),
      );
      const connections = platformConnections().filter(
        (c) =>
          !archived.has(c.projectId) &&
          c.status !== "paused" &&
          !(c.leaseToken && !leaseExpired(c)),
      );
      // A build log the owner is waiting on.
      for (const c of connections) {
        if (work.length >= b.capacity) break;
        const wanted = c.logRequests?.[0];
        if (!wanted || c.status === "needs_sign_in") continue;
        const lease = grantLease();
        store.put("connections", { ...c, ...lease });
        const known = data.deployments.get(c.id, wanted);
        work.push({
          kind: "build-log",
          connectionId: c.id,
          leaseToken: lease.leaseToken,
          deploymentId: wanted,
          ...(known?.build && { build: known.build }),
          ...address(c),
        });
      }
      for (const a of store.all("providerAccounts")) {
        if (work.length >= b.capacity) break;
        if (a.leaseToken && !leaseExpired(a)) continue;
        if (a.status === "connecting" || changing.has(a.id)) continue;
        if (!a.discoverRequestedAt && !due(a.nextCheckAt)) continue;
        const lease = grantLease();
        store.put("providerAccounts", { ...a, ...lease });
        work.push({
          kind: "discover",
          accountId: a.id,
          leaseToken: lease.leaseToken,
          platform: a.platform,
          credentialVersion: a.credentialVersion,
        });
      }
      for (const c of connections.sort((x, y) =>
        (x.nextDeploymentsAt ?? "").localeCompare(y.nextDeploymentsAt ?? ""),
      )) {
        if (work.length >= b.capacity) break;
        if (c.status === "needs_sign_in" || !due(c.nextDeploymentsAt)) continue;
        const current = store.get("connections", c.id)!;
        if (current.leaseToken && !leaseExpired(current)) continue;
        const lease = grantLease();
        store.put("connections", { ...current, ...lease });
        work.push({
          kind: "deployments",
          connectionId: c.id,
          leaseToken: lease.leaseToken,
          ...address(c),
        });
      }
      return work;
    });
  }
  function renewRequest(id: string, leaseToken: string) {
    return store.transaction(() => {
      const r = store.get("accountRequests", id);
      if (!r) return { ok: true };
      requireLease(r, leaseToken, "Account request");
      store.put("accountRequests", { ...r, ...renewLease() });
      return { ok: true };
    });
  }
  function renewAccount(id: string, leaseToken: string) {
    return store.transaction(() => {
      const a = store.get("providerAccounts", id);
      if (!a) return { ok: true };
      requireLease(a, leaseToken, "Account");
      store.put("providerAccounts", { ...a, ...renewLease() });
      return { ok: true };
    });
  }
  /** A token stored or forgotten in the runner. The sealed copy goes now. */
  function reportRequest(id: string, b: RunnerAccountRequestReport) {
    return store.transaction(() => {
      const r = store.get("accountRequests", id);
      if (!r) return { ok: true };
      requireLease(r, b.leaseToken, "Account request");
      const { sealed: _sealed, ...rest } = r;
      store.put("accountRequests", {
        ...rest,
        ...releasedLease,
        status: b.ok ? "done" : "refused",
        ...(!b.ok && { error: clip(b.error ?? "Refused") }),
      });
      const a = store.get("providerAccounts", r.accountId);
      if (!a) return { ok: true };
      if (r.action === "remove") {
        if (b.ok) forgetAccount(a);
        return { ok: true };
      }
      if (a.credentialVersion !== r.credentialVersion) return { ok: true };
      if (b.ok) {
        const next = store.put("providerAccounts", {
          ...a,
          status: "connected",
          accounts: b.accounts ?? a.accounts,
          lastError: undefined,
          errors: 0,
          // What the token can see is listed straight away.
          discoverRequestedAt: now(),
        });
        accountChanged(next);
      } else if (a.status === "connecting") {
        // A first token that failed leaves nothing behind.
        store.remove("providerAccounts", a.id);
        store.event("accounts.updated", { id: a.id, status: "removed" });
      } else {
        // A replacement that failed leaves the old token, still in use.
        const next = store.put("providerAccounts", {
          ...a,
          credentialVersion: a.credentialVersion - 1,
          lastError: clip(b.error),
        });
        accountChanged(next);
      }
      return { ok: true };
    });
  }
  /** Moves an account's resources with it when its token stops or starts working. */
  function blockConnections(a: ProviderAccount, message?: string) {
    for (const c of platformConnections().filter((c) => c.accountId === a.id)) {
      if (c.status === "paused") continue;
      if (message && c.status !== "needs_sign_in") {
        const next = store.put("connections", {
          ...c,
          status: "needs_sign_in",
          lastError: message,
        });
        connectionChanged(next);
      } else if (!message && c.status === "needs_sign_in") {
        const next = store.put("connections", {
          ...c,
          status: "connected",
          lastError: undefined,
          nextDeploymentsAt: now(),
        });
        connectionChanged(next);
      }
    }
  }
  function reportDiscovery(id: string, b: RunnerDiscoveryReport) {
    return store.transaction(() => {
      const a = store.get("providerAccounts", id);
      if (!a) return { ok: true };
      requireLease(a, b.leaseToken, "Account");
      const at = now();
      const base: ProviderAccount = {
        ...a,
        ...releasedLease,
        checkedAt: at,
        discoverRequestedAt: undefined,
      };
      // About a token since replaced: look again with the new one.
      if (b.credentialVersion < a.credentialVersion) {
        store.put("providerAccounts", { ...base, discoverRequestedAt: at });
        return { ok: true };
      }
      if (b.outcome !== "ok") {
        const signIn =
          b.outcome === "unauthorized" || b.outcome === "credential_missing";
        const errors = (a.errors ?? 0) + 1;
        const message = clip(
          b.message ??
            (signIn
              ? `${platformNames[a.platform] ?? a.platform} no longer accepts the token.`
              : "The platform couldn't be reached."),
        );
        const next = store.put("providerAccounts", {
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
        if (signIn) blockConnections(next, message);
        accountChanged(next);
        return { ok: true };
      }
      const next = store.put("providerAccounts", {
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
        const known = store.get("platformResources", key);
        store.put("platformResources", {
          ...(known ?? entity(key)),
          ownerId: a.ownerId,
          accountId: a.id,
          platform: a.platform,
          type: found.type,
          externalAccountId: found.externalAccountId,
          ...(found.externalAccountName && {
            externalAccountName: found.externalAccountName,
          }),
          name: found.name,
          tag: found.tag,
          repository: found.repository,
          productionBranch: found.productionBranch,
          domains: found.domains,
          details: found.details,
          seenAt: at,
        });
      }
      // Gone from the platform, where the listing was complete.
      for (const r of store
        .all("platformResources", { ownerId: a.ownerId })
        .filter((r) => r.accountId === a.id))
        if (!seen.has(r.id) && b.complete.includes(areaOf[r.type]))
          store.remove("platformResources", r.id);
      // What connections follow may have been renamed, rebuilt or retagged.
      for (const c of platformConnections().filter(
        (c) => c.accountId === a.id,
      )) {
        const r = store.get("platformResources", c.platform!.resourceId);
        if (!r) continue;
        const repository = repoOf(r);
        if (
          c.platform!.tag !== r.tag ||
          c.platform!.repository !== repository ||
          (r.productionBranch &&
            c.platform!.productionBranch !== r.productionBranch)
        )
          store.put("connections", {
            ...c,
            platform: {
              ...c.platform!,
              tag: r.tag,
              repository,
              productionBranch:
                r.productionBranch ?? c.platform!.productionBranch,
            },
          });
      }
      blockConnections(next);
      place(a.ownerId);
      accountChanged(next);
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
    c: Connection,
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
    c: Connection,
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
  function reportConnection(
    connectionId: string,
    b: Extract<RunnerReport, { kind: "deployments" | "build-log" }>,
  ) {
    return store.transaction(() => {
      const c = store.get("connections", connectionId);
      if (!c?.platform) return { ok: true };
      requireLease(c, b.leaseToken, "Connection");
      const at = now();
      let next: Connection = { ...c, ...releasedLease };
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
              ? `${c.name} wasn't found on ${platformNames[c.provider] ?? c.provider}.`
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
        if (signIn && c.accountId) {
          const a = store.get("providerAccounts", c.accountId);
          if (a && !a.discoverRequestedAt)
            store.put("providerAccounts", { ...a, discoverRequestedAt: at });
        }
      }
      store.put("connections", next);
      for (const notice of operationsNotification(c, next)) {
        const check = next.checks[notice.key];
        operations.activity({
          ownerId: next.ownerId,
          projectId: next.projectId,
          kind:
            notice.key === "production"
              ? check?.state === "ok"
                ? "deployment.recovered"
                : "deployment.failed"
              : notice.key.startsWith("domain:")
                ? check?.state === "ok"
                  ? "domain.recovered"
                  : "domain.problem"
                : "connection.blocked",
          title: notice.body,
          refs: { connectionId: next.id, ...(check && { checkId: check.id }) },
        });
      }
      connectionChanged(next);
      return { ok: true };
    });
  }

  // What the owner and Workspace see.
  function deliveriesByCommit(projectId: string) {
    const map = new Map<string, { id: string; sessionId: string }>();
    for (const d of store.list("deliveries", { projectId, limit: 500 }))
      if (d.status === "merged" && d.squash?.revision)
        map.set(d.squash.revision.toLowerCase(), {
          id: d.id,
          sessionId: d.sessionId,
        });
    return map;
  }
  function deploymentViews(
    projectId: string,
    connections: Connection[],
    limit: number,
  ): DeploymentView[] {
    const ids = connections.map((c) => c.id);
    const names = new Map(connections.map((c) => [c.id, c.name]));
    const deliveries = deliveriesByCommit(projectId);
    const logged = data.deployments.logged(ids);
    return data.deployments
      .list(ids, limit)
      .map((d) => deploymentView(d, names, deliveries, logged));
  }
  function deploymentView(
    d: Deployment & { connectionId: string },
    names: Map<string, string>,
    deliveries: ReturnType<typeof deliveriesByCommit>,
    logged: Set<string>,
  ): DeploymentView {
    const delivery = d.commit && deliveries.get(d.commit.toLowerCase());
    return {
      ...d,
      connectionName: names.get(d.connectionId) ?? "",
      ...(delivery && d.environment === "production" && { delivery }),
      hasLog: logged.has(`${d.connectionId}:${d.id}`),
    };
  }
  function deployments(
    owner: string,
    projectId: string,
    input: { limit?: number | string; connectionId?: string } = {},
  ) {
    domain.project(projectId, owner);
    const limit = Math.max(1, Math.min(200, Number(input.limit) || 50));
    const connections = platformConnections({ projectId }).filter(
      (c) => !input.connectionId || c.id === input.connectionId,
    );
    return {
      sources: connections.map((c) => ({
        connectionId: c.id,
        name: c.name,
        type: c.resourceType,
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
      deployments: deploymentViews(projectId, connections, limit),
    };
  }
  const projectConnection = (
    owner: string,
    projectId: string,
    connectionId: string,
  ) => {
    domain.project(projectId, owner);
    const c = store.get("connections", connectionId);
    ensure(
      c && c.projectId === projectId && c.platform,
      "Connection not found",
      404,
    );
    return c;
  };
  function buildLog(
    owner: string,
    projectId: string,
    connectionId: string,
    deploymentId: string,
  ) {
    const c = projectConnection(owner, projectId, connectionId);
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
    connectionId: string,
    deploymentId: string,
  ) {
    return store.transaction(() => {
      const c = projectConnection(owner, projectId, connectionId);
      ensure(
        data.deployments.get(c.id, deploymentId),
        "Deployment not found",
        404,
      );
      if (!(c.logRequests ?? []).includes(deploymentId))
        store.put("connections", {
          ...c,
          logRequests: [...(c.logRequests ?? []), deploymentId].slice(-5),
        });
      connectionChanged(c);
      return { requested: true };
    });
  }
  function production(
    owner: string,
    projectId: string,
  ): ProductionSummary | undefined {
    domain.project(projectId, owner);
    const connections = store.all("connections", { projectId });
    const platformsOf = connections.filter((c) => !!c.platform);
    // Each connection's live deployment, however much history the others have.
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
      const r = store.get("platformResources", c.platform!.resourceId);
      for (const d of c.platform!.domains) {
        if (d.host.includes("*")) continue;
        const target = row(d.host);
        target.servedBy.push({
          kind: c.resourceType ?? c.provider,
          name: c.name,
          connectionId: c.id,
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
          { ...found, connectionId: c.id },
          names,
          deliveries,
          logged,
        );
      return {
        connectionId: c.id,
        platform: c.provider,
        type: c.resourceType ?? "",
        name: c.name,
        ...(r?.externalAccountName && { account: r.externalAccountName }),
        ...(c.platform!.repository && { repository: c.platform!.repository }),
        ...(c.platform!.productionBranch && {
          productionBranch: c.platform!.productionBranch,
        }),
        details: r?.details ?? {},
        ...(live && { live }),
        ...(dashboardUrl({
          platform: c.provider,
          type: c.resourceType ?? "",
          externalAccountId: c.platform!.externalAccountId,
          name: c.platform!.name,
        }) && {
          dashboardUrl: dashboardUrl({
            platform: c.provider,
            type: c.resourceType ?? "",
            externalAccountId: c.platform!.externalAccountId,
            name: c.platform!.name,
          }),
        }),
      };
    });
    for (const c of connections) {
      if (c.platform) continue;
      const host = hostOf(c.baseUrl);
      if (!host) continue;
      const target = row(host);
      if (c.provider === "ops-contract") {
        target.servedBy.unshift({
          kind: "app",
          name: c.name,
          connectionId: c.id,
        });
        order.set(host, Math.min(order.get(host) ?? 9, 2));
      } else if (c.provider === "probe") {
        const reachable = c.checks.reachable;
        if (reachable) target.reachable = signalState(c, reachable);
        if (c.checks.tls)
          target.tls = {
            state: signalState(c, c.checks.tls),
            ...(c.checks.tls.output && { output: c.checks.tls.output }),
          };
        if (!target.servedBy.length)
          target.servedBy.push({
            kind: "probe",
            name: c.name,
            connectionId: c.id,
          });
        order.set(host, Math.min(order.get(host) ?? 9, 4));
      }
    }
    if (!rows.size && !hosting.length) return undefined;
    const chosen = store.get("meta", `primary-host:${projectId}`)?.value;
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
    return store.transaction(() => {
      store.put("meta", {
        ...entity(`primary-host:${projectId}`),
        value: host,
      });
      store.event("operations.updated", { id: projectId }, projectId);
      return production(owner, projectId);
    });
  }
  return {
    accounts,
    addAccount,
    accountRequest,
    refresh,
    removeAccount,
    link,
    claim,
    renewRequest,
    renewAccount,
    reportRequest,
    reportDiscovery,
    reportConnection,
    deployments,
    buildLog,
    requestLog,
    production,
    setPrimaryHost,
  };
}
