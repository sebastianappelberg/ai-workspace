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
  type AccountWork,
  type DiscoverWork,
  type RunnerAccountRequestReport,
  type RunnerDiscoveryReport,
  sealedOutputsBytes,
  type BatchWork,
  type ConnectionWork,
  type PasskeyWork,
  type ReadWork,
  type RunnerBatchReport,
  type RunnerClaimResult,
  type RunnerPasskeyReport,
  type RunnerReadReport,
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
  actionResults,
  bodyHash,
  catalogueBytes,
  checkContract,
  operationPath,
  operationResults,
  outputBytes,
  readCatalogue,
  sealedHeader,
  sealThumbprint,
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
import {
  applyStatement,
  idempotencyKey,
  outputKeptBytes,
} from "../shared/operations.ts";
import { openSecret } from "../shared/seal.ts";
import {
  PlatformError,
  platformApi,
  platforms as knownPlatforms,
  type Platform,
} from "./runner-platforms.ts";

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
  if (work.kind === "deployments" || work.kind === "build-log")
    return runPlatformWork(work, vault, egress, {});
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
  if (work.kind === "catalogue") return readOperations(work, key, egress);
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
/** Where each platform's API is, and which platforms this runner knows. */
export interface PlatformConfig {
  platforms?: Record<string, Platform>;
  /** Only for tests and local development, beside allow-private. */
  apiBases?: Record<string, string>;
}
const platformOf = (id: string, config: PlatformConfig) =>
  config.platforms?.[id] ?? knownPlatforms[id];
/** The token's own value never goes back, even if a platform echoed it. */
function scrubbed<T>(report: T, token?: string): T {
  if (!token || token.length < 8) return report;
  const text = JSON.stringify(report);
  return text.includes(token)
    ? JSON.parse(text.split(token).join("[redacted]"))
    : report;
}
const platformFailure = (error: unknown) => {
  if (error instanceof PlatformError)
    return { outcome: error.outcome, message: clip(error.message, 2000) };
  return { outcome: "unreachable" as const, message: clip(error, 2000) };
};
/** One platform resource's deployments, or one build's log. */
export async function runPlatformWork(
  work: Extract<ConnectionWork, { kind: "deployments" | "build-log" }>,
  vault: Vault,
  egress: EgressOptions,
  config: PlatformConfig,
): Promise<Report> {
  const platform = platformOf(work.platform, config);
  const stored = vault.account(work.accountId);
  const missing = {
    outcome: "credential_missing" as const,
    message: "The runner doesn't have this account's token.",
  };
  if (!platform || !stored)
    return work.kind === "deployments"
      ? { kind: "deployments", ...missing }
      : { kind: "build-log", deploymentId: work.deploymentId, ...missing };
  const api = platformApi(
    platform,
    stored.token,
    egress,
    egress.allowPrivate ? config.apiBases?.[platform.id] : undefined,
  );
  try {
    if (work.kind === "deployments") {
      const collected = await platform.collect(api, work);
      return scrubbed(
        {
          kind: "deployments",
          outcome: "ok",
          deployments: collected.deployments,
          ...(collected.live && { live: collected.live }),
          ...(collected.domains && { domains: collected.domains }),
          ...(collected.missing.length && { missing: collected.missing }),
        },
        stored.token,
      );
    }
    const log = await platform.buildLog(
      api,
      work,
      work.deploymentId,
      work.build,
    );
    return scrubbed(
      {
        kind: "build-log",
        deploymentId: work.deploymentId,
        outcome: "ok",
        lines: log.lines,
        ...(log.truncated && { truncated: true }),
        ...(log.incomplete && { incomplete: true }),
      },
      stored.token,
    );
  } catch (error) {
    const failure = scrubbed(platformFailure(error), stored.token);
    return work.kind === "deployments"
      ? { kind: "deployments", ...failure }
      : { kind: "build-log", deploymentId: work.deploymentId, ...failure };
  }
}
/** Each vault's account changes still running, by account. */
const accountQueues = new WeakMap<Vault, Map<string, Promise<unknown>>>();
/**
 * Stores a sealed token once the platform accepts it, or forgets one. One
 * account's changes run one after another, in the order they arrive.
 */
export function runAccount(
  work: AccountWork,
  vault: Vault,
  egress: EgressOptions,
  config: PlatformConfig,
): Promise<Omit<RunnerAccountRequestReport, "leaseToken">> {
  let queues = accountQueues.get(vault);
  if (!queues) accountQueues.set(vault, (queues = new Map()));
  const before = queues.get(work.accountId) ?? Promise.resolve();
  const run = before.then(() => changeAccount(work, vault, egress, config));
  const settled = run.catch(() => {});
  queues.set(work.accountId, settled);
  settled.then(() => {
    if (queues.get(work.accountId) === settled) queues.delete(work.accountId);
  });
  return run;
}
async function changeAccount(
  work: AccountWork,
  vault: Vault,
  egress: EgressOptions,
  config: PlatformConfig,
): Promise<Omit<RunnerAccountRequestReport, "leaseToken">> {
  const platform = platformOf(work.platform, config);
  if (work.action === "remove") {
    vault.forgetAccount(work.accountId);
    return { ok: true };
  }
  if (!platform)
    return { ok: false, error: `This runner doesn't know ${work.platform}.` };
  if (!work.sealed) return { ok: false, error: "No token was sent." };
  let token: string;
  try {
    token = (
      await openSecret(
        (await vault.intake()).privateJwk,
        work.sealed,
        work.requestId,
        work.platform,
      )
    ).trim();
  } catch {
    return {
      ok: false,
      error:
        "The runner couldn't open the token: it was sealed for another request or changed on the way. Paste it again.",
    };
  }
  if (!/^[!-~]{8,1000}$/.test(token))
    return { ok: false, error: "That doesn't look like a token." };
  try {
    const accounts = await platform.verify(
      platformApi(
        platform,
        token,
        egress,
        egress.allowPrivate ? config.apiBases?.[platform.id] : undefined,
      ),
    );
    const kept = vault.storeAccount(work.accountId, {
      platform: platform.id,
      token,
      version: work.credentialVersion,
      storedAt: new Date().toISOString(),
    });
    if (!kept)
      return {
        ok: false,
        error:
          "A newer token or a disconnect came first, so this one wasn't kept.",
      };
    return { ok: true, accounts };
  } catch (error) {
    const failure = scrubbed(platformFailure(error), token);
    return {
      ok: false,
      error:
        failure.outcome === "unauthorized"
          ? `The platform didn't accept this token: ${failure.message}`
          : failure.message,
    };
  }
}
/** Everything a stored token can see. */
export async function runDiscovery(
  work: DiscoverWork,
  vault: Vault,
  egress: EgressOptions,
  config: PlatformConfig,
): Promise<Omit<RunnerDiscoveryReport, "leaseToken">> {
  const platform = platformOf(work.platform, config);
  const stored = vault.account(work.accountId);
  const none = {
    accounts: [],
    proven: [],
    missing: [],
    resources: [],
    complete: [],
  };
  // Nothing kept: about the token the application asked about, so it
  // isn't taken for a report on one since replaced.
  if (!platform || !stored)
    return {
      credentialVersion: stored?.version ?? work.credentialVersion ?? 0,
      outcome: "credential_missing",
      message: "The runner doesn't have this account's token.",
      ...none,
    };
  try {
    const found = await platform.discover(
      platformApi(
        platform,
        stored.token,
        egress,
        egress.allowPrivate ? config.apiBases?.[platform.id] : undefined,
      ),
    );
    return scrubbed(
      { credentialVersion: stored.version, outcome: "ok", ...found },
      stored.token,
    );
  } catch (error) {
    return {
      credentialVersion: stored.version,
      ...scrubbed(platformFailure(error), stored.token),
      ...none,
    };
  }
}
/** Reads the catalogue, normalised by check.mjs: only what a form can draw. */
async function readOperations(
  work: ConnectionWork & { kind: "catalogue" },
  key: ContractKey | undefined,
  egress: EgressOptions,
): Promise<Report> {
  if (!key) return { kind: "catalogue", outcome: "credential_missing" };
  try {
    const answer = await signedGet(
      `${work.baseUrl.replace(/\/+$/, "")}/operations`,
      work.baseUrl,
      key,
      { ...egress, maxBytes: catalogueBytes },
    );
    if (answer.refused)
      return {
        kind: "catalogue",
        outcome: answer.refused.outcome,
        ...answer.refused.detail,
      };
    if (answer.status !== 200)
      return {
        kind: "catalogue",
        outcome: "unreachable",
        message: `The app answered HTTP ${answer.status} for its operations.`,
      };
    const { catalogue, problems } = readCatalogue(answer.body);
    if (!catalogue)
      return {
        kind: "catalogue",
        outcome: "invalid",
        message: clip(
          problems[0] ?? "The catalogue doesn't follow the contract.",
        ),
      };
    return {
      kind: "catalogue",
      outcome: "ok",
      ...(catalogue.sealKey && { sealKey: catalogue.sealKey }),
      operations: catalogue.operations,
    };
  } catch (error) {
    return { kind: "catalogue", outcome: "unreachable", message: clip(error) };
  }
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const fieldErrors = (value: unknown) =>
  Array.isArray(value)
    ? value
        .filter((e) => typeof e?.message === "string")
        .slice(0, 50)
        .map((e) => ({
          ...(typeof e.field === "string" && { field: e.field.slice(0, 64) }),
          message: clip(e.message),
        }))
    : undefined;
/** Runs one read. Its output goes to the application whole, up to 1 MB. */
export async function runRead(
  work: ReadWork,
  vault: Vault,
  egress: EgressOptions,
): Promise<Omit<RunnerReadReport, "leaseToken">> {
  const key = vault.key(work.keyName);
  if (!key) return { outcome: "credential_missing" };
  try {
    const path = `${operationPath(work.operation)}${work.query ? `?${work.query}` : ""}`;
    const answer = await signedGet(
      `${work.baseUrl.replace(/\/+$/, "")}${path}`,
      work.baseUrl,
      key,
      { ...egress, maxBytes: outputBytes + 1024 },
    );
    if (answer.refused)
      return { outcome: answer.refused.outcome, ...answer.refused.detail };
    const message =
      typeof answer.body?.error?.message === "string"
        ? clip(answer.body.error.message)
        : undefined;
    if (answer.status === 422)
      return {
        outcome: "invalid_input",
        message: message ?? "The app refused the input.",
        ...(fieldErrors(answer.body?.error?.fields) && {
          errors: fieldErrors(answer.body.error.fields),
        }),
      };
    if (answer.status === 404)
      return {
        outcome: "not_found",
        message: "The app doesn't offer this operation any more.",
      };
    if (answer.status !== 200)
      return {
        outcome: "unreachable",
        message: message ?? `The app answered HTTP ${answer.status}.`,
      };
    if (!isObject(answer.body?.output))
      return {
        outcome: "invalid",
        message: 'The app\'s answer has no "output" object.',
      };
    return {
      outcome: "ok",
      output: answer.body.output,
      outputBytes: Buffer.byteLength(JSON.stringify(answer.body.output)),
    };
  } catch (error) {
    return { outcome: "unreachable", message: clip(error) };
  }
}
/** An output cut to what's kept: whole top-level properties, while they fit. */
export function clipOutput(output: Record<string, unknown>, max: number) {
  const kept: Record<string, unknown> = {};
  let size = 2;
  let clipped = false;
  for (const [name, value] of Object.entries(output)) {
    const length = Buffer.byteLength(JSON.stringify({ [name]: value })) - 1;
    if (size + length > max) {
      clipped = true;
      continue;
    }
    kept[name] = value;
    size += length;
  }
  return { output: kept, clipped };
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
  status:
    "done" | "already_done" | "conflict" | "refused" | "unknown" | "failed";
  message?: string;
  errors?: { field?: string; message: string }[];
  output?: Record<string, unknown>;
  outputClipped?: boolean;
  sealed?: Record<string, string>;
  /** The app refused the workbench, so the rest would be refused too. */
  stop?: boolean;
};
/**
 * Sends one request exactly as the owner signed it, again after a lost answer:
 * the key makes that safe. Secret outputs go on only sealed; anything the app
 * sent unsealed under a secret's name is dropped.
 */
async function sendRequest(
  work: BatchWork,
  request: BatchWork["requests"][number],
  key: ContractKey,
  egress: EgressOptions,
  retryMs: number,
): Promise<ActionOutcome> {
  const idempotency = idempotencyKey(work.batchId, request.index);
  const results: readonly string[] = request.path.startsWith("/operations/")
    ? operationResults
    : actionResults;
  let last = "";
  for (let attempt = 0; attempt < actionAttempts; attempt++) {
    if (attempt)
      await new Promise((done) => setTimeout(done, retryMs * attempt));
    try {
      const response = await guardedFetch({
        ...egress,
        maxBytes: outputBytes + 64 * 1024,
      })(`${work.baseUrl.replace(/\/+$/, "")}${request.path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Idempotency-Key": idempotency,
          Authorization: `Bearer ${signWrite(key, work.baseUrl, request.path, idempotency, request.body)}`,
        },
        body: request.body,
      });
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
      if (response.status === 200 && results.includes(body?.result))
        return {
          status: body.result,
          ...(message && { message }),
          ...answered(request, body),
        };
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
      // Nothing was stored for these, and sending them again wouldn't help.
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
/** An operation's errors, output and sealed outputs, each kept to its limit. */
function answered(
  request: BatchWork["requests"][number],
  body: any,
): Partial<ActionOutcome> {
  const errors = fieldErrors(body?.errors);
  if (!isObject(body?.output)) return errors ? { errors } : {};
  const secret = new Set(request.secretOutputs ?? []);
  const sealed: Record<string, string> = {};
  const plain: Record<string, unknown> = {};
  const dropped: string[] = [];
  const tooLarge: string[] = [];
  let sealedLength = 0;
  for (const [name, value] of Object.entries(body.output)) {
    if (!secret.has(name)) plain[name] = value;
    else if (typeof value !== "string" || !sealedHeader(value))
      dropped.push(name);
    // Beyond what a report can carry: said plainly, rather than a report the
    // application refuses every time.
    else if (sealedLength + value.length > sealedOutputsBytes)
      tooLarge.push(name);
    else {
      sealed[name] = value;
      sealedLength += value.length;
    }
  }
  const { output, clipped } = clipOutput(plain, outputKeptBytes);
  return {
    ...(errors && { errors }),
    output,
    ...(clipped && { outputClipped: true }),
    ...(Object.keys(sealed).length && { sealed }),
    ...((dropped.length || tooLarge.length) && {
      errors: [
        ...(errors ?? []),
        ...(dropped.length
          ? [
              {
                message: `The app returned ${dropped.map((d) => `"${d}"`).join(", ")} unsealed, so it was discarded.`,
              },
            ]
          : []),
        ...(tooLarge.length
          ? [
              {
                message: `The app's sealed ${tooLarge.map((d) => `"${d}"`).join(", ")} went beyond the 1 MB a write's output may hold, so it was discarded.`,
              },
            ]
          : []),
      ],
    }),
  };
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
  // Rebuilt from the bytes it would send: a body changed after signing fails.
  const statement = applyStatement({
    batchId: work.batchId,
    baseUrl: work.baseUrl,
    items: work.requests.map((r) => ({
      index: r.index,
      path: r.path,
      bdh: bodyHash(r.body),
    })),
    ...(work.sealKey && { sealKey: work.sealKey }),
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
  // Secrets were sealed to the key the owner's browser was shown. Before the
  // first send, the runner reads the app's key itself: if it changed, the app
  // couldn't open them, so nothing is sent and the owner types them again.
  if (state === "start" && work.sealKey && key) {
    const current = await readOperations(
      {
        kind: "catalogue",
        connectionId: work.connectionId,
        leaseToken: "",
        baseUrl: work.baseUrl,
        keyName: work.keyName,
      },
      key,
      egress,
    );
    const thumbprint =
      current.kind === "catalogue" && current.sealKey
        ? sealThumbprint(current.sealKey)
        : undefined;
    if (thumbprint !== work.sealKey) {
      passkeys.finish(work.batchId, statement);
      return report({
        kind: "finished",
        outcome: "refused",
        message:
          current.kind === "catalogue" && current.outcome !== "ok"
            ? "The runner couldn't read the app's sealing key, so nothing was sent. Apply it again."
            : "The app's sealing key changed since you approved this, so nothing was sent. Type the secrets again.",
      });
    }
  }
  let stopped: string | undefined = key
    ? undefined
    : "The runner no longer has this project's key.";
  for (const index of work.pending) {
    const request = work.requests.find((r) => r.index === index);
    if (!request) continue;
    const outcome: ActionOutcome = stopped
      ? { status: "failed", message: stopped }
      : await sendRequest(work, request, key!, egress, retryMs);
    if (outcome.stop) stopped = outcome.message;
    const { stop: _stop, ...result } = outcome;
    await report({ kind: "item", index, ...result });
  }
  passkeys.finish(work.batchId, statement);
  await report({ kind: "finished", outcome: "ok" });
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
  } & PlatformConfig,
) {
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
        : work.kind === "account"
          ? `/account-requests/${encodeURIComponent(work.requestId)}`
          : work.kind === "discover"
            ? `/accounts/${encodeURIComponent(work.accountId)}`
            : work.kind === "read"
              ? `/reads/${encodeURIComponent(work.readId)}`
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
          : work.kind === "account"
            ? await runAccount(work, vault, egress, config)
            : work.kind === "discover"
              ? await runDiscovery(work, vault, egress, config)
              : work.kind === "deployments" || work.kind === "build-log"
                ? await runPlatformWork(work, vault, egress, config)
                : work.kind === "read"
                  ? await runRead(work, vault, egress)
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
          intakeKey: (await vault.intake()).publicKey,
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
