// What the operations runner does; runner/main.ts starts it. It holds the
// credentials and makes every external call, claiming jobs from the application
// over HTTP and reporting back. It has no database, opens no port, runs no agent
// or repository code and imports only the contract (tests/boundaries.test.ts
// holds it to that), so it can run beside the workbench or on its own server,
// with only its URL and token changed.
//
// Every job is one adapter's operation (runner/adapters/): `ops-app` for apps
// implementing the operations contract, `site` for site checks, one adapter per
// token platform such as `cloudflare`, and the runner's own `passkeys`.
import { redact } from "../contract/redact.ts";
import type { EgressOptions } from "./egress.ts";
import {
  claimWaitMs,
  runnerProtocol,
  type Job,
  type JobApproval,
  type JobOutput,
  type RunnerClaimResult,
} from "../contract/runner-protocol.ts";
import { createVault, type Vault } from "./vault.ts";
import { createPasskeys, PasskeyRefused, type Passkeys } from "./passkeys.ts";
import { createAccess, type Access } from "./access.ts";
import { statementOf } from "./approvals.ts";
import type { Adapter } from "./adapters/adapter.ts";
import { opsApp } from "./adapters/ops-app.ts";
import { site } from "./adapters/site.ts";
import { passkeysAdapter } from "./adapters/passkeys.ts";
import { cloudflare } from "./adapters/cloudflare.ts";
import { tokenAdapter, type Platform } from "./adapters/token.ts";

/** Jobs running at once, across all connections. */
const capacity = 4;
/** The pause after a claim that found nothing, or failed. */
const pollMs = 1_000;
/** Well inside the 90-second lease, so a missed renewal or two does no harm. */
const renewMs = 25_000;
const leaseLost = (error: unknown) =>
  /lease is no longer valid/.test(String(error));
const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);

/** The token platforms this runner knows. */
export const platforms: Record<string, Platform> = { cloudflare };
/** Where each platform's API is, and which platforms this runner knows. */
export interface PlatformConfig {
  platforms?: Record<string, Platform>;
  /** Only for tests and local development, beside allow-private. */
  apiBases?: Record<string, string>;
}
/** Every adapter, by id. */
export function adaptersFor(
  config: PlatformConfig = {},
): Record<string, Adapter> {
  const known = { ...platforms, ...config.platforms };
  return {
    [opsApp.id]: opsApp,
    [site.id]: site,
    [passkeysAdapter.id]: passkeysAdapter,
    ...Object.fromEntries(
      Object.values(known).map((p) => [
        p.id,
        tokenAdapter(p, config.apiBases?.[p.id]),
      ]),
    ),
  };
}
export interface RunnerEnv {
  vault: Vault;
  passkeys: Passkeys;
  /** The owner's access grants; without them, only built-in work runs. */
  access?: Access;
  egress: EgressOptions;
  adapters: Record<string, Adapter>;
  /** Reports output as it goes, for an operation such as `apply`. */
  report?: (output: JobOutput) => Promise<void>;
  retryMs?: number;
}
/** The runner's own adapters, which no grant is about. */
const internal = new Set([passkeysAdapter.id]);
/** What a job reads, by the name a grant lists it under. */
const readName = (job: Job) =>
  job.operation === "read" ? job.input.operation : job.operation;
/** Where a job goes, when its resource has an address. */
const addressOf = (job: Job) => {
  const input = job.input as { baseUrl?: unknown; url?: unknown };
  const at = input.baseUrl ?? input.url;
  return typeof at === "string" ? at : undefined;
};
/**
 * Runs one job through its adapter. It answers the operation's output, or
 * nothing when the operation reported as it went. Before the adapter runs,
 * the core checks it's allowed, whatever the adapter: built in, or under an
 * access grant that covers it, and a write under the owner's approval.
 */
export async function runJob(
  job: Job,
  env: RunnerEnv,
): Promise<JobOutput | void> {
  const adapter = env.adapters[job.adapter];
  const handler = adapter?.run[job.operation] as
    ((input: unknown, ctx: unknown) => Promise<JobOutput | void>) | undefined;
  if (job.approval && job.operation !== "apply")
    throw new Error(`${job.operation} doesn't run under an approval`);
  if (!handler && job.operation !== "apply") return unsupported(job, env.vault);
  const ctx = {
    vault: env.vault,
    passkeys: env.passkeys,
    access: env.access,
    egress: env.egress,
    credential: job.credential,
    report: env.report ?? (async () => {}),
    retryMs: env.retryMs ?? 2_000,
  };
  if (job.operation === "apply")
    return runApproved(job, env, ctx, adapter, handler);
  const free = adapter?.builtIn;
  if (
    !internal.has(job.adapter) &&
    free !== "*" &&
    !free?.includes(readName(job))
  )
    try {
      if (!job.access)
        throw new PasskeyRefused(
          `Nothing grants access to ${readName(job)} on ${job.adapter}`,
        );
      if (!env.access)
        throw new PasskeyRefused("This runner keeps no access grants");
      env.access.check(
        job.access,
        {
          resourceId: job.access.resourceId,
          address: addressOf(job),
          kind: "read",
          operations: [readName(job)],
        },
        job.credential,
      );
    } catch (error) {
      if (!(error instanceof PasskeyRefused)) throw error;
      return refuse(job, clip(error.message));
    }
  return handler!(job.input, ctx);
}
/** A job its grant doesn't cover: answered as refused where it can be. */
function refuse(job: Job, message: string): JobOutput {
  if (job.operation === "read") return { outcome: "unauthorized", message };
  throw new Error(`Refused: ${message}`);
}
/**
 * Runs a write only under an unused, unexpired approval that covers it, for
 * any adapter: the passkey's signature is checked over exactly what would
 * run, by the runner, before the adapter starts. One with no signature runs
 * only if its access grant lets every item run without asking, and the
 * service says none of them is destructive. The adapter reports each item as
 * it goes; its end is recorded as used before it's reported, so it can never
 * run again.
 */
async function runApproved(
  job: Extract<Job, { operation: "apply" }>,
  env: RunnerEnv,
  ctx: Parameters<NonNullable<Adapter["run"]["apply"]>>[1],
  adapter: Adapter | undefined,
  handler:
    ((input: unknown, ctx: unknown) => Promise<JobOutput | void>) | undefined,
): Promise<JobOutput<"apply">> {
  const { passkeys } = env;
  const refused = (message: string): JobOutput<"apply"> => ({
    kind: "finished",
    outcome: "refused",
    message: clip(message),
  });
  const a = job.approval;
  if (!a) return refused("Nothing approved this, so nothing ran.");
  if (!handler)
    return refused(
      `This runner can't run writes for ${job.adapter}: update it.`,
    );
  const statement = statementOf(a);
  let state: ReturnType<Passkeys["approve"]>;
  try {
    if (a.assertion)
      state = passkeys.approve(a.id, statement, {
        ...a.assertion,
        expiresAt: a.expiresAt,
      });
    else {
      await automatic(job, a, env, ctx, adapter);
      state = passkeys.approveAutomatically(a.id, statement, a.expiresAt);
    }
    // Finished already: everything ran and was reported, so a pending item
    // now means the application wants it run again.
    if (state === "finished" && job.input.pending.length)
      throw new PasskeyRefused("This approval already ran; it can't run again");
    if (!job.input.pending.every((i) => a.items.some((x) => x.index === i)))
      throw new PasskeyRefused("Something not approved was asked to run");
  } catch (error) {
    if (!(error instanceof PasskeyRefused)) throw error;
    return refused(error.message);
  }
  // Its end was lost on the way: report it again, and run nothing.
  if (state === "finished") return { kind: "finished", outcome: "ok" };
  const output = (await handler(job.input, {
    ...ctx,
    approval: { ...a, state },
  })) as JobOutput<"apply"> | void;
  passkeys.finish(a.id, statement, a.expiresAt);
  return output ?? { kind: "finished", outcome: "ok" };
}
/**
 * A write with no passkey: its grant must cover every item as one that runs
 * without asking, on the same connection, resource and address, and the
 * adapter must confirm from the service that none is destructive or takes
 * secrets. Throws PasskeyRefused when any of that fails.
 */
async function automatic(
  job: Extract<Job, { operation: "apply" }>,
  a: JobApproval,
  env: RunnerEnv,
  ctx: Parameters<NonNullable<Adapter["run"]["apply"]>>[1],
  adapter: Adapter | undefined,
) {
  const access = job.access;
  if (!access)
    throw new PasskeyRefused("Nothing approved this, so nothing ran.");
  if (!env.access)
    throw new PasskeyRefused("This runner keeps no access grants");
  if (a.kind !== "write")
    throw new PasskeyRefused("Only writes can run without your approval");
  if (
    a.connectionId !== access.connectionId ||
    a.resourceId !== access.resourceId
  )
    throw new PasskeyRefused(
      "The approval is for another connection or resource",
    );
  if (a.sealKey || a.items.some((item) => item.input.seal !== undefined))
    throw new PasskeyRefused("A write with secrets always needs your passkey");
  env.access.check(
    access,
    {
      resourceId: a.resourceId,
      address: a.address,
      kind: "write",
      auto: true,
      operations: a.items.map((item) => item.operation),
    },
    job.credential,
  );
  const vet = adapter?.automatic;
  if (!vet)
    throw new PasskeyRefused(
      `${job.adapter} can't confirm a write is safe to run without your approval`,
    );
  const verdict = await vet(a, ctx);
  if (verdict !== true) throw new PasskeyRefused(verdict);
}
/** A job for an adapter or operation this runner doesn't have. */
function unsupported(job: Job, vault: Vault): JobOutput {
  const missing = {
    outcome: "credential_missing" as const,
    message: `This runner doesn't know ${job.adapter}.`,
  };
  switch (job.operation) {
    case "connect":
      return { ok: false, error: missing.message };
    case "disconnect":
      if (job.credential) vault.forgetCredential(job.credential);
      return { ok: true };
    case "resources":
      return {
        credentialVersion: job.input.credentialVersion,
        ...missing,
        accounts: [],
        proven: [],
        missing: [],
        resources: [],
        complete: [],
      };
    case "deployments":
      return missing;
    case "build-log":
      return { deploymentId: job.input.deploymentId, ...missing };
    default:
      throw new Error(
        `This runner can't run ${job.adapter} ${job.operation}: update it`,
      );
  }
}

export function startRunner(
  config: {
    url: string;
    token: string;
    directory: string;
    version?: string;
    /** The workbench's own address, which passkey signatures must come from. */
    origin?: string;
    allowPrivate?: boolean;
    pollMs?: number;
    renewMs?: number;
    retryMs?: number;
    /** How long a claim waits for a job; 0 asks without waiting. */
    waitMs?: number;
  } & PlatformConfig,
) {
  const vault = createVault(config.directory);
  const passkeys = createPasskeys(config.directory, config.origin);
  const access = createAccess(config.directory, passkeys);
  const egress: EgressOptions = { allowPrivate: config.allowPrivate };
  const adapters = adaptersFor(config);
  const running = new Set<Promise<unknown>>();
  const stopping = new AbortController();
  let stopped = false;
  let lastProblem = "";
  const call = async (
    path: string,
    body: unknown,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ) => {
    const response = await fetch(`${config.url}/api/runner${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal])
        : AbortSignal.timeout(timeoutMs),
    });
    const value = await response.json().catch(() => null);
    if (!response.ok)
      throw new Error(
        value?.error || `The application answered ${response.status}`,
      );
    return value;
  };
  const complaint = (error: unknown) => {
    if (stopped) return;
    const text = clip(error);
    if (text !== lastProblem) console.error(`Operations runner: ${text}`);
    lastProblem = text;
  };
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  /** Reports, retrying through a short application restart while the lease holds. */
  async function send(path: string, body: object) {
    for (let attempt = 0; attempt < 12 && !stopped; attempt++) {
      try {
        await call(`${path}/report`, body);
        return;
      } catch (error) {
        if (leaseLost(error)) throw error;
        complaint(error);
        await pause(config.retryMs ?? 5_000);
      }
    }
    throw new Error("The runner stopped before it could report");
  }
  async function perform(job: Job) {
    const path = `/jobs/${encodeURIComponent(job.id)}`;
    const report = (output: JobOutput) =>
      send(path, {
        leaseToken: job.leaseToken,
        operation: job.operation,
        output,
      });
    // A job can outlast one lease: the contract's checks alone are many
    // requests, each allowed its own timeout. Renewing stops once it's lost.
    const renewal = setInterval(() => {
      call(`${path}/renew`, { leaseToken: job.leaseToken }).catch((error) => {
        if (leaseLost(error)) clearInterval(renewal);
        else complaint(error);
      });
    }, config.renewMs ?? renewMs);
    try {
      // Jobs report their own failures; a failure here lets the lease expire,
      // and a lost lease stops a batch where it is, for whoever holds it next.
      const output = await runJob(job, {
        vault,
        passkeys,
        access,
        egress,
        adapters,
        report,
        retryMs: config.retryMs ?? 2_000,
      });
      if (output !== undefined) await report(output);
    } catch (error) {
      if (!leaseLost(error)) throw error;
    } finally {
      clearInterval(renewal);
    }
  }
  const wait = Math.min(config.waitMs ?? claimWaitMs, claimWaitMs);
  const loop = (async () => {
    while (!stopped) {
      // Full: claim again once a job finishes.
      if (running.size >= capacity) {
        await Promise.race(running);
        continue;
      }
      let claimed = 0;
      try {
        const { jobs } = (await call(
          "/claim",
          {
            protocol: runnerProtocol,
            version: config.version,
            capacity: capacity - running.size,
            // The application answers as soon as a job is ready.
            wait,
            intakeKey: (await vault.intake()).publicKey,
          },
          wait + 30_000,
          // Stopping ends a waiting claim; reports still go out.
          stopping.signal,
        )) as RunnerClaimResult;
        lastProblem = "";
        claimed = jobs.length;
        for (const job of jobs) {
          const task: Promise<unknown> = perform(job)
            .catch(complaint)
            .finally(() => running.delete(task));
          running.add(task);
        }
      } catch (error) {
        complaint(error);
      }
      if (!claimed && !stopped) await pause(config.pollMs ?? pollMs);
    }
  })();
  return {
    async stop() {
      stopped = true;
      stopping.abort();
      await loop;
      await Promise.allSettled(running);
    },
  };
}
