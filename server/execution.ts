// Subscription login utilities shared by the trusted worker and local launcher.
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  lstatSync,
} from "node:fs";
import { dirname, resolve, relative, sep } from "node:path";
import type { Provider, Execution } from "../shared/types.ts";
export interface WorkerConfig {
  root: string;
  repositoryRoot: string;
  image: string;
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
        code: code ?? 1,
        stdout,
        stderr,
        ...(timedOut && { timedOut: true as const }),
      });
    });
    proc.stdin.end(options.input);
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
  // Exclusive creation never follows a link planted at the temporary path.
  rmSync(`${path}.tmp`, { force: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(value), {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(`${path}.tmp`, path);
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
// Both subscriptions rotate refresh tokens: once any copy refreshes, every
// older copy is revoked. The freshest copy is the only one that still works.
const subscriptions = {
  codex: {
    file: ".codex/auth.json",
    source: (config: WorkerConfig) => config.codexAuthFile,
    missing: "CODEX_AUTH_FILE must point to a subscription login",
    valid: (auth: Auth) => !auth.OPENAI_API_KEY && !!auth.tokens?.access_token,
    invalid:
      "Only Codex subscription authentication is supported; no paid API fallback",
    forHome: (auth: Auth) => ({
      auth_mode: "chatgpt",
      tokens: auth.tokens,
      last_refresh: auth.last_refresh,
    }),
    refreshedAt: (auth: Auth) => Date.parse(auth.last_refresh) || 0,
    sameAccount: (a: Auth, b: Auth) =>
      a.tokens?.account_id === b.tokens?.account_id,
    horizon: 5 * 60_000,
  },
  claude: {
    file: ".claude/.credentials.json",
    source: (config: WorkerConfig) => config.claudeCredentialsFile,
    missing: "CLAUDE_CREDENTIALS_FILE must point to a subscription login",
    valid: (auth: Auth) => !!auth.claudeAiOauth?.accessToken,
    invalid:
      "Only Claude subscription authentication is supported; no paid API fallback",
    forHome: (auth: Auth) => ({ claudeAiOauth: auth.claudeAiOauth }),
    refreshedAt: (auth: Auth) => Number(auth.claudeAiOauth?.expiresAt) || 0,
    sameAccount: () => true,
    horizon: 2 * 24 * 60 * 60_000,
  },
};
/**
 * Adopts a token the harness refreshed inside a run home as the subscription
 * login, so later runs do not start from a revoked refresh token. The home is
 * agent-writable, so only a well-formed, plausible newer login is accepted.
 */
export function returnCredentials(
  config: WorkerConfig,
  harness: Provider | "system",
  home: string,
) {
  if (harness === "system") return;
  const subscription = subscriptions[harness];
  const path = subscription.source(config);
  const login = path && readAuth(path);
  let refreshed: Auth | undefined;
  try {
    refreshed = readAuth(credentialPath(home, subscription.file), false);
  } catch {
    return;
  }
  if (!login || !refreshed || !subscription.valid(refreshed)) return;
  const at = subscription.refreshedAt(refreshed);
  if (
    at <= subscription.refreshedAt(login) ||
    at > Date.now() + subscription.horizon ||
    !subscription.sameAccount(login, refreshed)
  )
    return;
  try {
    writeAtomic(path, { ...login, ...subscription.forHome(refreshed) });
  } catch (error) {
    console.error(`Cannot save refreshed ${harness} login: ${String(error)}`);
  }
}
export function credentials(
  config: WorkerConfig,
  harness: Provider | "system",
  home: string,
) {
  if (harness === "system") return;
  const subscription = subscriptions[harness];
  const path = subscription.source(config);
  if (!path) throw new Error(subscription.missing);
  // A previous invocation in this home may hold the only valid token.
  returnCredentials(config, harness, home);
  const login = JSON.parse(readFileSync(path, "utf8"));
  if (!subscription.valid(login)) throw new Error(subscription.invalid);
  const target = credentialPath(home, subscription.file);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const current = readAuth(target, false);
  if (
    !current ||
    subscription.refreshedAt(login) > subscription.refreshedAt(current)
  )
    writeAtomic(target, subscription.forHome(login));
}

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
export function harnessArgs(
  run: { harness: Provider; model: string; effort: string; sessionId?: string },
  prompt: string,
): string[] {
  if (run.harness === "codex")
    return [
      "codex",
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
    "claude",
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
