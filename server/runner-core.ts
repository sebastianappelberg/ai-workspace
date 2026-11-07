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
  type BatchWork,
  type ConnectionWork,
  type PasskeyWork,
  type RunnerBatchReport,
  type RunnerClaimResult,
  type RunnerPasskeyReport,
  type RunnerReport,
  type RunnerWork,
} from "./runner-protocol.ts";
import { createVault, type Vault } from "./runner-vault.ts";
import {
  createPasskeys,
  PasskeyRefused,
  type Passkeys,
} from "./runner-passkeys.ts";
import {
  actionPath,
  actionResults,
  checkContract,
  healthChecks,
  healthProblems,
  logLines,
  logPageLimit,
  queueItems,
  queueItemsKept,
  queueList,
  queuePageLimit,
  signToken,
  signWrite,
  type ContractKey,
} from "../docs/operations/check.mjs";
import { applyStatement, idempotencyKey } from "../shared/operations.ts";

/** Checks running at once, across all connections. */
const capacity = 4;
const pollMs = 2_000;
/** Well inside the 90-second lease, so a missed renewal or two does no harm. */
const renewMs = 25_000;
/** What a page of logs may be, coming in and going on to the application. */
const logResponseBytes = 5 * 1024 * 1024;
const logReportBytes = 4 * 1024 * 1024;
/** A queue snapshot is cut to fit, item by item, like a page of logs. */
const queueReportBytes = 4 * 1024 * 1024;
/** How often one action is tried before it counts as failed. */
const actionAttempts = 3;
const leaseLost = (error: unknown) =>
  /lease is no longer valid/.test(String(error));
const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);
/** A report before its lease is added, for each kind of report. */
type Unleased<T> = T extends unknown ? Omit<T, "leaseToken"> : never;
type Report = Unleased<RunnerReport>;

export async function runWork(
  work: ConnectionWork,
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
  if (work.kind === "queues") return readQueues(work, key, egress);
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
  work: ConnectionWork & { kind: "logs" },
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

/**
 * Reads every queue the app lists, each up to the items the workbench keeps.
 * Only named fields go further, and the snapshot is cut to fit a report.
 */
async function readQueues(
  work: ConnectionWork & { kind: "queues" },
  key: ContractKey | undefined,
  egress: EgressOptions,
): Promise<Report> {
  if (!key) return { kind: "queues", outcome: "credential_missing" };
  const base = work.baseUrl.replace(/\/+$/, "");
  // A page of 100 full items can be larger than a health answer.
  const get = (path: string) =>
    signedGet(`${base}${path}`, work.baseUrl, key, {
      ...egress,
      maxBytes: logResponseBytes,
    });
  try {
    const listed = await get("/queues");
    if (listed.refused)
      return {
        kind: "queues",
        outcome: listed.refused.outcome,
        ...listed.refused.detail,
      };
    if (listed.status !== 200)
      return {
        kind: "queues",
        outcome: "unreachable",
        message: `The app answered HTTP ${listed.status}.`,
      };
    const queues = queueList(listed.body);
    if (!queues)
      return {
        kind: "queues",
        outcome: "invalid",
        message: "The app's queues don't follow the contract.",
      };
    let size = 0;
    const out = [];
    for (const queue of queues) {
      const items: NonNullable<ReturnType<typeof queueItems>> = [];
      let after: string | undefined;
      // Pages until the workbench has what it keeps, or the app has no more.
      for (let page = 0; items.length < queueItemsKept && page < 20; page++) {
        const query = new URLSearchParams({
          limit: String(queuePageLimit),
          ...(after && { after }),
        });
        const answer = await get(
          `/queues/${encodeURIComponent(queue.id)}?${query}`,
        );
        if (answer.refused)
          return {
            kind: "queues",
            outcome: answer.refused.outcome,
            ...answer.refused.detail,
          };
        if (answer.status !== 200)
          return {
            kind: "queues",
            outcome: "unreachable",
            message: `The app answered HTTP ${answer.status} for the queue ${queue.id}.`,
          };
        const found = queueItems(answer.body);
        if (!found)
          return {
            kind: "queues",
            outcome: "invalid",
            message: `The queue ${queue.id} doesn't follow the contract.`,
          };
        for (const item of found) {
          if (items.length >= queueItemsKept) break;
          // The same item twice, from a careless page, counts once.
          if (items.some((known) => known.id === item.id)) continue;
          size += Buffer.byteLength(JSON.stringify(item));
          if (size > queueReportBytes) break;
          items.push(item);
        }
        const next = answer.body?.next;
        if (
          typeof next !== "string" ||
          !next ||
          next === after ||
          size > queueReportBytes
        )
          break;
        after = next.slice(0, 500);
      }
      out.push({ ...queue, items });
    }
    return { kind: "queues", outcome: "ok", queues: out };
  } catch (error) {
    return { kind: "queues", outcome: "unreachable", message: clip(error) };
  }
}
/** Enrolls, tries or removes a passkey; the outcome and the owner's list go back. */
export function runPasskey(
  work: PasskeyWork,
  passkeys: Passkeys,
): Omit<RunnerPasskeyReport, "leaseToken"> {
  try {
    if (work.action === "register") {
      if (!work.registration) throw new PasskeyRefused("No passkey was sent");
      passkeys.register({
        requestId: work.requestId,
        expiresAt: work.expiresAt,
        name: work.name ?? "Passkey",
        registration: work.registration,
        assertion: work.assertion,
      });
    } else if (work.action === "try") {
      if (!work.assertion) throw new PasskeyRefused("No signature was sent");
      passkeys.try({
        requestId: work.requestId,
        expiresAt: work.expiresAt,
        assertion: work.assertion,
      });
    } else {
      if (!work.assertion || !work.credentialId)
        throw new PasskeyRefused(
          "Removing a passkey needs a passkey's signature",
        );
      passkeys.remove({
        requestId: work.requestId,
        expiresAt: work.expiresAt,
        credentialId: work.credentialId,
        assertion: work.assertion,
      });
    }
    return { ok: true, passkeys: passkeys.list() };
  } catch (error) {
    if (!(error instanceof PasskeyRefused)) throw error;
    return {
      ok: false,
      error: clip(error.message),
      passkeys: passkeys.list(),
    };
  }
}
type ActionOutcome = {
  status: "done" | "already_done" | "conflict" | "failed";
  message?: string;
  /** The app refused the workbench, so the rest would be refused too. */
  stop?: boolean;
};
/** Sends one action, again after a lost answer: the key makes that safe. */
async function sendAction(
  work: BatchWork,
  action: BatchWork["actions"][number],
  key: ContractKey,
  egress: EgressOptions,
  retryMs: number,
): Promise<ActionOutcome> {
  const path = actionPath(work.queue, action.itemId, action.action);
  const idempotency = idempotencyKey(work.batchId, action.index);
  let last = "";
  for (let attempt = 0; attempt < actionAttempts; attempt++) {
    if (attempt)
      await new Promise((done) => setTimeout(done, retryMs * attempt));
    try {
      const response = await guardedFetch(egress)(
        `${work.baseUrl.replace(/\/+$/, "")}${path}`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "Idempotency-Key": idempotency,
            Authorization: `Bearer ${signWrite(key, work.baseUrl, path, idempotency)}`,
          },
          body: JSON.stringify(action.reason ? { reason: action.reason } : {}),
        },
      );
      let body: any;
      try {
        body = JSON.parse(await response.text());
      } catch {}
      const message =
        typeof body?.message === "string"
          ? clip(body.message)
          : typeof body?.error?.message === "string"
            ? clip(body.error.message)
            : undefined;
      if (response.status === 200 && actionResults.includes(body?.result))
        return { status: body.result, ...(message && { message }) };
      if (response.status === 401 || response.status === 403)
        return {
          status: "failed",
          stop: true,
          message:
            body?.error?.code === "clock_skew"
              ? "The app's clock looks wrong, so it refused the workbench."
              : "The app refused the workbench's signature.",
        };
      if (response.status === 409)
        return {
          status: "conflict",
          message: message ?? "The app reported a conflict.",
        };
      if (response.status >= 400 && response.status < 500)
        return {
          status: "failed",
          message: message ?? `The app answered HTTP ${response.status}.`,
        };
      last = `The app answered HTTP ${response.status}.`;
    } catch (error) {
      last = clip(error);
    }
  }
  return { status: "failed", message: last || "The app could not be reached." };
}
/**
 * Runs a batch the owner applied. The passkey's signature is checked over
 * exactly what would be sent, by the runner, before anything is. Each result
 * reports as it happens, so a restart resumes where the batch stopped.
 */
async function runBatch(
  work: BatchWork,
  vault: Vault,
  passkeys: Passkeys,
  egress: EgressOptions,
  report: (r: Unleased<RunnerBatchReport>) => Promise<void>,
  retryMs: number,
) {
  const statement = applyStatement({
    batchId: work.batchId,
    baseUrl: work.baseUrl,
    queue: work.queue,
    items: work.actions,
    expiresAt: work.approval.expiresAt,
  });
  let state: ReturnType<Passkeys["approve"]>;
  try {
    state = passkeys.approve(work.batchId, statement, work.approval);
    // Finished already: every action was sent and its result reported, so a
    // pending one now means the application wants it sent again.
    if (state === "finished" && work.pending.length)
      throw new PasskeyRefused(
        "This batch already ran; it can't be applied again",
      );
  } catch (error) {
    if (!(error instanceof PasskeyRefused)) throw error;
    return report({
      kind: "finished",
      outcome: "refused",
      message: clip(error.message),
    });
  }
  // Its end was lost on the way: report it again, and send nothing.
  if (state === "finished") return report({ kind: "finished", outcome: "ok" });
  const key = vault.key(work.keyName);
  let stopped: string | undefined = key
    ? undefined
    : "The runner no longer has this project's key.";
  for (const index of work.pending) {
    const action = work.actions.find((a) => a.index === index);
    if (!action) continue;
    const outcome: ActionOutcome = stopped
      ? { status: "failed", message: stopped }
      : await sendAction(work, action, key!, egress, retryMs);
    if (outcome.stop) stopped = outcome.message;
    await report({
      kind: "item",
      index,
      status: outcome.status,
      ...(outcome.message && { message: outcome.message }),
    });
  }
  passkeys.finish(work.batchId, statement);
  await report({ kind: "finished", outcome: "ok" });
}

export function startRunner(config: {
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
}) {
  const vault = createVault(config.directory);
  const passkeys = createPasskeys(config.directory, config.origin);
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
  const pathOf = (work: RunnerWork) =>
    work.kind === "passkey"
      ? `/passkeys/${encodeURIComponent(work.requestId)}`
      : work.kind === "batch"
        ? `/batches/${encodeURIComponent(work.batchId)}`
        : `/connections/${encodeURIComponent(work.connectionId)}`;
  /** Reports, retrying through a short application restart while the lease holds. */
  async function send(path: string, body: object) {
    for (let attempt = 0; attempt < 12 && !stopped; attempt++) {
      try {
        await call(`${path}/report`, body);
        return;
      } catch (error) {
        if (leaseLost(error)) throw error;
        complaint(error);
        await new Promise((done) => setTimeout(done, config.retryMs ?? 5_000));
      }
    }
    throw new Error("The runner stopped before it could report");
  }
  async function perform(work: RunnerWork) {
    const path = pathOf(work);
    // A check can outlast one lease: the contract's alone is many requests, each
    // allowed its own timeout. Renewing stops as soon as the lease is lost.
    const renewal = setInterval(() => {
      call(`${path}/renew`, { leaseToken: work.leaseToken }).catch((error) => {
        if (leaseLost(error)) clearInterval(renewal);
        else complaint(error);
      });
    }, config.renewMs ?? renewMs);
    try {
      if (work.kind === "batch")
        // A lost lease stops the batch where it is; whoever holds it next resumes.
        return await runBatch(
          work,
          vault,
          passkeys,
          egress,
          (r) => send(path, { ...r, leaseToken: work.leaseToken }),
          config.retryMs ?? 2_000,
        );
      // Checks report their own failures; a failure here lets the lease expire.
      const report =
        work.kind === "passkey"
          ? runPasskey(work, passkeys)
          : await runWork(work, vault, egress);
      await send(path, { ...report, leaseToken: work.leaseToken });
    } catch (error) {
      if (!leaseLost(error)) throw error;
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
