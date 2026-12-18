// Reads an owner or agent runs on an app, or on a platform resource whose
// integration lists them: the application checks the input against the
// catalogue and queues the read; the runner sends it and reports what came
// back. Reads change nothing, so they need no approval, but they're
// limited per connection and each one is recorded in the activity feed.
import { credentialFor, projectResources } from "./links.ts";
import { z } from "zod";
import { DomainError, ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { entity, now, projectOf, type Ports } from "./ports.ts";
import {
  grantLease,
  leaseExpired,
  releasedLease,
  renewLease,
  requireLease,
} from "../leases.ts";
import type { OperationsData } from "./data.ts";
import { targetOf } from "./catalogues.ts";
import { describe } from "../../integrations/index.ts";
import { jobId, type Leased } from "./job-types.ts";
import type { ProjectOperations } from "./project-operations.ts";
import type { ConnectionAccess } from "./access.ts";
import { accessCovers, type AccessPrincipal } from "../../contract/access.ts";
import type { JobOf } from "../../contract/runner-protocol.ts";
import { inputProblems, operationQuery } from "../../docs/operations/check.mjs";
import { outputKeptBytes } from "../../contract/runner-protocol.ts";
import {
  destinationOf,
  readKeptMs,
  readsPerMinute,
  type OpsRead,
  type OpsReadView,
} from "../../contract/operations.ts";

export const readRequestSchema = z
  .object({
    resourceId: z.string().max(100).optional(),
    operation: z.string().min(1).max(64),
    input: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
const clip = (value: string, max = 500) => redact(value).slice(0, max);
const failures: Record<string, string> = {
  not_found: "The app doesn't offer this operation any more.",
  unauthorized: "The app refused the workbench's signature.",
  clock_skew: "The app's clock looks wrong, so it refused the workbench.",
  unreachable: "The app could not be reached.",
  invalid: "The app's answer doesn't follow the contract.",
  credential_missing: "The runner no longer has this project's key.",
};

export type OperationsReads = ReturnType<typeof createOperationsReads>;
export function createOperationsReads(
  ports: Ports,
  data: OperationsData,
  operations: ProjectOperations,
  access: Pick<ConnectionAccess, "forRead" | "jobAccess">,
) {
  const { storage, events, projects } = ports;
  const changed = (r: OpsRead) =>
    events.event(
      "operations.read",
      { id: r.id, status: r.status },
      r.projectId,
    );
  /** The connection offering an operation, and the operation as last read. */
  function find(projectId: string, resourceId: string | undefined, id: string) {
    const offering = projectResources(storage, projectId).map(
      (x) => x.resource,
    );
    return data.catalogues.offering(offering, resourceId, id);
  }
  /** Checks a read and queues it for the runner. */
  function request(
    owner: string,
    projectId: string,
    input: z.input<typeof readRequestSchema>,
    requestedBy: OpsRead["requestedBy"],
    /** Whose work it is: this project's turns unless it says otherwise. */
    principal: AccessPrincipal = { projectId },
  ) {
    const p = projectOf(projects, owner, projectId);
    ensure(!p.workspace && !p.archived, "This project can't be operated", 409);
    const b = readRequestSchema.parse(input);
    return storage.transaction(() => {
      const { c, spec } = find(projectId, b.resourceId, b.operation);
      ensure(
        spec.kind === "read",
        `"${spec.id}" is a write: propose it instead`,
        409,
      );
      ensure(
        !spec.unavailable,
        `"${spec.id}" can't be run: ${spec.unavailable}`,
        409,
      );
      ensure(
        c.status === "connected" && targetOf(c),
        `${c.name} isn't connected right now, so nothing can be read from it`,
        409,
      );
      const grant = access.forRead(owner, c, spec.id, principal);
      const wrong = inputProblems(spec.fields, b.input);
      if (wrong.length)
        throw new DomainError(
          wrong.map((w) => w.message).join(" "),
          422,
          wrong,
        );
      const minuteAgo = new Date(Date.now() - 60_000).toISOString();
      // Newest first, back to a minute ago, counting only this connection's:
      // other connections' reads never push its own out of the count.
      let recent = 0;
      for (let offset = 0; recent < readsPerMinute; offset += 500) {
        const page = storage.list("opsReads", {
          projectId,
          newest: true,
          limit: 500,
          offset,
        });
        const within = page.filter((r) => r.createdAt > minuteAgo);
        recent += within.filter((r) => r.resourceId === c.id).length;
        if (within.length < page.length || page.length < 500) break;
      }
      ensure(
        recent < readsPerMinute,
        `${c.name} was read ${readsPerMinute} times in the last minute. Wait a moment.`,
        429,
      );
      const r = storage.put("opsReads", {
        ...entity(),
        ownerId: owner,
        projectId,
        resourceId: c.id,
        resourceName: destinationOf(c, describe(c.adapter)?.resources),
        operation: spec.id,
        title: spec.title,
        input: b.input,
        requestedBy,
        ...(grant && { access: { accessId: grant.id, principal } }),
        status: "queued",
      });
      operations.activity({
        ownerId: owner,
        projectId,
        kind: "operation.read",
        title: `${requestedBy.kind === "workspace" ? "Workspace read" : requestedBy.kind === "session" ? "Session read" : "Read"} “${spec.title}” on ${destinationOf(c, describe(c.adapter)?.resources)}`,
        refs: {
          resourceId: c.id,
          readId: r.id,
          ...(requestedBy.kind !== "owner" && {
            sessionId: requestedBy.sessionId,
          }),
        },
      });
      changed(r);
      return view(r);
    });
  }
  function view(
    { leaseToken: _l, leaseExpiresAt: _e, ...r }: OpsRead,
    clipTo?: number,
  ): OpsReadView {
    const output =
      r.status === "done" ? data.catalogues.output(r.id) : undefined;
    if (!output) return r;
    if (clipTo === undefined) return { ...r, output };
    const text = JSON.stringify(output);
    return text.length <= clipTo
      ? { ...r, output }
      : // Cut as text: an agent reads it, and the owner sees it all.
        ({
          ...r,
          outputText: text.slice(0, clipTo),
          outputClipped: true,
        } as OpsReadView);
  }
  const owned = (owner: string, id: string) => {
    const r = storage.get("opsReads", id);
    ensure(r && r.ownerId === owner, "Read not found", 404);
    return r;
  };
  /** A read with its whole output, for the owner. */
  const get = (owner: string, id: string) => view(owned(owner, id));
  /** A read as an agent sees it: its output cut to what agents get. */
  const forAgent = (owner: string, id: string) =>
    view(owned(owner, id), outputKeptBytes);
  /** Waits briefly for a read to finish, so an agent rarely has to ask again. */
  async function settle(owner: string, id: string, ms = 20_000) {
    const until = Date.now() + ms;
    for (;;) {
      const r = owned(owner, id);
      if (r.status === "done" || r.status === "failed" || Date.now() >= until)
        return forAgent(owner, id);
      await new Promise((done) => setTimeout(done, 250));
    }
  }
  let prunedAt = 0;
  /** Reads past their day go, with their outputs. */
  function prune() {
    if (Date.now() - prunedAt < 3600_000) return;
    prunedAt = Date.now();
    const cutoff = new Date(Date.now() - readKeptMs).toISOString();
    for (const r of storage.all("opsReads"))
      if (r.createdAt < cutoff) storage.remove("opsReads", r.id);
  }
  /** Reads waiting for the runner, leased so each runs once. */
  function claim(capacity: number): JobOf<"read">[] {
    prune();
    const work: JobOf<"read">[] = [];
    for (const r of storage.all("opsReads", {
      status: ["queued", "running"],
    })) {
      if (work.length >= capacity) break;
      if (r.leaseToken && !leaseExpired(r)) continue;
      if (
        r.requestedBy.kind === "session" &&
        !projectResources(storage, r.projectId).some(
          (x) => x.resource.id === r.resourceId,
        )
      ) {
        finish(r, {
          status: "failed",
          error: "Resource no longer linked to this project",
        });
        continue;
      }
      const c = storage.get("resources", r.resourceId);
      const target = c && targetOf(c);
      if (!c || !target || c.status === "paused") {
        finish(r, {
          status: "failed",
          error: !c
            ? "Its resource was removed"
            : c.status === "paused"
              ? `${c.name} is paused`
              : `${c.name} has nothing to send it to`,
        });
        continue;
      }
      // Under access: it must still cover the read when the runner takes it.
      const g = r.access && storage.get("accessGrants", r.access.accessId);
      if (
        r.access &&
        (!g ||
          g.status !== "active" ||
          Date.parse(g.expiresAt) <= Date.now() ||
          accessCovers(g.scope, {
            resourceId: c.id,
            address: c.baseUrl,
            kind: "read",
            operations: [r.operation],
            principal: r.access.principal,
          }) !== true)
      ) {
        finish(r, {
          status: "failed",
          error: "Its access was narrowed, revoked or expired before it ran",
        });
        continue;
      }
      // A read the runner took and lost is run again: reads change nothing.
      const lease = grantLease();
      storage.put("opsReads", { ...r, ...lease, status: "running" });
      work.push({
        id: jobId("read", r.id),
        leaseToken: lease.leaseToken,
        adapter: c.adapter,
        operation: "read",
        credential: credentialFor(storage, c),
        input: {
          ...target,
          operation: r.operation,
          query: operationQuery(r.input),
          input: r.input,
        },
        ...(g &&
          r.access && {
            access: access.jobAccess(g, c.id, r.access.principal),
          }),
      });
    }
    return work;
  }
  function finish(r: OpsRead, patch: Partial<OpsRead>) {
    const next = storage.put("opsReads", {
      ...r,
      ...releasedLease,
      ...patch,
      finishedAt: now(),
    });
    changed(next);
    return next;
  }
  function renew(id: string, leaseToken: string) {
    return storage.transaction(() => {
      const r = storage.get("opsReads", id);
      if (!r) return { ok: true };
      requireLease(r, leaseToken, "Read");
      storage.put("opsReads", { ...r, ...renewLease() });
      return { ok: true };
    });
  }
  function report(id: string, b: Leased<"read">) {
    return storage.transaction(() => {
      const r = storage.get("opsReads", id);
      if (!r) return { ok: true };
      requireLease(r, b.leaseToken, "Read");
      if (b.outcome === "ok" && b.output) {
        data.catalogues.saveOutput(r.id, r.resourceId, b.output, now());
        finish(r, { status: "done", outputBytes: b.outputBytes });
      } else
        finish(r, {
          status: "failed",
          error: clip(b.message ?? failures[b.outcome] ?? "The read failed."),
          ...(b.errors && {
            errors: b.errors.map((e) => ({ ...e, message: clip(e.message) })),
          }),
        });
      return { ok: true };
    });
  }
  function history(owner: string, projectId: string, limit = 30) {
    projectOf(projects, owner, projectId);
    return storage
      .list("opsReads", { projectId, newest: true, limit })
      .map((r) => view(r, 0))
      .map(({ output: _o, ...r }) => r);
  }
  return { request, get, forAgent, settle, claim, renew, report, history };
}
