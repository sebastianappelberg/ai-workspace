// Access grants: what the owner signed with a passkey that work may use on a
// connection, and which writes run without asking each time. The module
// keeps the grants and checks them before making a job; the runner checks
// the signature, and what's left of it, on every job that runs under one, so
// it's the runner that decides. Creating or widening a grant takes the
// owner's passkey; narrowing or revoking one takes only the owner's session,
// and the runner is told by a job so it applies it too.
import { z } from "zod";
import { DomainError, ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import {
  accessCovers,
  accessGrantView,
  accessMaxMs,
  accessRequestView,
  accessResourcesMax,
  accessResourcesNone,
  accessResourcesTooMany,
  normalScope,
  scopeWithin,
  type AccessAsk,
  type AccessGrant,
  type AccessPrincipal,
  type AccessRequest,
  type AccessScope,
} from "../../contract/access.ts";
import { proposalLifetimeMs } from "../../contract/approvals.ts";
import type { HostOrigin } from "../../contract/records.ts";
import {
  passkeyAssertionSchema,
  type JobAccess,
  type JobOf,
} from "../../contract/runner-protocol.ts";
import type { Connection } from "../../contract/connections.ts";
import {
  automaticProblem,
  destinationOf,
  type OperationSpec,
  type Resource,
} from "../../contract/operations.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "../leases.ts";
import { entity, now, type Ports } from "./ports.ts";
import { jobId, type Leased } from "./job-types.ts";
import type { OperationsData } from "./data.ts";
import { describe } from "../../integrations/index.ts";
import { credentialOf } from "./links.ts";

const opId = z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,63}$/);
const ops = z.array(opId).max(200);
const ids = z.array(z.string().min(1).max(100)).max(200);
export const accessScopeSchema = z
  .object({
    resources: z.union([
      z.literal("*"),
      z
        .array(
          z
            .object({
              id: z.string().min(1).max(100),
              address: z.string().max(500).optional(),
            })
            .strict(),
        )
        .min(1, accessResourcesNone)
        .max(accessResourcesMax, accessResourcesTooMany),
    ]),
    reads: z.union([z.literal("*"), ops]),
    writes: ops,
    autoApprove: ops,
    to: z
      .object({
        projects: z.union([z.literal("*"), ids]),
        automations: ids,
      })
      .strict(),
  })
  .strict();
export const accessGrantSchema = z
  .object({
    id: z.string().uuid(),
    scope: accessScopeSchema,
    expiresAt: z
      .string()
      .max(40)
      .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid expiry"),
    assertion: passkeyAssertionSchema,
    /** An active grant this one renews or widens: revoked once it's verified. */
    replaces: z.string().uuid().optional(),
    /** The request from work this answers. */
    request: z.string().uuid().optional(),
  })
  .strict();
/**
 * What work may ask for on a connection: some of its resources (all, by
 * default), reads, writes, and which writes run without asking. It's always
 * for the work that asks, and the owner may change it before signing.
 */
export const accessRequestSchema = z
  .object({
    connectionId: z.string().min(1).max(100),
    resourceIds: z
      .array(z.string().min(1).max(100))
      .min(1, accessResourcesNone)
      .max(50)
      .optional(),
    reads: z.union([z.literal("*"), ops]).default([]),
    writes: ops.default([]),
    autoApprove: ops.default([]),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export const accessNarrowSchema = z
  .object({ scope: accessScopeSchema })
  .strict();
const clip = (value: string, max = 500) => redact(value).slice(0, max);
/** The credential a connection's jobs run with: what a grant is bound to. */
export { credentialOf };
export { automaticProblem };

export type ConnectionAccess = ReturnType<typeof createConnectionAccess>;
export function createConnectionAccess(ports: Ports, data: OperationsData) {
  const { storage, events, projects, authority } = ports;
  const changed = (g: AccessGrant) =>
    events.event("access.updated", { id: g.id, status: g.status });
  const owned = (owner: string, id: string) => {
    const g = storage.get("accessGrants", id);
    ensure(g && g.ownerId === owner, "Access not found", 404);
    return expire(g);
  };
  /** A grant past its expiry covers nothing; the runner refuses it anyway. */
  function expire(g: AccessGrant): AccessGrant {
    if (g.status !== "active" || Date.parse(g.expiresAt) > Date.now()) return g;
    const next = storage.put("accessGrants", { ...g, status: "expired" });
    changed(next);
    return next;
  }
  const connectionOf = (owner: string, id: string) => {
    const c = storage.get("connections", id);
    ensure(c && c.ownerId === owner, "Connection not found", 404);
    return c;
  };
  const resourcesOf = (c: Connection) =>
    storage
      .all("resources", { ownerId: c.ownerId })
      .filter((r) => r.connectionId === c.id);
  /** Each operation the connection's resources offer, by id. */
  function operationsOf(c: Connection, resources: "*" | string[] = "*") {
    const found = new Map<string, OperationSpec>();
    for (const r of resourcesOf(c)) {
      if (resources !== "*" && !resources.includes(r.id)) continue;
      for (const spec of data.catalogues.of(r)?.operations ?? [])
        if (!found.has(spec.id)) found.set(spec.id, spec);
    }
    return found;
  }
  /** Checks a scope names only what's there, in its canonical form. */
  function checked(owner: string, c: Connection, input: AccessScope) {
    const scope = normalScope(input);
    const mine = resourcesOf(c);
    if (scope.resources !== "*")
      for (const r of scope.resources) {
        const found = mine.find((x) => x.id === r.id);
        ensure(found, `${c.name} has no resource ${r.id}`, 404);
        ensure(
          (found.baseUrl ?? "") === (r.address ?? ""),
          `${destinationOf(found, describe(found.adapter)?.resources)}'s address changed. Reload and sign again.`,
          409,
        );
      }
    for (const op of scope.autoApprove)
      ensure(
        scope.writes.includes(op),
        `"${op}" can only run without asking if it's one of the writes`,
      );
    const offered = operationsOf(
      c,
      scope.resources === "*" ? "*" : scope.resources.map((r) => r.id),
    );
    for (const op of scope.autoApprove) {
      const problem = automaticProblem(offered.get(op));
      if (problem)
        throw new DomainError(
          `"${op}" can't run without asking: ${problem}.`,
          409,
        );
    }
    if (scope.to.projects !== "*")
      for (const id of scope.to.projects) {
        const p = projects.get(owner, id);
        ensure(p && !p.workspace, "Project not found", 404);
      }
    const automations = authority.automations(owner);
    for (const id of scope.to.automations)
      ensure(
        automations.some((a) => a.id === id),
        "Automation not found",
        404,
      );
    ensure(
      scope.to.projects === "*" ||
        scope.to.projects.length ||
        scope.to.automations.length,
      "Choose the projects or automations it's for",
    );
    ensure(
      scope.reads === "*" || scope.reads.length || scope.writes.length,
      "Choose what it may read or write",
    );
    return scope;
  }
  /**
   * The owner signed a grant with a passkey. This checks it names only what
   * exists and records it; the runner checks the signature before anything
   * runs under it, and only then is it active.
   */
  function grant(owner: string, connectionId: string, input: unknown) {
    const b = accessGrantSchema.parse(input);
    const at = Date.parse(b.expiresAt);
    ensure(at > Date.now() + 60_000, "Pick an expiry in the future");
    ensure(
      at <= Date.now() + accessMaxMs + 60_000,
      "Access can last a year at most",
    );
    return storage.transaction(() => {
      const known = storage.get("accessGrants", b.id);
      if (known) {
        ensure(known.ownerId === owner, "Access not found", 404);
        // Sent again after its answer was lost, it's the same grant; signed
        // again with other choices, it must never pass for the first.
        ensure(
          known.connectionId === connectionId &&
            known.expiresAt === b.expiresAt &&
            known.replaces === b.replaces &&
            known.request === b.request &&
            JSON.stringify(normalScope(known.signed)) ===
              JSON.stringify(normalScope(b.scope)),
          "Your earlier signature was received, with what you chose then. Go back to the list to see it, and change or revoke it there.",
          409,
        );
        return accessGrantView(known);
      }
      const c = connectionOf(owner, connectionId);
      if (b.replaces) {
        const old = owned(owner, b.replaces);
        ensure(
          old.connectionId === c.id,
          "That access is for another connection",
        );
        ensure(
          old.status === "active" || old.status === "verifying",
          "That access isn't in use any more",
          409,
        );
      }
      const scope = checked(owner, c, b.scope);
      if (b.request) {
        const r = ownedRequest(owner, b.request);
        ensure(
          r.connectionId === c.id,
          "That request is for another connection",
        );
        ensure(r.status === "pending", "That request was already decided", 409);
        // It's answered only once the runner verifies the signature: a
        // refused one leaves it waiting, to sign again.
        ensure(
          !answering(owner, r.id),
          "A signature for that request is being checked",
          409,
        );
      }
      const g = storage.put("accessGrants", {
        ...entity(b.id),
        ownerId: owner,
        connectionId: c.id,
        connectionName: c.name,
        adapter: c.adapter,
        credential: credentialOf(c),
        signed: scope,
        scope,
        expiresAt: b.expiresAt,
        assertion: b.assertion,
        status: "verifying",
        ...(b.replaces && { replaces: b.replaces }),
        ...(b.request && { request: b.request }),
        version: 0,
        runnerVersion: 0,
      });
      changed(g);
      return accessGrantView(g);
    });
  }
  const requestChanged = (r: AccessRequest) =>
    events.event("access.updated", { id: r.id, status: r.status });
  /** The grant whose signature the runner is checking for a request. */
  const answering = (owner: string, requestId: string) =>
    storage
      .all("accessGrants", { ownerId: owner, status: "verifying" })
      .find((g) => g.request === requestId);
  /** A verified grant answers the request it was signed for. */
  function answered(g: AccessGrant) {
    if (!g.request) return;
    const r = storage.get("accessRequests", g.request);
    // Signed while it waited; discarded meanwhile, it stays discarded.
    if (!r || r.status !== "pending") return;
    requestChanged(
      storage.put("accessRequests", {
        ...r,
        status: "granted",
        grantId: g.id,
        decidedAt: now(),
      }),
    );
  }
  /**
   * Work asks the owner for access. It covers nothing until the owner signs
   * it, which only the owner's passkey can; this checks it names only what
   * exists and could ever be granted, so the owner never signs one that
   * would be refused.
   */
  function request(
    owner: string,
    projectId: string,
    input: z.input<typeof accessRequestSchema>,
    principal: AccessPrincipal,
    proposedBy?: HostOrigin,
  ) {
    const b = accessRequestSchema.parse(input);
    return storage.transaction(() => {
      const c = connectionOf(owner, b.connectionId);
      ensure(
        describe(c.adapter)?.auth.type !== "none",
        `${c.name} needs no access: everything on it is built in`,
        409,
      );
      const mine = resourcesOf(c);
      const scope = checked(owner, c, {
        resources: b.resourceIds
          ? b.resourceIds.map((id) => {
              const r = mine.find((x) => x.id === id);
              ensure(r, `${c.name} has no resource ${id}`, 404);
              return { id, ...(r.baseUrl && { address: r.baseUrl }) };
            })
          : "*",
        reads: b.reads,
        writes: b.writes,
        autoApprove: b.autoApprove,
        to: principal.automationId
          ? { projects: [], automations: [principal.automationId] }
          : { projects: [projectId], automations: [] },
      });
      const r = storage.put("accessRequests", {
        ...entity(),
        ownerId: owner,
        connectionId: c.id,
        connectionName: c.name,
        projectId,
        ...(proposedBy && { proposedBy }),
        scope,
        reason: clip(b.reason),
        status: "pending",
        expiresAt: new Date(Date.now() + proposalLifetimeMs).toISOString(),
      });
      requestChanged(r);
      return r;
    });
  }
  const ownedRequest = (owner: string, id: string) => {
    const r = storage.get("accessRequests", id);
    ensure(r && r.ownerId === owner, "Request not found", 404);
    return accessRequestView(r);
  };
  function requests(owner: string) {
    return storage
      .all("accessRequests", { ownerId: owner })
      .map(accessRequestView);
  }
  /** Turns a request down: what it asked for is never granted by it. */
  function discardRequest(owner: string, id: string) {
    return storage.transaction(() => {
      const r = ownedRequest(owner, id);
      ensure(r.status === "pending", "This request was already decided", 409);
      const next = storage.put("accessRequests", {
        ...r,
        status: "discarded",
        decidedAt: now(),
      });
      requestChanged(next);
      return next;
    });
  }
  /** The owner doesn't want to be offered renewing this grant again. */
  function dismissRenewal(owner: string, id: string) {
    return storage.transaction(() => {
      const g = owned(owner, id);
      const next = storage.put("accessGrants", {
        ...g,
        renewalDismissedAt: now(),
      });
      changed(next);
      return next;
    });
  }
  /** Takes away part of a grant, at once here and in the runner by a job. */
  function narrow(owner: string, id: string, input: unknown) {
    const b = accessNarrowSchema.parse(input);
    return storage.transaction(() => {
      const g = owned(owner, id);
      ensure(g.status === "active", "Only access in use can be narrowed", 409);
      // Its replacement would undo the narrowing once it's verified.
      ensure(
        !storage
          .all("accessGrants", { ownerId: owner, status: "verifying" })
          .some((x) => x.replaces === id),
        "A signature replacing this access is being checked. Go back to the list to see it once it's done.",
        409,
      );
      const scope = normalScope(b.scope);
      ensure(
        scopeWithin(scope, g.scope),
        "That adds to what it covers, which needs your passkey: sign new access instead",
        409,
      );
      ensure(
        scope.to.projects === "*" ||
          scope.to.projects.length ||
          scope.to.automations.length,
        "Nobody would be left: revoke it instead",
      );
      const next = storage.put("accessGrants", {
        ...g,
        scope,
        version: g.version + 1,
        narrowedAt: now(),
      });
      changed(next);
      return accessGrantView(next);
    });
  }
  /** Ends a grant: nothing runs under it from now on, here or in the runner. */
  function revoke(owner: string, id: string) {
    return storage.transaction(() => {
      const g = owned(owner, id);
      if (g.status === "revoked") return accessGrantView(g);
      ensure(
        g.status === "active" || g.status === "verifying",
        "This access isn't in use",
        409,
      );
      return accessGrantView(revoked(g));
    });
  }
  function revoked(g: AccessGrant) {
    const next = storage.put("accessGrants", {
      ...g,
      status: "revoked",
      version: g.version + 1,
      revokedAt: now(),
    });
    changed(next);
    return next;
  }
  /** A deleted automation leaves every grant that named it. */
  function forgetAutomation(owner: string, automationId: string) {
    return storage.transaction(() => {
      for (const g of storage.all("accessGrants", { ownerId: owner })) {
        if (g.status !== "active" && g.status !== "verifying") continue;
        if (!g.scope.to.automations.includes(automationId)) continue;
        const scope = normalScope({
          ...g.scope,
          to: {
            ...g.scope.to,
            automations: g.scope.to.automations.filter(
              (a) => a !== automationId,
            ),
          },
        });
        const left =
          scope.to.projects === "*" ||
          scope.to.projects.length ||
          scope.to.automations.length;
        if (!left) revoked(g);
        else
          changed(
            storage.put("accessGrants", {
              ...g,
              scope,
              version: g.version + 1,
              narrowedAt: now(),
            }),
          );
      }
    });
  }
  /** A removed connection's grants end with it. */
  function forgetConnection(owner: string, connectionId: string) {
    return storage.transaction(() => {
      for (const g of storage.all("accessGrants", { ownerId: owner }))
        if (
          g.connectionId === connectionId &&
          (g.status === "active" || g.status === "verifying")
        )
          revoked(g);
    });
  }
  /**
   * The newest active grant on a connection that covers what's asked, by
   * what it covers now: a narrowing applies here at once.
   */
  function covering(owner: string, connectionId: string, ask: AccessAsk) {
    return storage
      .all("accessGrants", { ownerId: owner, status: "active" })
      .map(expire)
      .filter((g) => g.status === "active" && g.connectionId === connectionId)
      .sort((a, b) => (b.verifiedAt ?? "").localeCompare(a.verifiedAt ?? ""))
      .find((g) => accessCovers(g.scope, ask) === true);
  }
  /**
   * The grant a read runs under, or nothing when its integration builds it
   * in. A read that's neither is refused before any job is made, saying how
   * to ask; the runner checks it again on the job.
   */
  function forRead(
    owner: string,
    r: Resource,
    operation: string,
    principal: AccessPrincipal,
    builtInAs = operation,
  ): AccessGrant | undefined {
    const free = describe(r.adapter)?.builtIn;
    if (free === "*" || free?.includes(builtInAs)) return undefined;
    const g = covering(owner, r.connectionId, {
      resourceId: r.id,
      address: r.baseUrl,
      kind: "read",
      operations: [operation],
      principal,
    });
    if (!g)
      throw new DomainError(
        `Nothing grants access to read "${operation}" on ${destinationOf(r, describe(r.adapter)?.resources)}. Ask the owner for it with connection_propose {kind:"access"}.`,
        403,
      );
    return g;
  }
  /** What a job carries to run under a grant: as signed, and for whom. */
  const jobAccess = (
    g: AccessGrant,
    resourceId: string,
    principal: AccessPrincipal,
  ): JobAccess => ({
    id: g.id,
    connectionId: g.connectionId,
    credential: g.credential,
    scope: g.signed,
    expiresAt: g.expiresAt,
    assertion: g.assertion,
    resourceId,
    for: principal,
  });
  function list(owner: string) {
    return storage
      .all("accessGrants", { ownerId: owner })
      .map(expire)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(accessGrantView);
  }
  const get = (owner: string, id: string) => accessGrantView(owned(owner, id));
  /** Everything the owner can grant access to, with what's granted now. */
  function overview(owner: string) {
    // One being signed waits for the runner, and comes back if it's refused.
    const asked = requests(owner).filter(
      (r) => r.status === "pending" && !answering(owner, r.id),
    );
    // Each resource's projects, which a new grant starts from.
    const linked = new Map<string, string[]>();
    for (const l of storage.all("projectLinks", { ownerId: owner }))
      if (!l.dismissed)
        linked.set(l.resourceId, [
          ...(linked.get(l.resourceId) ?? []),
          l.projectId,
        ]);
    const connections = storage
      .all("connections", { ownerId: owner })
      .filter((c) => describe(c.adapter)?.auth.type !== "none")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((c) => {
        const offered = [...operationsOf(c).values()];
        const free = describe(c.adapter)?.builtIn;
        return {
          id: c.id,
          name: c.name,
          adapter: c.adapter,
          credential: credentialOf(c),
          resources: resourcesOf(c).map((r) => ({
            id: r.id,
            name: destinationOf(r, describe(r.adapter)?.resources),
            ...(r.baseUrl && { address: r.baseUrl }),
            projects: linked.get(r.id) ?? [],
          })),
          reads: offered
            .filter((o) => o.kind === "read")
            .map((o) => ({
              id: o.id,
              title: o.title,
              // Runs with no grant, so there's nothing to choose.
              ...((free === "*" || free?.includes(o.id)) && { builtIn: true }),
            })),
          writes: offered
            .filter((o) => o.kind === "write")
            .map((o) => ({
              id: o.id,
              title: o.title,
              ...(automaticProblem(o) && { alwaysAsks: automaticProblem(o) }),
            })),
        };
      });
    return {
      connections,
      automations: authority.automations(owner),
      grants: list(owner),
      requests: asked,
    };
  }

  // The runner's part: checking each new grant's signature, and applying
  // each narrowing and revocation, one job per grant at a time.
  function claim(capacity: number) {
    return storage.transaction(() => {
      const work: JobOf<"grant" | "narrow">[] = [];
      for (const g of storage.all("accessGrants", {
        status: ["verifying", "active", "revoked", "expired"],
      })) {
        if (work.length >= capacity) break;
        if (g.leaseToken && !leaseExpired(g)) continue;
        const verifying = g.status === "verifying";
        if (!verifying && g.runnerVersion >= g.version) continue;
        // An expired grant can't run anyway; what it was told no longer matters.
        if (Date.parse(g.expiresAt) <= Date.now()) {
          const next = storage.put("accessGrants", {
            ...g,
            ...releasedLease,
            runnerVersion: g.version,
            ...(verifying && {
              status: "refused",
              error: "It expired before the runner checked it",
            }),
            ...(g.status === "active" && { status: "expired" }),
          });
          changed(next);
          continue;
        }
        const lease = grantLease();
        storage.put("accessGrants", {
          ...g,
          ...lease,
          leaseVersion: g.version,
        });
        work.push(
          verifying
            ? {
                id: jobId("access", g.id),
                leaseToken: lease.leaseToken,
                adapter: "passkeys",
                operation: "grant",
                input: {
                  accessId: g.id,
                  expiresAt: g.expiresAt,
                  grant: {
                    connectionId: g.connectionId,
                    credential: g.credential,
                    scope: g.signed,
                    expiresAt: g.expiresAt,
                    assertion: g.assertion,
                  },
                },
              }
            : {
                id: jobId("access", g.id),
                leaseToken: lease.leaseToken,
                adapter: "passkeys",
                operation: "narrow",
                input: {
                  accessId: g.id,
                  expiresAt: g.expiresAt,
                  ...(g.status === "revoked"
                    ? { revoked: true }
                    : { scope: g.scope }),
                },
              },
        );
      }
      return work;
    });
  }
  function renew(id: string, leaseToken: string) {
    return storage.transaction(() => {
      const g = storage.get("accessGrants", id);
      if (!g) return { ok: true };
      requireLease(g, leaseToken, "Access");
      storage.put("accessGrants", { ...g, ...renewLease() });
      return { ok: true };
    });
  }
  function report(
    id: string,
    r: Leased<"grant" | "narrow"> & { kind: "grant" | "narrow" },
  ) {
    return storage.transaction(() => {
      const g = storage.get("accessGrants", id);
      if (!g) return { ok: true };
      requireLease(g, r.leaseToken, "Access");
      const released = { ...g, ...releasedLease };
      if (r.kind === "grant") {
        // Revoked while the runner checked it: the revocation goes next.
        if (g.status !== "verifying") {
          storage.put("accessGrants", released);
          return { ok: true };
        }
        const next = storage.put(
          "accessGrants",
          r.ok
            ? { ...released, status: "active", verifiedAt: now() }
            : {
                ...released,
                status: "refused",
                error: clip(r.error ?? "The runner refused the signature"),
              },
        );
        if (r.ok) answered(next);
        if (r.ok && g.replaces) {
          const old = storage.get("accessGrants", g.replaces);
          if (old && (old.status === "active" || old.status === "verifying"))
            revoked(old);
        }
        changed(next);
        return { ok: true };
      }
      // Narrowing can't widen anything, so the runner only fails to record it.
      const next = storage.put("accessGrants", {
        ...released,
        ...(r.ok
          ? { runnerVersion: g.leaseVersion ?? g.version, error: undefined }
          : { error: clip(r.error ?? "The runner didn't record it") }),
      });
      changed(next);
      return { ok: true };
    });
  }
  return {
    grant,
    request,
    requests,
    getRequest: ownedRequest,
    discardRequest,
    dismissRenewal,
    narrow,
    revoke,
    forgetAutomation,
    forgetConnection,
    covering,
    forRead,
    jobAccess,
    list,
    get,
    overview,
    claim,
    renew,
    report,
  };
}
