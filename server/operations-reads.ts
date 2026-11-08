// Reads an owner or agent runs on an app: the application checks the input
// against the catalogue and queues the read; the runner sends it and reports
// what came back. Reads change nothing, so they need no approval, but they're
// limited per connection and each one is recorded in the activity feed.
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
import type { OperationsData } from "./operations-data.ts";
import type { ProjectOperations } from "./project-operations.ts";
import type { ReadWork, RunnerReadReport } from "./runner-protocol.ts";
import { inputProblems, operationQuery } from "../docs/operations/check.mjs";
import {
  outputKeptBytes,
  readKeptMs,
  readsPerMinute,
  type OpsRead,
  type OpsReadView,
} from "../shared/operations.ts";

export const readRequestSchema = z
  .object({
    connectionId: z.string().max(100).optional(),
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
  store: Store,
  domain: Domain,
  data: OperationsData,
  operations: ProjectOperations,
) {
  const changed = (r: OpsRead) =>
    store.event("operations.read", { id: r.id, status: r.status }, r.projectId);
  /** The connection offering an operation, and the operation as last read. */
  function find(
    projectId: string,
    connectionId: string | undefined,
    id: string,
  ) {
    const offering = store
      .list("connections", { projectId, limit: 200 })
      .filter((c) => c.capabilities.includes("operations"))
      .filter((c) => !connectionId || c.id === connectionId);
    for (const c of offering) {
      const spec = data.catalogues
        .get(c.id)
        ?.operations.find((o) => o.id === id);
      if (spec) return { c, spec };
    }
    throw new DomainError(
      connectionId
        ? `That connection offers no operation "${id}"`
        : `No connection of this project offers an operation "${id}"`,
      404,
    );
  }
  /** Checks a read and queues it for the runner. */
  function request(
    owner: string,
    projectId: string,
    input: z.input<typeof readRequestSchema>,
    requestedBy: OpsRead["requestedBy"],
  ) {
    const p = domain.project(projectId, owner);
    ensure(!p.scope && !p.archivedAt, "This project can't be operated", 409);
    const b = readRequestSchema.parse(input);
    return store.transaction(() => {
      const { c, spec } = find(projectId, b.connectionId, b.operation);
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
        c.status === "connected" && c.baseUrl,
        `${c.name} isn't connected right now, so nothing can be read from it`,
        409,
      );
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
        const page = store.list("opsReads", {
          projectId,
          newest: true,
          limit: 500,
          offset,
        });
        const within = page.filter((r) => r.createdAt > minuteAgo);
        recent += within.filter((r) => r.connectionId === c.id).length;
        if (within.length < page.length || page.length < 500) break;
      }
      ensure(
        recent < readsPerMinute,
        `${c.name} was read ${readsPerMinute} times in the last minute. Wait a moment.`,
        429,
      );
      const r = store.put("opsReads", {
        ...entity(),
        ownerId: owner,
        projectId,
        connectionId: c.id,
        connectionName: c.name,
        operation: spec.id,
        title: spec.title,
        input: b.input,
        requestedBy,
        status: "queued",
      });
      operations.activity({
        ownerId: owner,
        projectId,
        kind: "operation.read",
        title: `${requestedBy.kind === "workspace" ? "Workspace read" : "Read"} “${spec.title}” on ${c.name}`,
        refs: {
          connectionId: c.id,
          readId: r.id,
          ...(requestedBy.kind === "workspace" && {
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
    const r = store.get("opsReads", id);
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
    for (const r of store.all("opsReads"))
      if (r.createdAt < cutoff) store.remove("opsReads", r.id);
  }
  /** Reads waiting for the runner, leased so each runs once. */
  function claim(capacity: number): ReadWork[] {
    prune();
    const work: ReadWork[] = [];
    for (const r of store.all("opsReads", { status: ["queued", "running"] })) {
      if (work.length >= capacity) break;
      if (r.leaseToken && !leaseExpired(r)) continue;
      const c = store.get("connections", r.connectionId);
      if (!c?.baseUrl || c.status === "paused") {
        finish(r, {
          status: "failed",
          error: c ? `${c.name} is paused` : "Its connection was removed",
        });
        continue;
      }
      // A read the runner took and lost is run again: reads change nothing.
      const lease = grantLease();
      store.put("opsReads", { ...r, ...lease, status: "running" });
      work.push({
        kind: "read",
        readId: r.id,
        leaseToken: lease.leaseToken,
        baseUrl: c.baseUrl,
        keyName: c.projectId,
        operation: r.operation,
        query: operationQuery(r.input),
      });
    }
    return work;
  }
  function finish(r: OpsRead, patch: Partial<OpsRead>) {
    const next = store.put("opsReads", {
      ...r,
      ...releasedLease,
      ...patch,
      finishedAt: now(),
    });
    changed(next);
    return next;
  }
  function renew(id: string, leaseToken: string) {
    return store.transaction(() => {
      const r = store.get("opsReads", id);
      if (!r) return { ok: true };
      requireLease(r, leaseToken, "Read");
      store.put("opsReads", { ...r, ...renewLease() });
      return { ok: true };
    });
  }
  function report(id: string, b: RunnerReadReport) {
    return store.transaction(() => {
      const r = store.get("opsReads", id);
      if (!r) return { ok: true };
      requireLease(r, b.leaseToken, "Read");
      if (b.outcome === "ok" && b.output) {
        data.catalogues.saveOutput(r.id, r.connectionId, b.output, now());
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
    domain.project(projectId, owner);
    return store
      .list("opsReads", { projectId, newest: true, limit })
      .map((r) => view(r, 0))
      .map(({ output: _o, ...r }) => r);
  }
  return { request, get, forAgent, settle, claim, renew, report, history };
}
