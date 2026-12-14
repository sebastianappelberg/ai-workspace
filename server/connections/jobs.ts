// The runner's jobs: everything it does is one adapter operation, which the
// schedulers here hand out under a lease. Each job's lease is kept on the record
// it's about (a resource, a connection, a credential request, a read, a batch or
// a passkey request), so changing that record invalidates work already out.
// Reports are checked against the operation's output schema
// (contract/runner-protocol.ts) and go to the scheduler that handed it out.
import {
  claimWaitMs,
  jobOutputs,
  sourceSealId,
  type Job,
  type JobOperation,
  type RunnerClaim,
  type RunnerJobReport,
} from "../../contract/runner-protocol.ts";
import { DomainError, ensure } from "../../contract/errors.ts";
import type {
  JobKind,
  Leased,
  Report,
  ResourceOperation,
} from "./job-types.ts";
import type { ProjectOperations } from "./project-operations.ts";
import type { PlatformOperations } from "./platforms.ts";
import type { OperationsReads } from "./reads.ts";
import type { OperationsBatches } from "./batches.ts";
import type { ConnectionAccess } from "./access.ts";
import type { Sources, Storage } from "./ports.ts";
import { sealSecret, type IntakeKey } from "../../contract/seal.ts";
import { describe } from "../../integrations/index.ts";

/** The operations each kind of job may report. */
const reported: Record<JobKind, readonly JobOperation[]> = {
  resource: [
    "key",
    "probe",
    "health",
    "conformance",
    "logs",
    "queues",
    "catalogue",
    "deployments",
    "build-log",
  ],
  connection: ["resources"],
  credential: ["connect", "disconnect"],
  read: ["read"],
  batch: ["apply"],
  passkey: ["register", "try", "remove"],
  access: ["grant", "narrow"],
};
function parseId(id: string): { kind: JobKind; record: string } {
  const at = id.indexOf(":");
  const kind = id.slice(0, at) as JobKind;
  ensure(at > 0 && kind in reported, "Job not found", 404);
  return { kind, record: id.slice(at + 1) };
}
/** How often a waiting claim looks again for work that fell due. */
const recheckMs = 2_000;

export type Jobs = ReturnType<typeof createJobs>;
export function createJobs(
  storage: Storage,
  operations: ProjectOperations,
  platforms: PlatformOperations,
  reads: OperationsReads,
  batches: OperationsBatches,
  access: ConnectionAccess,
  sources: Sources,
) {
  /**
   * What the owner is waiting on goes first: passkeys and access grants,
   * reads, then batches. A narrowing goes before the batches it may stop.
   * Platform tokens and their resources come next, and routine checks fill
   * what capacity is left.
   */
  function claim(b: RunnerClaim): Job[] {
    // Records that the runner is alive, and refuses another protocol.
    operations.claim({ ...b, capacity: 0 });
    const first = storage.transaction(() => {
      const asked = batches.claimPasskeys(b.capacity);
      const passkeys = [...asked, ...access.claim(b.capacity - asked.length)];
      const read = reads.claim(b.capacity - passkeys.length);
      const applied = batches.claimBatches(
        b.capacity - passkeys.length - read.length,
      );
      return [...passkeys, ...read, ...applied];
    });
    const platform = platforms.claim({
      ...b,
      capacity: b.capacity - first.length,
    });
    const rest = operations.claim({
      ...b,
      capacity: b.capacity - first.length - platform.length,
    });
    return [...first, ...platform, ...rest];
  }
  /**
   * Gives each job of an integration that signs in with the sources'
   * credential that credential, sealed to the runner's intake key for the
   * job and its lease alone. It's asked for now, once per owner, and kept
   * nowhere: not on a record, an event or a lease. A job that can't have
   * it goes without, and the runner answers that it's missing.
   */
  async function withSourceCredentials(jobs: Job[]): Promise<Job[]> {
    const needing = jobs.filter(
      (j) => describe(j.adapter)?.auth.type === "source",
    );
    if (!needing.length) return jobs;
    const value = storage.get("meta", "runner:intake")?.value;
    const intake = value ? (JSON.parse(value) as IntakeKey) : undefined;
    if (!intake) return jobs;
    const tokens = new Map<string, Promise<string | undefined>>();
    const sealed = new Map<Job, string>();
    for (const job of needing) {
      const connectionId = job.credential?.startsWith("source:")
        ? job.credential.slice("source:".length)
        : undefined;
      const ownerId =
        connectionId && storage.get("connections", connectionId)?.ownerId;
      if (!ownerId) continue;
      if (!tokens.has(ownerId))
        tokens.set(
          ownerId,
          sources.credential(ownerId).catch(() => undefined),
        );
      const token = await tokens.get(ownerId);
      if (!token) continue;
      try {
        sealed.set(
          job,
          await sealSecret(intake, token, sourceSealId(job), job.adapter),
        );
      } catch {
        // An intake key it can't seal to: the job goes without.
      }
    }
    return jobs.map((j) =>
      sealed.has(j) ? { ...j, sourceCredential: sealed.get(j) } : j,
    );
  }
  const waiting = new Set<() => void>();
  /** Something changed that may be work: waiting claims look again. */
  function wake() {
    for (const done of waiting) done();
    waiting.clear();
  }
  /**
   * Claims, waiting up to `b.wait` for a job when none is ready: one comes as
   * soon as something asks for it, or falls due.
   */
  async function claimWaiting(
    b: RunnerClaim,
    signal?: AbortSignal,
  ): Promise<{ jobs: Job[] }> {
    const until = Date.now() + Math.min(b.wait ?? 0, claimWaitMs);
    for (;;) {
      const jobs = claim(b);
      const left = until - Date.now();
      if (jobs.length || left <= 0 || !b.capacity || signal?.aborted)
        return { jobs: await withSourceCredentials(jobs) };
      await new Promise<void>((done) => {
        const finish = () => {
          clearTimeout(timer);
          waiting.delete(finish);
          signal?.removeEventListener("abort", finish);
          done();
        };
        const timer = setTimeout(finish, Math.min(left, recheckMs));
        waiting.add(finish);
        signal?.addEventListener("abort", finish);
      });
      // A runner that went away takes nothing more.
      if (signal?.aborted) return { jobs: [] };
    }
  }
  function renew(id: string, leaseToken: string) {
    const { kind, record } = parseId(id);
    switch (kind) {
      case "resource":
        return operations.renew(record, leaseToken);
      case "connection":
        return platforms.renewConnection(record, leaseToken);
      case "credential":
        return platforms.renewRequest(record, leaseToken);
      case "read":
        return reads.renew(record, leaseToken);
      case "batch":
        return batches.renewBatch(record, leaseToken);
      case "passkey":
        return batches.renewPasskey(record, leaseToken);
      case "access":
        return access.renew(record, leaseToken);
    }
  }
  function report(id: string, body: RunnerJobReport) {
    const { kind, record } = parseId(id);
    const operation = body.operation as JobOperation;
    ensure(
      reported[kind].includes(operation),
      `A ${kind} job doesn't report ${body.operation}`,
    );
    const parsed = jobOutputs[operation].safeParse(body.output);
    if (!parsed.success)
      throw new DomainError(
        `The ${operation} report doesn't match its schema: ${parsed.error.issues[0]?.message ?? "invalid"}`,
      );
    const output = { ...parsed.data, leaseToken: body.leaseToken };
    switch (kind) {
      case "resource":
        return operations.report(record, {
          ...output,
          kind: operation,
        } as Report<ResourceOperation>);
      case "connection":
        return platforms.reportDiscovery(record, output as Leased<"resources">);
      case "credential":
        return platforms.reportRequest(
          record,
          output as Leased<"connect" | "disconnect">,
        );
      case "read":
        return reads.report(record, output as Leased<"read">);
      case "batch":
        return batches.reportBatch(record, output as Leased<"apply">);
      case "passkey":
        return batches.reportPasskey(
          record,
          output as Leased<"register" | "try" | "remove">,
        );
      case "access":
        return access.report(record, {
          ...output,
          kind: operation,
        } as Report<"grant" | "narrow">);
    }
  }
  return { claim, claimWaiting, wake, renew, report, withSourceCredentials };
}
