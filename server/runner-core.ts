// What the operations runner does; server/runner.ts starts it. It holds the
// credentials and makes every external call, claiming work from the application
// over HTTP and reporting back. It has no database, opens no port, runs no agent
// or repository code and imports no application internals (tests/runner.test.ts
// holds it to that), so it can run beside the workbench or on its own server,
// with only its URL and token changed.
import { redact } from "./domain-error.ts";
import { guardedFetch, type EgressOptions } from "./runner-egress.ts";
import {
  runnerProtocol,
  type RunnerClaimResult,
  type RunnerReport,
  type RunnerWork,
} from "./runner-protocol.ts";
import { createVault, type Vault } from "./runner-vault.ts";
import {
  checkContract,
  healthChecks,
  healthProblems,
  logLines,
  logPageLimit,
  signToken,
  type ContractKey,
} from "../docs/operations/check.mjs";

/** Checks running at once, across all connections. */
const capacity = 4;
const pollMs = 2_000;
/** Well inside the 90-second lease, so a missed renewal or two does no harm. */
const renewMs = 25_000;
/** What a page of logs may be, coming in and going on to the application. */
const logResponseBytes = 5 * 1024 * 1024;
const logReportBytes = 4 * 1024 * 1024;
const leaseLost = (error: unknown) =>
  /lease is no longer valid/.test(String(error));
const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);
type Report = RunnerReport extends infer R
  ? R extends unknown
    ? Omit<R, "leaseToken">
    : never
  : never;

export async function runWork(
  work: RunnerWork,
  vault: Vault,
  egress: EgressOptions,
): Promise<Report> {
  if (work.kind === "key") {
    const key = vault.ensureKey(work.keyName);
    return { kind: "key", publicKey: key.x, keyId: key.kid };
  }
  if (work.kind === "probe") {
    const started = performance.now();
    try {
      const response = await guardedFetch({ ...egress, redirects: 3 })(
        work.url,
      );
      const latencyMs = performance.now() - started;
      const challenged = response.headers.get("cf-mitigated") === "challenge";
      let ok = response.status >= 200 && response.status < 400 && !challenged;
      let message = challenged
        ? "The site answered with a bot challenge, not its content"
        : undefined;
      if (
        ok &&
        work.expectText &&
        !(await response.text()).includes(work.expectText)
      ) {
        ok = false;
        message = "The expected text wasn't in the response";
      }
      return {
        kind: "probe",
        ok,
        status: response.status,
        latencyMs,
        ...(response.tlsExpiresAt && { tlsExpiresAt: response.tlsExpiresAt }),
        ...(message && { message }),
      };
    } catch (error) {
      return { kind: "probe", ok: false, message: clip(error) };
    }
  }
  const key = vault.key(work.keyName);
  if (work.kind === "conformance") {
    if (!key)
      return {
        kind: "conformance",
        outcome: "credential_missing",
        reachable: false,
        problems: ["The runner no longer has this project's key."],
      };
    try {
      const result = await checkContract({
        base: work.baseUrl,
        key,
        fetcher: guardedFetch(egress) as typeof fetch,
      });
      return {
        kind: "conformance",
        outcome: result.outcome,
        reachable: result.reachable,
        problems: result.problems.map((p) => clip(p)),
        ...(result.contract && { contract: result.contract }),
      };
    } catch (error) {
      return {
        kind: "conformance",
        outcome: "unreachable",
        reachable: false,
        problems: [clip(error)],
      };
    }
  }
  if (work.kind === "logs") return readLogs(work, key, egress);
  if (!key)
    return {
      kind: "health",
      outcome: "credential_missing",
    };
  try {
    const { refused, status, body, latencyMs } = await signedGet(
      `${work.baseUrl.replace(/\/+$/, "")}/health`,
      work.baseUrl,
      key,
      egress,
    );
    if (refused)
      return {
        kind: "health",
        outcome: refused.outcome,
        latencyMs,
        ...refused.detail,
      };
    if (status !== 200)
      return {
        kind: "health",
        outcome: "unreachable",
        latencyMs,
        message: `The app answered HTTP ${status}.`,
      };
    const problems = healthProblems(body);
    if (problems.length)
      return {
        kind: "health",
        outcome: "invalid",
        latencyMs,
        message: clip(problems[0]),
      };
    return {
      kind: "health",
      outcome: "ok",
      latencyMs,
      status: body.status,
      ...(typeof body.version === "string" && {
        version: body.version.slice(0, 200),
      }),
      // Named fields only: nothing else an app returns goes further.
      checks: healthChecks(body),
    };
  } catch (error) {
    return { kind: "health", outcome: "unreachable", message: clip(error) };
  }
}
/** One signed request to an app, and how it answered. */
async function signedGet(
  url: string,
  audience: string,
  key: ContractKey,
  egress: EgressOptions,
) {
  const started = performance.now();
  const response = await guardedFetch(egress)(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${signToken(key, audience)}`,
    },
  });
  const latencyMs = performance.now() - started;
  let body: any;
  try {
    body = JSON.parse(await response.text());
  } catch {}
  return {
    status: response.status,
    body,
    latencyMs,
    refused:
      response.status === 401 || response.status === 403
        ? {
            outcome:
              body?.error?.code === "clock_skew"
                ? ("clock_skew" as const)
                : ("unauthorized" as const),
            detail:
              typeof body?.error?.message === "string"
                ? { message: clip(body.error.message) }
                : {},
          }
        : undefined,
  };
}
/** Reads the page after the cursor it was given. Only named fields go further. */
async function readLogs(
  work: Extract<RunnerWork, { kind: "logs" }>,
  key: ContractKey | undefined,
  egress: EgressOptions,
  limit = logPageLimit,
): Promise<Report> {
  if (!key) return { kind: "logs", outcome: "credential_missing" };
  const query = new URLSearchParams({
    limit: String(limit),
    ...(work.after !== undefined && { after: work.after }),
  });
  try {
    const { refused, status, body } = await signedGet(
      `${work.baseUrl.replace(/\/+$/, "")}/logs?${query}`,
      work.baseUrl,
      key,
      { ...egress, maxBytes: logResponseBytes },
    );
    if (refused)
      return { kind: "logs", outcome: refused.outcome, ...refused.detail };
    if (status !== 200)
      return {
        kind: "logs",
        outcome: "unreachable",
        message: `The app answered HTTP ${status}.`,
      };
    const all = logLines(body);
    if (!all)
      return {
        kind: "logs",
        outcome: "invalid",
        message: "The app's logs don't follow the contract.",
      };
    // Lines left out here come next, because the cursor stops at the last one
    // reported, so a page of long lines can't outgrow the report.
    let size = 0;
    const count = all.findIndex(
      (line) =>
        (size += Buffer.byteLength(JSON.stringify(line))) > logReportBytes,
    );
    const lines = count < 0 ? all : all.slice(0, Math.max(count, 1));
    return {
      kind: "logs",
      outcome: "ok",
      lines,
      ...(body.gap === true && { gap: true }),
      // A cursor that didn't move means more asking wouldn't help.
      ...(all.length >= limit &&
        lines.at(-1)?.cursor !== work.after && { more: true }),
      ...(lines.length < all.length && { more: true }),
    };
  } catch (error) {
    // Long lines can make a page too big to read, which would stop the stream
    // for good, so ask for fewer of them.
    if (limit > 1 && /larger than/.test(String(error)))
      return readLogs(work, key, egress, Math.max(1, Math.floor(limit / 10)));
    return { kind: "logs", outcome: "unreachable", message: clip(error) };
  }
}

export function startRunner(config: {
  url: string;
  token: string;
  directory: string;
  version?: string;
  allowPrivate?: boolean;
  pollMs?: number;
  renewMs?: number;
  retryMs?: number;
}) {
  const vault = createVault(config.directory);
  const egress: EgressOptions = { allowPrivate: config.allowPrivate };
  const running = new Set<Promise<unknown>>();
  let stopped = false;
  let lastProblem = "";
  const call = async (path: string, body: unknown) => {
    const response = await fetch(`${config.url}/api/runner${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const value = await response.json().catch(() => null);
    if (!response.ok)
      throw new Error(
        value?.error || `The application answered ${response.status}`,
      );
    return value;
  };
  const complaint = (error: unknown) => {
    const text = clip(error);
    if (text !== lastProblem) console.error(`Operations runner: ${text}`);
    lastProblem = text;
  };
  async function perform(work: RunnerWork) {
    const path = `/connections/${encodeURIComponent(work.connectionId)}`;
    // A check can outlast one lease: the contract's alone is many requests, each
    // allowed its own timeout. Renewing stops as soon as the lease is lost.
    const renewal = setInterval(() => {
      call(`${path}/renew`, { leaseToken: work.leaseToken }).catch((error) => {
        if (leaseLost(error)) clearInterval(renewal);
        else complaint(error);
      });
    }, config.renewMs ?? renewMs);
    try {
      // Checks report their own failures; a failure here lets the lease expire.
      const report = await runWork(work, vault, egress);
      // This retries through a short application restart, while the lease holds.
      for (let attempt = 0; attempt < 12 && !stopped; attempt++) {
        try {
          await call(`${path}/report`, {
            ...report,
            leaseToken: work.leaseToken,
          });
          return;
        } catch (error) {
          if (leaseLost(error)) return;
          complaint(error);
          await new Promise((done) =>
            setTimeout(done, config.retryMs ?? 5_000),
          );
        }
      }
    } finally {
      clearInterval(renewal);
    }
  }
  const loop = (async () => {
    while (!stopped) {
      try {
        const { work } = (await call("/claim", {
          protocol: runnerProtocol,
          version: config.version,
          capacity: capacity - running.size,
        })) as RunnerClaimResult;
        lastProblem = "";
        for (const item of work) {
          const task: Promise<unknown> = perform(item)
            .catch(complaint)
            .finally(() => running.delete(task));
          running.add(task);
        }
      } catch (error) {
        complaint(error);
      }
      await new Promise((done) => setTimeout(done, config.pollMs ?? pollMs));
    }
  })();
  return {
    async stop() {
      stopped = true;
      await loop;
      await Promise.allSettled(running);
    },
  };
}
