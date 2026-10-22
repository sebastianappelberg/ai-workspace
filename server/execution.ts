// Subscription login utilities shared by the trusted worker and local launcher.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  lstatSync,
  readdirSync,
  existsSync,
  openSync,
  fstatSync,
  closeSync,
  constants,
} from "node:fs";
import { dirname, resolve, relative, sep } from "node:path";
import { pipeline } from "node:stream";
import type { Provider, Execution } from "../shared/types.ts";
export interface WorkerConfig {
  root: string;
  repositoryRoot: string;
  image: string;
  /** Finite process/thread limit for project containers; defaults to 1024. */
  containerPidsLimit?: number;
  codexAuthFile?: string;
  claudeCredentialsFile?: string;
  deliveryToken?: string;
  /** Where runtime ports are published when the engine is remote; loopback otherwise. */
  publishHost?: string;
  /** Range of stable host ports for previews opened in their own tab. */
  previewPorts?: [number, number];
  /** Image of the session-private container engine. */
  engineImage?: string;
  /** Derives each runtime's WORKBENCH_OWNER_TOKEN (see server/auth.ts). */
  workerToken?: string;
}
/** Linux counts threads as well as processes against this container limit. */
export function containerPidsLimit(value = 1024): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error("CONTAINER_PIDS_LIMIT must be a positive safe integer");
  return value;
}
export function containerPidsArg(config: WorkerConfig): string {
  return `--pids-limit=${containerPidsLimit(config.containerPidsLimit)}`;
}
export function command(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeout?: number;
    detached?: boolean;
    onSpawn?: (child: ChildProcess) => void;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string; timedOut?: true }> {
  return new Promise((done, reject) => {
    const proc = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: options.detached,
    });
    options.onSpawn?.(proc);
    let stdout = "";
    let stderr = "";
    let inputError: Error | undefined;
    // A child can exit before consuming its input (Docker does this on errors).
    // Stream errors do not reach ChildProcess's error event.
    proc.stdin.on("error", (error) => {
      inputError = error;
      proc.kill("SIGKILL");
    });
    proc.stdout.on("data", (data) => {
      stdout = (stdout + data).slice(-1_000_000);
    });
    proc.stderr.on("data", (data) => {
      stderr = (stderr + data).slice(-100_000);
    });
    let timedOut = false;
    proc.on("error", reject);
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
    }, options.timeout || 3600_000);
    proc.on("close", (code) => {
      clearTimeout(timeout);
      done({
        code: code || (inputError ? 1 : (code ?? 1)),
        stdout,
        stderr: stderr || inputError?.message || "",
        ...(timedOut && { timedOut: true as const }),
      });
    });
    proc.stdin.end(options.input);
  });
}
/** Join two subprocesses without letting a closed pipe crash their parent. */
export function pipeCommands(
  source: ChildProcess,
  destination: ChildProcess,
  {
    timeoutMs = 3600_000,
    signal,
  }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  return new Promise((done, reject) => {
    let remaining = 2;
    let piping = true;
    let failure: Error | undefined;
    let stderr = "";
    const fail = (error: Error) => {
      failure ??= error;
      for (const child of [source, destination])
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
    };
    const finish = () => {
      if (remaining || piping) return;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      if (failure) reject(new Error(stderr.trim() || failure.message));
      else done();
    };
    const timeout = setTimeout(
      () => fail(new Error("Subprocess pipe timed out")),
      timeoutMs,
    );
    const abort = () => fail(new Error("Subprocess pipe cancelled"));
    for (const child of [source, destination]) {
      child.stderr?.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-5000);
      });
      child.stderr?.on("error", fail);
      child.once("error", fail);
      child.once("close", (code, signal) => {
        if (code !== 0)
          fail(new Error(`Subprocess exited (${signal || code})`));
        remaining--;
        finish();
      });
    }
    pipeline(source.stdout!, destination.stdin!, (error) => {
      if (error) fail(error);
      piping = false;
      finish();
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
async function checkedCommand(args: string[], runner: typeof command) {
  const result = await runner("docker", args);
  if (result.code)
    throw new Error(
      result.stderr || result.stdout || "Container command failed",
    );
  return result.stdout.trim();
}
function writeAtomic(path: string, value: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
function credentialPath(home: string, file: string): string {
  const root = resolve(home);
  let path = root;
  for (const part of file.split("/")) {
    path = resolve(path, part);
    try {
      const info = lstatSync(path);
      if (info.isSymbolicLink() || !(info.isFile() || info.isDirectory()))
        throw new Error("Unsafe provider credential path");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return path;
}
type Auth = Record<string, any>;
const readAuth = (path: string, owned = true): Auth | undefined => {
  try {
    // Run homes are agent-writable; never follow a link out of one.
    if (!owned && lstatSync(path).isSymbolicLink()) return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};
/**
 * Reads a credential file from a home its agent can still change. Each step
 * opens one name relative to the previous directory descriptor, refusing
 * symbolic links, so a directory swapped during traversal cannot redirect the
 * read. Linux reaches a descriptor's directory through /proc; elsewhere there
 * is no live read and the refresh is adopted once the run stops.
 */
function readRunningAuth(home: string, file: string): Auth | undefined {
  if (process.platform !== "linux") return undefined;
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const opened: number[] = [];
  const open = (path: string, flags: number) => {
    const fd = openSync(path, flags | O_RDONLY | O_NOFOLLOW);
    opened.push(fd);
    return fd;
  };
  try {
    const parts = file.split("/");
    let directory = open(resolve(home), O_DIRECTORY);
    for (const part of parts.slice(0, -1))
      directory = open(`/proc/self/fd/${directory}/${part}`, O_DIRECTORY);
    const fd = open(`/proc/self/fd/${directory}/${parts.at(-1)}`, O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1_000_000) return;
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    return undefined;
  } finally {
    for (const fd of opened.reverse()) closeSync(fd);
  }
}
// The unverified `exp` claim of a JWT access token, used only to time refreshes.
function tokenExpiry(token: unknown): number {
  try {
    const exp = JSON.parse(
      Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"),
    ).exp;
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}
// Expiry is a plausibility check, not an ordering of logins. Refresh writeback
// must belong to the exact shared login supplied to that invocation.
const subscriptions = {
  codex: {
    file: ".codex/auth.json",
    source: (config: WorkerConfig) => config.codexAuthFile,
    missing: "CODEX_AUTH_FILE must point to a subscription login",
    valid: (auth: Auth) =>
      !auth.OPENAI_API_KEY &&
      typeof auth.tokens?.access_token === "string" &&
      !!auth.tokens.access_token,
    invalid:
      "Only Codex subscription authentication is supported; no paid API fallback",
    forHome: (auth: Auth) => ({
      auth_mode: "chatgpt",
      tokens: auth.tokens,
      last_refresh: auth.last_refresh,
    }),
    refreshedAt: (auth: Auth) => Date.parse(auth.last_refresh) || 0,
    expiresAt: (auth: Auth) => tokenExpiry(auth.tokens?.access_token),
    sameAccount: (a: Auth, b: Auth) =>
      a.tokens?.account_id === b.tokens?.account_id,
    horizon: 5 * 60_000,
  },
  claude: {
    file: ".claude/.credentials.json",
    source: (config: WorkerConfig) => config.claudeCredentialsFile,
    missing: "CLAUDE_CREDENTIALS_FILE must point to a subscription login",
    valid: (auth: Auth) =>
      typeof auth.claudeAiOauth?.accessToken === "string" &&
      !!auth.claudeAiOauth.accessToken,
    invalid:
      "Only Claude subscription authentication is supported; no paid API fallback",
    forHome: (auth: Auth) => ({ claudeAiOauth: auth.claudeAiOauth }),
    refreshedAt: (auth: Auth) => Number(auth.claudeAiOauth?.expiresAt) || 0,
    expiresAt: (auth: Auth) => Number(auth.claudeAiOauth?.expiresAt) || 0,
    sameAccount: (a: Auth, b: Auth) =>
      !a.claudeAiOauth?.accountUuid ||
      a.claudeAiOauth.accountUuid === b.claudeAiOauth?.accountUuid,
    horizon: 2 * 24 * 60 * 60_000,
  },
};
function plausibleRefresh(harness: Provider, login: Auth, refreshed: Auth) {
  const subscription = subscriptions[harness];
  const at = subscription.refreshedAt(refreshed);
  return (
    Number.isFinite(at) &&
    at > 0 &&
    !(harness === "claude" && at <= Date.now()) &&
    at <= Date.now() + subscription.horizon &&
    !(
      harness === "claude" &&
      (typeof refreshed.claudeAiOauth?.refreshToken !== "string" ||
        !refreshed.claudeAiOauth.refreshToken)
    ) &&
    subscription.sameAccount(login, refreshed)
  );
}
type Receipt = {
  version: 1 | 2;
  harness: Provider;
  home: string;
  source: string;
  generation: string;
  // Missing lifecycle fields are legacy receipts, recoverable only after the
  // worker has stopped all of its orphan agent and probe containers.
  container?: string;
  terminated?: boolean;
};
export type CredentialOutcome =
  | "supplied"
  | "adopted"
  | "unchanged"
  | "no_receipt"
  | "shared_login_changed"
  | "invalid_refresh"
  | "termination_unconfirmed"
  | "writeback_failed"
  // A running invocation's refresh became the shared login.
  | "adopted_running"
  // Another invocation is refreshing the shared login; this one waits for it.
  | "awaiting_refresh";
export type CredentialReport = (outcome: CredentialOutcome) => void;
// These fingerprints stay in trusted runtime storage; never send them to
// diagnostics, agent homes, provider arguments, or logs.
function fingerprint(value: unknown): string {
  const stable = (v: any): any =>
    v && typeof v === "object"
      ? Array.isArray(v)
        ? v.map(stable)
        : Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, stable(v[k])]),
          )
      : v;
  return createHash("sha256")
    .update(JSON.stringify(stable(value)))
    .digest("hex");
}
function receiptFile(config: WorkerConfig, harness: Provider, home: string) {
  const inside = relative(resolve(config.root), resolve(home));
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`))
    throw new Error("Provider home must be inside the worker runtime");
  const directory = resolve(config.root, "subscription-receipts");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink())
    throw new Error("Unsafe subscription receipt directory");
  return resolve(directory, `${fingerprint([harness, resolve(home)])}.json`);
}
function readReceipt(file: string): Receipt | undefined {
  if (!existsSync(file)) return;
  if (lstatSync(file).isSymbolicLink())
    throw new Error("Unsafe subscription receipt");
  let value: any;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Unreadable subscription receipt");
  }
  if (value.version !== 1 && value.version !== 2)
    throw new Error("Unsupported subscription receipt version");
  if (
    !["claude", "codex"].includes(value.harness) ||
    typeof value.home !== "string" ||
    typeof value.source !== "string" ||
    (value.container !== undefined &&
      (typeof value.container !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(value.container))) ||
    (value.terminated !== undefined && typeof value.terminated !== "boolean") ||
    !/^[a-f0-9]{64}$/.test(value.generation)
  )
    throw new Error("Invalid subscription receipt");
  return value;
}
export function credentialGeneration(
  config: WorkerConfig,
  harness: Provider | "system",
) {
  if (harness === "system") return;
  const rule = subscriptions[harness],
    path = rule.source(config);
  const login = path && readAuth(path);
  return login && rule.valid(login)
    ? fingerprint(rule.forHome(login))
    : undefined;
}
/**
 * Adopts a token the harness refreshed inside a run home as the subscription
 * login, so later runs do not start from a revoked refresh token. The home is
 * agent-writable, so accept only plausible credentials from a receipted run
 * whose supplied shared login has not been replaced.
 */
export function returnCredentials(
  config: WorkerConfig,
  harness: Provider | "system",
  home: string,
): CredentialOutcome {
  if (harness === "system") return "unchanged";
  const subscription = subscriptions[harness];
  const path = subscription.source(config);
  let file: string | undefined;
  try {
    file = receiptFile(config, harness, home);
    const receipt = readReceipt(file);
    if (!receipt) return "no_receipt";
    if (receipt.terminated !== true) return "termination_unconfirmed";
    const login = path && readAuth(path);
    if (
      !login ||
      !path ||
      resolve(path) !== receipt.source ||
      receipt.harness !== harness ||
      resolve(home) !== receipt.home ||
      fingerprint(subscription.forHome(login)) !== receipt.generation
    ) {
      rmSync(file, { force: true });
      return "shared_login_changed";
    }
    const refreshed = readAuth(credentialPath(home, subscription.file), false);
    if (!refreshed || !subscription.valid(refreshed)) {
      rmSync(file, { force: true });
      return "invalid_refresh";
    }
    if (fingerprint(subscription.forHome(refreshed)) === receipt.generation) {
      rmSync(file, { force: true });
      return "unchanged";
    }
    if (!plausibleRefresh(harness, login, refreshed)) {
      rmSync(file, { force: true });
      return "invalid_refresh";
    }
    // Recheck immediately before replacement; another process may have signed
    // in while the private copy was being read. Never log either generation.
    if (credentialGeneration(config, harness) !== receipt.generation) {
      rmSync(file, { force: true });
      return "shared_login_changed";
    }
    writeAtomic(path, { ...login, ...subscription.forHome(refreshed) });
    rmSync(file, { force: true });
    return "adopted";
  } catch {
    // Keep the receipt so startup can retry a failed persistence operation.
    return "writeback_failed";
  }
}
/**
 * Adopts a refresh while its invocation still runs. Refresh tokens rotate, so
 * every other run would otherwise start from a revoked token until this one
 * exits. The same fences as returnCredentials apply, and the refresh must be
 * newer than the shared login; a copy that is unreadable or implausible may be
 * partly written and is checked again later. Returns the adopted generation.
 */
export function adoptRunningCredentials(
  config: WorkerConfig,
  harness: Provider,
  home: string,
): string | undefined {
  const subscription = subscriptions[harness];
  const path = subscription.source(config);
  try {
    const file = receiptFile(config, harness, home);
    const receipt = readReceipt(file);
    const login = path && readAuth(path);
    if (
      !receipt ||
      receipt.terminated !== false ||
      !login ||
      !path ||
      resolve(path) !== receipt.source ||
      receipt.harness !== harness ||
      resolve(home) !== receipt.home ||
      fingerprint(subscription.forHome(login)) !== receipt.generation
    )
      return;
    const refreshed = readRunningAuth(home, subscription.file);
    if (!refreshed || !subscription.valid(refreshed)) return;
    const generation = fingerprint(subscription.forHome(refreshed));
    if (
      generation === receipt.generation ||
      !plausibleRefresh(harness, login, refreshed) ||
      subscription.refreshedAt(refreshed) <= subscription.refreshedAt(login) ||
      credentialGeneration(config, harness) !== receipt.generation
    )
      return;
    // Shared login first: if the receipt update is lost, recovery sees a
    // changed shared login and keeps it rather than reverting it.
    writeAtomic(path, { ...login, ...subscription.forHome(refreshed) });
    writeAtomic(file, { ...receipt, version: 2, generation });
    return generation;
  } catch {
    // The receipt stays; termination writeback and recovery retry adoption.
    return;
  }
}
export function credentials(
  config: WorkerConfig,
  harness: Provider | "system",
  home: string,
  report?: CredentialReport,
  lifecycle: Pick<Receipt, "container" | "terminated"> = { terminated: false },
) {
  if (harness === "system") return;
  const subscription = subscriptions[harness];
  const path = subscription.source(config);
  if (!path) throw new Error(subscription.missing);
  // Recovery is allowed only with a trusted receipt, never by later expiry.
  const returned = returnCredentials(config, harness, home);
  report?.(returned);
  if (returned === "termination_unconfirmed")
    throw new Error("Cannot confirm previous subscription container stopped");
  if (returned === "writeback_failed")
    throw new Error("Subscription credential writeback failed");
  const login = readAuth(path);
  if (!login) throw new Error("Subscription login is missing or unreadable");
  if (!subscription.valid(login)) throw new Error(subscription.invalid);
  const target = credentialPath(home, subscription.file);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const generation = fingerprint(subscription.forHome(login));
  const file = receiptFile(config, harness, home);
  // Refuse a newer/invalid receipt before overwriting either it or the home.
  readReceipt(file);
  writeAtomic(target, subscription.forHome(login));
  writeAtomic(file, {
    version: 2,
    harness,
    home: resolve(home),
    source: resolve(path),
    generation,
    ...lifecycle,
  } satisfies Receipt);
  report?.("supplied");
  return generation;
}

// A home is exclusive while its invocation runs; independent homes still run
// concurrently. The durable receipt handles worker replacement and failed stops.
const activeCredentialHomes = new Set<string>();
function markCredentialsTerminated(
  config: WorkerConfig,
  harness: Provider,
  home: string,
) {
  const file = receiptFile(config, harness, home);
  const receipt = readReceipt(file);
  if (receipt) writeAtomic(file, { ...receipt, version: 2, terminated: true });
}

async function recoverReceipt(
  config: WorkerConfig,
  harness: Provider,
  home: string,
  stopContainer = stopSubscriptionContainer,
  legacyStopped = false,
): Promise<CredentialOutcome> {
  const receipt = readReceipt(receiptFile(config, harness, home));
  if (receipt && receipt.terminated !== true) {
    try {
      if (receipt.container) await stopContainer(receipt.container);
      else if (
        !legacyStopped ||
        receipt.version !== 1 ||
        receipt.terminated !== undefined
      )
        return "termination_unconfirmed";
      markCredentialsTerminated(config, harness, home);
    } catch {
      return "termination_unconfirmed";
    }
  }
  return returnCredentials(config, harness, home);
}

export async function recoverHomeCredentials(
  config: WorkerConfig,
  harness: Provider,
  home: string,
  stopContainer = stopSubscriptionContainer,
  legacyStopped = false,
): Promise<CredentialOutcome> {
  const key = receiptFile(config, harness, home);
  if (activeCredentialHomes.has(key)) return "termination_unconfirmed";
  activeCredentialHomes.add(key);
  try {
    return await recoverReceipt(
      config,
      harness,
      home,
      stopContainer,
      legacyStopped,
    );
  } finally {
    activeCredentialHomes.delete(key);
  }
}

export interface CredentialTiming {
  /** How often a running invocation's home is checked for a refresh. */
  pollMs: number;
  /** Longest wait for another invocation's refresh before going ahead. */
  waitMs: number;
  /** A shared access token this close to expiry is refreshed by one run at a time. */
  dueMs: number;
}
export const credentialTiming: CredentialTiming = {
  pollMs: 2000,
  waitMs: 60_000,
  dueMs: 5 * 60_000,
};
// The invocation per provider expected to refresh a due shared login. Others
// wait for its refresh instead of spending the same rotating refresh token.
const refreshing = new Map<Provider, { key: string; generation: string }>();
function refreshDue(config: WorkerConfig, harness: Provider, dueMs: number) {
  const subscription = subscriptions[harness];
  const path = subscription.source(config);
  const login = path && readAuth(path);
  const at = login ? subscription.expiresAt(login) : 0;
  return at > 0 && at - Date.now() < dueMs;
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Waits until the shared login no longer has `generation`; false on timeout. */
async function sharedLoginChanges(
  config: WorkerConfig,
  harness: Provider,
  generation: string,
  timing: CredentialTiming,
  interrupted?: () => boolean,
) {
  for (const deadline = Date.now() + timing.waitMs; ; ) {
    if (credentialGeneration(config, harness) !== generation) return true;
    if (Date.now() >= deadline || interrupted?.()) return false;
    await pause(Math.min(timing.pollMs, Math.max(1, deadline - Date.now())));
  }
}
/** Takes the provider's refresh turn when its shared login is due. False while
 * another invocation holds the turn for the current shared login. */
function takeRefreshTurn(
  config: WorkerConfig,
  harness: Provider,
  key: string,
  dueMs: number,
) {
  const generation = credentialGeneration(config, harness);
  if (!generation || !refreshDue(config, harness, dueMs)) return true;
  const holder = refreshing.get(harness);
  if (holder && holder.key !== key && holder.generation === generation)
    return false;
  refreshing.set(harness, { key, generation });
  return true;
}
/** Waits a bounded time for the refresh turn; then goes ahead without it. */
async function awaitRefreshTurn(
  config: WorkerConfig,
  harness: Provider,
  key: string,
  timing: CredentialTiming,
  interrupted?: () => boolean,
) {
  for (const deadline = Date.now() + timing.waitMs; ; ) {
    await pause(Math.min(timing.pollMs, Math.max(1, deadline - Date.now())));
    if (
      takeRefreshTurn(config, harness, key, timing.dueMs) ||
      Date.now() >= deadline ||
      interrupted?.()
    )
      return;
  }
}
function releaseRefreshTurn(harness: Provider | "system", key?: string) {
  if (harness !== "system" && key && refreshing.get(harness)?.key === key)
    refreshing.delete(harness);
}

/** Normal returns must mean the provider container has terminated. On exceptions
 * stop it first. While it runs, only a plausible newer refresh is adopted (see
 * adoptRunningCredentials); everything else waits for termination. */
export async function runWithCredentials<T>(
  config: WorkerConfig,
  harness: Provider | "system",
  home: string,
  run: (attempt: number) => Promise<T>,
  options: {
    container?: string;
    stop?: () => Promise<void>;
    stopContainer?: (name: string) => Promise<void>;
    report?: CredentialReport;
    retry?: (value: T) => boolean;
    interrupted?: () => boolean;
    timing?: Partial<CredentialTiming>;
  } = {},
): Promise<T> {
  const timing = { ...credentialTiming, ...options.timing };
  const report: CredentialReport = (outcome) => {
    try {
      options.report?.(outcome);
    } catch {
      console.error("Subscription credential reporting failed");
    }
  };
  const key =
    harness === "system" ? undefined : receiptFile(config, harness, home);
  if (key && activeCredentialHomes.has(key))
    throw new Error("Subscription provider home is already in use");
  if (key) activeCredentialHomes.add(key);
  try {
    // Do not reseed or read a pending refresh until its recorded container stops.
    const pending = key && readReceipt(key);
    if (pending && pending.terminated !== true) {
      const outcome = await recoverReceipt(
        config,
        harness as Provider,
        home,
        options.stopContainer,
      );
      report(outcome);
      if (
        outcome === "termination_unconfirmed" ||
        outcome === "writeback_failed"
      )
        throw new Error("Cannot recover previous subscription invocation");
    }
    for (let attempt = 0; ; attempt++) {
      if (options.interrupted?.())
        throw new Error("Provider invocation interrupted");
      // Synchronous unless it must wait, so the run starts in this tick.
      if (
        harness !== "system" &&
        key &&
        !takeRefreshTurn(config, harness, key, timing.dueMs)
      ) {
        report("awaiting_refresh");
        await awaitRefreshTurn(
          config,
          harness,
          key,
          timing,
          options.interrupted,
        );
        // A stop during the wait found no container; never start one after it.
        if (options.interrupted?.())
          throw new Error("Provider invocation interrupted");
      }
      let generation = credentials(config, harness, home, report, {
        container: options.container,
        terminated: false,
      });
      let watch: ReturnType<typeof setInterval> | undefined;
      let terminated = false;
      let result: T;
      try {
        if (harness !== "system")
          watch = setInterval(() => {
            const adopted = adoptRunningCredentials(config, harness, home);
            if (!adopted) return;
            generation = adopted;
            releaseRefreshTurn(harness, key);
            report("adopted_running");
          }, timing.pollMs);
        result = await run(attempt);
        terminated = true;
      } catch (error) {
        clearInterval(watch);
        try {
          if (options.stop) {
            await options.stop();
            terminated = true;
          }
        } catch {
          /* Retain the active receipt and the original error. */
        }
        if (!terminated) report("termination_unconfirmed");
        throw error;
      } finally {
        clearInterval(watch);
        releaseRefreshTurn(harness, key);
        if (terminated) {
          try {
            if (harness !== "system")
              markCredentialsTerminated(config, harness, home);
            report(returnCredentials(config, harness, home));
          } catch {
            report("writeback_failed");
          }
        }
      }
      // A run that failed before inference because its refresh token was
      // spent waits for the run that refreshed it, then starts again.
      if (
        attempt >= 2 ||
        harness === "system" ||
        !generation ||
        options.interrupted?.() ||
        !options.retry?.(result)
      )
        return result;
      if (credentialGeneration(config, harness) === generation) {
        report("awaiting_refresh");
        if (
          !(await sharedLoginChanges(
            config,
            harness,
            generation,
            timing,
            options.interrupted,
          ))
        )
          return result;
      }
      if (!credentialGeneration(config, harness) || options.interrupted?.())
        return result;
    }
  } finally {
    releaseRefreshTurn(harness, key);
    if (key) activeCredentialHomes.delete(key);
  }
}

/**
 * Replaces the shared subscription login with the one a login container just
 * wrote into its private home. Runs still holding the previous login see that
 * it changed and never write their copies back over this one.
 */
export function installLogin(
  config: WorkerConfig,
  harness: Provider,
  home: string,
) {
  const subscription = subscriptions[harness];
  const path = subscription.source(config);
  if (!path) throw new Error(subscription.missing);
  const login = readAuth(credentialPath(home, subscription.file), false);
  if (!login) throw new Error("Sign-in finished without saving a login");
  if (!subscription.valid(login)) throw new Error(subscription.invalid);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeAtomic(path, login);
}
/** A harness's own sign-in in a container that sees only its login home. */
export function loginContainerArgs(
  image: string,
  home: string,
  provider: Provider,
  tty: boolean,
  extra: string[] = [],
): string[] {
  return [
    "run",
    "--rm",
    "-i",
    ...(tty ? ["-t"] : []),
    ...extra,
    "--init",
    "--user",
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=256m",
    "-e",
    "HOME=/home/agent",
    "-e",
    "CODEX_HOME=/home/agent/.codex",
    "-e",
    "CLAUDE_CONFIG_DIR=/home/agent/.claude",
    "--mount",
    `type=bind,src=${home},dst=/home/agent`,
    "-w",
    "/home/agent",
    image,
    ...(provider === "codex"
      ? [
          "codex",
          "login",
          "--device-auth",
          "-c",
          'cli_auth_credentials_store="file"',
        ]
      : ["claude", "auth", "login", "--claudeai"]),
  ];
}
export function discardHomeCredentials(harness: Provider, home: string) {
  rmSync(credentialPath(home, subscriptions[harness].file), { force: true });
}

export function subscriptionContainer(config: WorkerConfig, home: string) {
  return {
    name: `workbench-probe-${fingerprint(home).slice(0, 16)}-${randomUUID()}`,
    labels: [
      "--label",
      `workbench.worker=${createHash("sha256").update(config.root).digest("hex").slice(0, 16)}`,
      "--label",
      "workbench.role=subscription-probe",
    ],
  };
}
export async function stopSubscriptionContainer(
  name: string,
  runner = command,
) {
  const result = await runner("docker", ["stop", "--time", "10", name], {
    timeout: 20_000,
  });
  if (
    result.timedOut ||
    (result.code && !/No such container/i.test(result.stderr))
  ) {
    // The daemon can finish stopping after a slow client times out. Confirm
    // its actual state before rejecting recovery; never infer termination
    // from the client exit alone.
    const state = await runner(
      "docker",
      ["inspect", "--format", "{{.State.Running}}", name],
      { timeout: 20_000 },
    );
    if (
      !state.timedOut &&
      ((!state.code && state.stdout.trim() === "false") ||
        (state.code && /No such (?:container|object)/i.test(state.stderr)))
    )
      return;
    throw new Error("Cannot confirm subscription container stopped");
  }
}

// Called only after orphan agent containers are stopped. Receipt storage is
// outside every mounted provider home and is never included in diagnostics.
export async function recoverCredentials(
  config: WorkerConfig,
  report: (harness: Provider, outcome: CredentialOutcome) => void,
  options: {
    stopContainer?: (name: string) => Promise<void>;
    legacyStopped?: boolean;
  } = {},
) {
  const directory = resolve(config.root, "subscription-receipts");
  if (!existsSync(directory)) return;
  if (lstatSync(directory).isSymbolicLink())
    throw new Error("Unsafe subscription receipt directory");
  for (const name of readdirSync(directory).filter((n) =>
    /^[a-f0-9]{64}\.json$/.test(n),
  )) {
    const receipt = readReceipt(resolve(directory, name));
    if (!receipt) continue;
    if (
      receiptFile(config, receipt.harness, receipt.home) !==
      resolve(directory, name)
    )
      throw new Error("Invalid subscription receipt home");
    report(
      receipt.harness,
      await recoverHomeCredentials(
        config,
        receipt.harness,
        receipt.home,
        options.stopContainer,
        options.legacyStopped,
      ),
    );
  }
}

// Credential-bearing probes run only the harness, never project code, so their
// /tmp stays noexec; containers that build project code use projectTmpfs.
export function isolationArgs(
  config: WorkerConfig,
  directory: string,
  home: string,
  context: string,
  writable: boolean,
) {
  return [
    "--init",
    "--user",
    `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=256",
    "--memory=1536m",
    "--cpus=1.5",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,noexec,size=512m",
    "--network=bridge",
    "-e",
    "HOME=/home/agent",
    "-e",
    "CODEX_HOME=/home/agent/.codex",
    "-e",
    "CLAUDE_CONFIG_DIR=/home/agent/.claude",
    "--mount",
    `type=bind,src=${directory},dst=/repo${writable ? "" : ",readonly"}`,
    "--mount",
    `type=bind,src=${home},dst=/home/agent`,
    "--mount",
    `type=bind,src=${context},dst=/context,readonly`,
    "-w",
    "/repo",
  ];
}
// Agent and review containers mount the project-writable toolchains cache, and
// repository code runs in them. The harness and its interpreter therefore
// start from the image's read-only paths and are never looked up on PATH.
export const harnessCommands: Record<Provider, string[]> = {
  codex: ["/usr/local/bin/node", "/usr/local/bin/codex"],
  claude: ["/usr/local/bin/claude"],
};
export function harnessArgs(
  run: { harness: Provider; model: string; effort: string; sessionId?: string },
  prompt: string,
): string[] {
  if (run.harness === "codex")
    return [
      ...harnessCommands.codex,
      "exec",
      ...(run.sessionId ? ["resume", run.sessionId] : []),
      "--ignore-user-config",
      "--ignore-rules",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      "--model",
      run.model,
      "-c",
      `model_reasoning_effort=${JSON.stringify(run.effort)}`,
      "-c",
      "features.multi_agent=false",
      prompt,
    ];
  return [
    ...harnessCommands.claude,
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    run.model,
    "--effort",
    run.effort,
    "--dangerously-skip-permissions",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--disallowedTools",
    "Agent,Task",
    ...(run.sessionId ? ["--resume", run.sessionId] : []),
    "--",
    prompt,
  ];
}
