// What the operations runner does; runner/main.ts starts it. It holds the
// credentials and makes every external call, claiming jobs from the application
// over HTTP and reporting back. It has no database, opens no port, runs no agent
// or repository code and imports only the contract and the integrations'
// adapters (tests/boundaries.test.ts holds it to that), so it can run beside
// the workbench or on its own server, with only its URL and token changed.
//
// Every job is one integration's operation (integrations/adapters.ts), or one
// of the runner's own: a credential's (a project's key, a token) or its
// passkeys'. The core checks each job before its adapter runs, and gives the
// adapter a handle that adds the credential and reaches only the hosts its
// description declares, so no adapter ever holds a credential.
import { redact } from "../contract/redact.ts";
import { openSecret } from "../contract/seal.ts";
import { reportedRepository } from "../contract/platforms.ts";
import { guardedFetch, type EgressOptions } from "./egress.ts";
import {
  claimWaitMs,
  runnerProtocol,
  sourceSealId,
  type Job,
  type JobApproval,
  type JobInputs,
  type JobOutput,
  type RunnerClaimResult,
} from "../contract/runner-protocol.ts";
import {
  declaredOperations,
  describedOperations,
  sendsCredential,
  type AdapterContext,
  type Api,
  type Integration,
  type IntegrationDescription,
  type Signer,
} from "../contract/integration.ts";
import { signToken, type ContractKey } from "../docs/operations/check.mjs";
import { integrations as registered } from "../integrations/adapters.ts";
import { createVault, type Vault } from "./vault.ts";
import { createPasskeys, PasskeyRefused, type Passkeys } from "./passkeys.ts";
import { createAccess, type Access } from "./access.ts";
import { statementOf } from "./approvals.ts";
import { automaticProblem } from "../contract/operations.ts";
import { resourceKey } from "../contract/resource-key.ts";
import { runInternal, internalAdapter } from "./adapters/passkeys.ts";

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

/** What the runner runs, and where a test points a service's API. */
export interface RunnerConfig {
  /** Integrations besides the registered ones: only for tests. */
  integrations?: Integration[];
  /** Only for tests and local development, beside allow-private. */
  apiBases?: Record<string, string>;
}
/** Every integration this runner runs, by id. */
export function integrationsFor(
  config: RunnerConfig = {},
): Record<string, Integration> {
  return Object.fromEntries(
    [...registered, ...(config.integrations ?? [])].map((i) => [
      i.description.id,
      i,
    ]),
  );
}
export interface RunnerEnv {
  vault: Vault;
  passkeys: Passkeys;
  /** The owner's access grants; without them, only built-in work runs. */
  access?: Access;
  egress: EgressOptions;
  integrations: Record<string, Integration>;
  /** Where a test's stand-in for a service's API is, beside allow-private. */
  apiBases?: Record<string, string>;
  /** Reports output as it goes, for an operation such as `apply`. */
  report?: (output: JobOutput) => Promise<void>;
  retryMs?: number;
}
/**
 * Whether a read or write names exactly one target, and, when it runs under
 * a grant or approval, it's the one that was signed for. An app's address is
 * checked against the signed one; a platform resource's id is made from
 * what names it, so another resource's name can't pass as this one, and
 * naming none at all never passes. A built-in read has nothing signed, so
 * it's held to naming exactly one.
 */
function boundTo(
  job: Job,
  signed?: { connectionId: string; resourceId: string },
) {
  if (job.operation !== "read" && job.operation !== "apply") return true;
  const r = job.input.resource;
  const address =
    job.operation === "read" ? job.input.baseUrl : job.approval?.address;
  if (!r) return !!address;
  if (address) return false;
  return (
    !signed ||
    resourceKey(signed.connectionId, {
      type: r.resourceType,
      externalAccountId: r.externalAccountId,
      name: r.name,
    }) === signed.resourceId
  );
}
/**
 * The operations an integration's description lists for its adapter to
 * run, by id, or nothing when it lists none: then a resource's catalogue is
 * its own, and the service checks what's asked of it.
 */
function listedOf(d: IntegrationDescription) {
  if (!Array.isArray(d.operations)) return undefined;
  return new Map(describedOperations(d).run.map((o) => [o.id, o]));
}
/** What a job reads, by the name a grant lists it under. */
const readName = (job: Job) =>
  job.operation === "read" ? job.input.operation : job.operation;
/** Where a job goes, when its resource has an address. */
const addressOf = (job: Job) => {
  const input = job.input as { baseUrl?: unknown; url?: unknown };
  const at = input.baseUrl ?? input.url ?? job.approval?.address;
  return typeof at === "string" ? at : undefined;
};
const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
};
/** The token's own value never goes back, even if a service echoed it. */
function scrubbed<T>(value: T, token?: string): T {
  if (!token || token.length < 8 || value === undefined) return value;
  const text = JSON.stringify(value);
  return text.includes(token)
    ? JSON.parse(text.split(token).join("[redacted]"))
    : value;
}
/** Whether a description lets its API redirect a download to an address. */
export const mayDownload = (d: IntegrationDescription, to: URL) =>
  to.protocol === "https:" &&
  !to.port &&
  !!d.downloads?.some((h) =>
    h.startsWith("*.") ? to.hostname.endsWith(h.slice(1)) : to.hostname === h,
  );
/**
 * An integration's handle on its service: relative paths go to its API, the
 * credential is added as its description says, and a host it doesn't
 * declare is refused before anything is sent. `{address}` is the job's own
 * resource address, so an app reaches only itself.
 */
export function apiFor(
  d: IntegrationDescription,
  env: Pick<RunnerEnv, "egress" | "apiBases">,
  address: string | undefined,
  token: string | undefined,
): Api {
  const override = env.egress.allowPrivate ? env.apiBases?.[d.id] : undefined;
  const base = override ?? d.api;
  const named = new Set(d.hosts.filter((h) => h !== "{address}"));
  const overridden = override ? hostOf(override) : undefined;
  const own =
    d.hosts.includes("{address}") && address ? hostOf(address) : undefined;
  // A stand-in's store of downloads is beside it.
  const downloadable = (to: URL) =>
    override ? to.hostname === new URL(override).hostname : mayDownload(d, to);
  return {
    hasCredential: !sendsCredential(d) || !!token,
    async fetch(url, init = {}, options = {}) {
      const absolute = /^https?:\/\//i.test(url);
      if (!absolute && !base)
        throw new Error(`${d.name} has no API address to send ${url} to`);
      const target = new URL(
        absolute ? url : `${base!.replace(/\/+$/, "")}${url}`,
      );
      const host = target.host.toLowerCase();
      if (
        !named.has(target.hostname.toLowerCase()) &&
        host !== overridden &&
        host !== own
      )
        throw new Error(
          `${d.name} may only reach the hosts it declares, not ${target.hostname}`,
        );
      const headers = { ...init.headers };
      if ((d.auth.type === "token" || d.auth.type === "source") && token)
        headers[d.auth.header] = d.auth.scheme
          ? `${d.auth.scheme} ${token}`
          : token;
      const { download, ...limits } = options;
      return guardedFetch({
        ...env.egress,
        ...limits,
        ...(download && { handOff: downloadable }),
      })(target.toString(), { ...init, headers });
    },
  };
}
/** The project's key as a signer: it signs, and keeps its private half. */
const signerOf = (key: ContractKey): Signer => ({
  kid: key.kid,
  x: key.x,
  token: (audience, options) => signToken(key, audience, options),
});
/**
 * The sources' credential a job brought, opened for this job and its lease
 * alone; nothing when there's none, or it was sealed for anything else. It's
 * never written anywhere.
 */
async function sourceToken(
  job: Job,
  d: IntegrationDescription,
  env: RunnerEnv,
) {
  if (d.auth.type !== "source" || !job.sourceCredential) return undefined;
  try {
    const token = (
      await openSecret(
        (await env.vault.intake()).privateJwk,
        job.sourceCredential,
        sourceSealId(job),
        d.id,
      )
    ).trim();
    return /^[!-~]{8,1000}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}
/** What an adapter is given for one job: never the credential itself. */
async function contextFor(
  job: Job,
  integration: Integration,
  env: RunnerEnv,
): Promise<{
  ctx: AdapterContext;
  scrub: <T>(value: T) => T;
  version?: number;
  /** Why it has no credential, for an integration that needs one each job. */
  missing?: string;
}> {
  const d = integration.description;
  const stored =
    d.auth.type === "token" && job.credential
      ? env.vault.credential(job.credential)
      : undefined;
  const key =
    d.auth.type === "key" && job.credential
      ? env.vault.key(job.credential)
      : undefined;
  const source = await sourceToken(job, d, env);
  const token = stored?.token ?? source;
  const scrub = <T>(value: T) => scrubbed(value, token);
  const report = env.report ?? (async () => {});
  return {
    ...(d.auth.type === "source" &&
      !source && {
        missing: job.sourceCredential
          ? "The sources' credential came sealed for another job, so nothing was sent."
          : "The workbench has no credential for the projects' sources right now, so nothing was sent.",
      }),
    ctx: {
      api: apiFor(d, env, addressOf(job), token),
      ...(key && { signer: signerOf(key) }),
      report: (output) => report(scrub(output)),
      retryMs: env.retryMs ?? 2_000,
    },
    scrub,
    version: stored?.version,
  };
}
/**
 * Runs one job through its integration's adapter, or the runner's own. It
 * answers the operation's output, or nothing when the operation reported as
 * it went. Before the adapter runs, the core checks it's allowed, whatever
 * the integration: one its description declares, built in or under an access
 * grant that covers it, and a write under the owner's approval.
 */
export async function runJob(
  job: Job,
  env: RunnerEnv,
): Promise<JobOutput | void> {
  if (job.approval && job.operation !== "apply")
    throw new Error(`${job.operation} doesn't run under an approval`);
  if (job.adapter === internalAdapter) return runInternal(job, env);
  const integration = env.integrations[job.adapter];
  if (!integration) return unsupported(job, env.vault);
  const { description: d, adapter } = integration;
  // The sources' credential goes only to an integration that signs in with it.
  if (job.sourceCredential && d.auth.type !== "source")
    return refuse(
      job,
      `${d.name} doesn't sign in with the sources' credential, so nothing ran.`,
    );
  switch (job.operation) {
    case "key": {
      if (d.auth.type !== "key")
        throw new Error(`${d.name} doesn't sign in with a project's key`);
      const key = env.vault.ensureKey(job.credential ?? "");
      return { publicKey: key.x, keyId: key.kid };
    }
    case "connect":
      return inTurn(env.vault, job.credential ?? "", () =>
        connect(job.input, job.credential ?? "", integration, env),
      );
    case "disconnect":
      return inTurn(env.vault, job.credential ?? "", async () => {
        if (job.credential) env.vault.forgetCredential(job.credential);
        return { ok: true };
      });
  }
  const handler = (
    declaredOperations(d).has(job.operation)
      ? adapter.run[job.operation as keyof typeof adapter.run]
      : undefined
  ) as
    ((input: unknown, ctx: unknown) => Promise<JobOutput | void>) | undefined;
  if (!handler && job.operation !== "apply") return unsupported(job, env.vault);
  const { ctx, scrub, version, missing } = await contextFor(
    job,
    integration,
    env,
  );
  if (job.operation === "apply")
    return runApproved(job, env, ctx, integration, handler, scrub, missing);
  const listed = listedOf(d);
  if (
    job.operation === "read" &&
    listed &&
    listed.get(job.input.operation)?.kind !== "read"
  )
    return {
      outcome: "not_found",
      message: `${d.name} lists no read "${clip(job.input.operation, 64)}"`,
    };
  // Built in or granted, a read names exactly one resource.
  if (!boundTo(job))
    return refuse(job, "The job doesn't name exactly one resource");
  const free = d.builtIn;
  if (free !== "*" && !free.includes(readName(job)))
    try {
      if (!job.access)
        throw new PasskeyRefused(
          `Nothing grants access to ${readName(job)} on ${job.adapter}`,
        );
      if (!env.access)
        throw new PasskeyRefused("This runner keeps no access grants");
      if (!boundTo(job, job.access))
        throw new PasskeyRefused(
          "The job doesn't name the one resource its access covers",
        );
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
  // Nothing goes out without the credential that comes with each job.
  if (missing) return withoutCredential(job, missing);
  const output = scrub(await handler!(job.input, ctx));
  if (job.operation === "resources" && output) {
    const listed = output as JobOutput<"resources">;
    // Only the repositories asked for leave the runner.
    const wanted = job.input.repositories && new Set(job.input.repositories);
    return {
      ...listed,
      ...(wanted && {
        resources: listed.resources.filter((r) =>
          wanted.has(reportedRepository(r) ?? ""),
        ),
      }),
      // What a token can see is about the token the runner holds, so a
      // report about one since replaced is ignored. A credential that comes
      // with the job is the one the application asked with.
      credentialVersion:
        version ??
        (d.auth.type === "source"
          ? job.input.credentialVersion
          : listed.credentialVersion),
    };
  }
  return output;
}
/** Each vault's token changes still running, by connection. */
const credentialQueues = new WeakMap<Vault, Map<string, Promise<unknown>>>();
/** One connection's token changes run one after another, in arrival order. */
function inTurn<T>(
  vault: Vault,
  connectionId: string,
  change: () => Promise<T>,
) {
  let queues = credentialQueues.get(vault);
  if (!queues) credentialQueues.set(vault, (queues = new Map()));
  const before = queues.get(connectionId) ?? Promise.resolve();
  const run = before.then(change);
  const settled = run.catch(() => {});
  queues.set(connectionId, settled);
  settled.then(() => {
    if (queues.get(connectionId) === settled) queues.delete(connectionId);
  });
  return run;
}
/**
 * Stores a sealed token once its service accepts it: opened only here, for
 * its own request and integration, and checked by the adapter's `verify`
 * through a handle that adds it, before it's kept.
 */
async function connect(
  input: JobInputs["connect"],
  connectionId: string,
  { description: d, adapter }: Integration,
  env: RunnerEnv,
): Promise<JobOutput<"connect">> {
  if (d.auth.type !== "token")
    return { ok: false, error: `${d.name} doesn't sign in with a token.` };
  if (!input.sealed) return { ok: false, error: "No token was sent." };
  let token: string;
  try {
    token = (
      await openSecret(
        (await env.vault.intake()).privateJwk,
        input.sealed,
        input.requestId,
        d.id,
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
  if (!adapter.verify)
    return { ok: false, error: `This runner can't check a ${d.name} token.` };
  try {
    const accounts = await adapter.verify({
      api: apiFor(d, env, undefined, token),
      report: async () => {},
      retryMs: env.retryMs ?? 2_000,
    });
    const kept = env.vault.storeCredential(connectionId, {
      platform: d.id,
      token,
      version: input.credentialVersion,
      storedAt: new Date().toISOString(),
    });
    if (!kept)
      return {
        ok: false,
        error:
          "A newer token or a disconnect came first, so this one wasn't kept.",
      };
    return scrubbed({ ok: true, accounts }, token);
  } catch (error) {
    const message = scrubbed(clip(error, 440), token);
    return {
      ok: false,
      error:
        (error as { outcome?: string })?.outcome === "unauthorized"
          ? `The platform didn't accept this token: ${message}`
          : message,
    };
  }
}
/** A job its grant doesn't cover: answered as refused where it can be. */
function refuse(job: Job, message: string): JobOutput {
  if (job.operation === "read") return { outcome: "unauthorized", message };
  throw new Error(`Refused: ${message}`);
}
/**
 * Runs a write only under an unused, unexpired approval that covers it, for
 * any integration: the passkey's signature is checked over exactly what
 * would run, by the runner, before the adapter starts. One with no signature
 * runs only if its access grant lets every item run without asking, and the
 * service says none of them is destructive. The adapter reports each item as
 * it goes; its end is recorded as used before it's reported, so it can never
 * run again.
 */
async function runApproved(
  job: Extract<Job, { operation: "apply" }>,
  env: RunnerEnv,
  ctx: AdapterContext,
  integration: Integration,
  handler:
    ((input: unknown, ctx: unknown) => Promise<JobOutput | void>) | undefined,
  scrub: <T>(value: T) => T,
  missing?: string,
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
  if (!boundTo(job, a))
    return refused("The job doesn't name the one resource that was approved.");
  const listed = listedOf(integration.description);
  if (
    listed &&
    a.kind === "write" &&
    !a.items.every((item) => listed.get(item.operation)?.kind === "write")
  )
    return refused(
      `${integration.description.name} lists no such write, so nothing ran.`,
    );
  // Refused before it's used, so it can run once the credential is back.
  if (missing) return refused(missing);
  const statement = statementOf(a);
  let state: ReturnType<Passkeys["approve"]>;
  try {
    if (a.assertion)
      state = passkeys.approve(a.id, statement, {
        ...a.assertion,
        expiresAt: a.expiresAt,
      });
    else {
      await automatic(job, a, env, ctx, integration);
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
  const output = scrub(
    (await handler(job.input, {
      ...ctx,
      approval: { ...a, state },
    })) as JobOutput<"apply"> | void,
  );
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
  ctx: AdapterContext,
  { adapter, description }: Integration,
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
  const vet = adapter.automatic;
  const listed = listedOf(description);
  // An integration that lists its own writes says what each is, in code
  // this runner runs: none destructive, external or secret runs unasked.
  if (!vet && listed) {
    for (const item of a.items) {
      const problem = automaticProblem(listed.get(item.operation));
      if (problem) throw new PasskeyRefused(`${item.operation}: ${problem}`);
    }
    return;
  }
  if (!vet)
    throw new PasskeyRefused(
      `${job.adapter} can't confirm a write is safe to run without your approval`,
    );
  const verdict = await vet(a, ctx);
  if (verdict !== true) throw new PasskeyRefused(verdict);
}
/** A job that came without the credential its integration needs each time. */
function withoutCredential(job: Job, message: string): JobOutput {
  if (job.operation === "read")
    return { outcome: "credential_missing", message: clip(message) };
  return unsupported(job, undefined, message);
}
/** A job for an adapter or operation this runner doesn't have. */
function unsupported(
  job: Job,
  vault: Vault | undefined,
  message = `This runner doesn't know ${job.adapter}.`,
): JobOutput {
  const missing = {
    outcome: "credential_missing" as const,
    message: clip(message),
  };
  switch (job.operation) {
    case "connect":
      return { ok: false, error: missing.message };
    case "disconnect":
      if (job.credential) vault?.forgetCredential(job.credential);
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
  } & RunnerConfig,
) {
  const vault = createVault(config.directory);
  const passkeys = createPasskeys(config.directory, config.origin);
  const access = createAccess(config.directory, passkeys);
  const egress: EgressOptions = { allowPrivate: config.allowPrivate };
  const integrations = integrationsFor(config);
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
        integrations,
        apiBases: config.apiBases,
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
