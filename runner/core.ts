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
  type JobOutput,
  type RunnerClaimResult,
} from "../contract/runner-protocol.ts";
import { createVault, type Vault } from "./vault.ts";
import { createPasskeys, type Passkeys } from "./passkeys.ts";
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
  egress: EgressOptions;
  adapters: Record<string, Adapter>;
  /** Reports output as it goes, for an operation such as `apply`. */
  report?: (output: JobOutput) => Promise<void>;
  retryMs?: number;
}
/**
 * Runs one job through its adapter. It answers the operation's output, or
 * nothing when the operation reported as it went.
 */
export async function runJob(
  job: Job,
  env: RunnerEnv,
): Promise<JobOutput | void> {
  const handler = env.adapters[job.adapter]?.run[job.operation] as
    ((input: unknown, ctx: unknown) => Promise<JobOutput | void>) | undefined;
  if (!handler) return unsupported(job, env.vault);
  return handler(job.input, {
    vault: env.vault,
    passkeys: env.passkeys,
    egress: env.egress,
    credential: job.credential,
    report: env.report ?? (async () => {}),
    retryMs: env.retryMs ?? 2_000,
  });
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
