import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { Store } from "./store.ts";
import { changeHostSettings } from "./host-update.ts";
import type { Provider } from "../shared/types.ts";
import { harnessInfo } from "../shared/harnesses.ts";
import { adapters } from "./harness/index.ts";
import {
  command,
  buildCacheLimit,
  containerPidsLimit,
  loginContainerArgs,
} from "./execution.ts";

export interface LocalConfig {
  root: string;
  envFile: string;
  port: number;
  origin: string;
  previewOrigin: string;
  dataDir: string;
  executionDir: string;
  repositoryRoot: string;
  loginHome: string;
  image: string;
  /** Finite process/thread limit passed to the worker. */
  containerPidsLimit: number;
  /** "off" unless set: this Docker also holds the developer's own builds. */
  buildCacheLimit: string;
  workerToken: string;
  runnerToken: string;
  runnerDir: string;
  codexAuthFile: string;
  claudeCredentialsFile: string;
  agyCredentialsFile: string;
  codexModel: string;
  claudeModel: string;
  agyModel: string;
  deliveryToken: string;
  /** Directory holding .env.local and the default .local state. */
  home: string;
  /** Application listen address. */
  host: string;
  /** Update the checkout as Settings say (scripts/local.ts); false freezes it. */
  autoUpdate: boolean;
  /** Open the workspace in a signed-in browser when the launcher starts. */
  openBrowser: boolean;
  /** Host where runtime containers publish ports, for a remote engine. */
  publishHost: string;
  /** Agent-facing worker address, for a remote engine. */
  workerPublicUrl: string;
  /** Loopback port range for stable preview ports, "first-last". */
  previewPorts: string;
  /** Hours between the worker's agent image update checks; 0 turns them off. */
  agentImageUpdateHours: string;
}

/** A new installation's .env.local. */
const newProfile = (autoUpdate: boolean) =>
  `# Local hosting only. This file is ignored by Git.\n# npm run local loads this profile, independently of .env and shell API keys.\nPORT=3080\nDATA_DIR=.local/workbench-data\nEXECUTION_DIR=.local/workbench-runtime\nREPOSITORY_ROOT=.local/repositories\nWORKER_TOKEN=${randomBytes(32).toString("hex")}\nAGENT_IMAGE=workspace-agent:local\n# npm run local:login stores subscription credentials at these locations.\nCODEX_AUTH_FILE=.local/login/.codex/auth.json\nCLAUDE_CREDENTIALS_FILE=.local/login/.claude/.credentials.json\nAGY_CREDENTIALS_FILE=.local/login/.gemini/antigravity-cli/antigravity-oauth-token\n# Optional initial defaults; unset models follow the worker's catalog. Change them in Settings.\nCODEX_MODEL=\nCLAUDE_MODEL=\nAGY_MODEL=\n# Optional repository-scoped GitHub token for private fetches and PR delivery.\nDELIVERY_TOKEN=\n# Update this checkout as Settings → System says; false pauses updates.\nAUTO_UPDATE=${autoUpdate}\n# Hours between the worker's checks for new Codex, Claude Code and Antigravity CLI releases (0 turns them off).\nAGENT_IMAGE_UPDATE_HOURS=\n`;

// Locations, addresses and worker resource settings may also come from the launching environment, for
// example a workbench started inside a session preview. Credentials never do.
const relocatable = [
  "DATA_DIR",
  "EXECUTION_DIR",
  "REPOSITORY_ROOT",
  "APP_ORIGIN",
  "PREVIEW_ORIGIN",
  "PUBLISH_HOST",
  "WORKER_PUBLIC_URL",
  "PREVIEW_PORTS",
  "AGENT_IMAGE_UPDATE_HOURS",
  "CONTAINER_PIDS_LIMIT",
  "BUILD_CACHE_LIMIT",
  "AUTO_UPDATE",
  "OPEN_BROWSER",
];
// Preview hostnames sit below the workspace's own, as preview.localhost does.
function previewOriginFor(origin: string) {
  const url = new URL(origin);
  url.hostname = `preview.${["127.0.0.1", "[::1]"].includes(url.hostname) ? "localhost" : url.hostname}`;
  return url.origin;
}

export function loadLocal(
  root: string,
  parent: NodeJS.ProcessEnv = process.env,
): LocalConfig {
  // WORKBENCH_HOME relocates the profile and its state, leaving the code here.
  const home = parent.WORKBENCH_HOME ? resolve(parent.WORKBENCH_HOME) : root;
  // A relocated installation runs from a checkout it does not own.
  const envFile = resolve(home, ".env.local");
  const created = existsSync(envFile) ? undefined : newProfile(home === root);
  const env: Record<string, string | undefined> = parseEnv(
    created ?? readFileSync(envFile, "utf8"),
  );
  for (const name of relocatable) if (parent[name]) env[name] = parent[name];
  // Shells may export HOST as a machine name; only an address is a listen address.
  if (parent.HOST && isIP(parent.HOST)) env.HOST = parent.HOST;
  const port = Number(env.PORT || "3080");
  if (!Number.isInteger(port) || port < 1024 || port > 65534)
    throw new Error("PORT in .env.local must be an integer from 1024 to 65534");
  if (!/^[a-f0-9]{64}$/.test(env.WORKER_TOKEN || ""))
    throw new Error(
      "WORKER_TOKEN in .env.local must contain 64 random hexadecimal characters",
    );
  if (env.HOST && !isIP(env.HOST))
    throw new Error("HOST in .env.local must be an IP address");
  if (
    env.AGENT_IMAGE_UPDATE_HOURS &&
    !/^\d{1,4}$/.test(env.AGENT_IMAGE_UPDATE_HOURS)
  )
    throw new Error(
      "AGENT_IMAGE_UPDATE_HOURS must be a whole number of hours (0 turns updates off)",
    );
  if (env.PREVIEW_PORTS && !/^\d{4,5}-\d{4,5}$/.test(env.PREVIEW_PORTS))
    throw new Error("PREVIEW_PORTS must be a range such as 41000-41999");
  const origin = new URL(env.APP_ORIGIN || `http://localhost:${port}`).origin;
  const config: LocalConfig = {
    root,
    envFile,
    port,
    origin,
    previewOrigin: env.PREVIEW_ORIGIN || previewOriginFor(origin),
    dataDir: resolve(home, env.DATA_DIR || ".local/workbench-data"),
    executionDir: resolve(
      home,
      env.EXECUTION_DIR || ".local/workbench-runtime",
    ),
    repositoryRoot: resolve(home, env.REPOSITORY_ROOT || ".local/repositories"),
    loginHome: resolve(home, ".local/login"),
    image: env.AGENT_IMAGE || "workspace-agent:local",
    containerPidsLimit: containerPidsLimit(
      env.CONTAINER_PIDS_LIMIT === undefined
        ? undefined
        : Number(env.CONTAINER_PIDS_LIMIT),
    ),
    buildCacheLimit: buildCacheLimit(env.BUILD_CACHE_LIMIT || "off"),
    workerToken: env.WORKER_TOKEN!,
    // Derived, so an existing .env.local needs no new line.
    runnerToken:
      env.RUNNER_TOKEN ||
      createHash("sha256").update(`runner:${env.WORKER_TOKEN}`).digest("hex"),
    runnerDir: resolve(home, env.RUNNER_DIR || ".local/runner"),
    codexAuthFile: resolve(
      home,
      env.CODEX_AUTH_FILE || ".local/login/.codex/auth.json",
    ),
    claudeCredentialsFile: resolve(
      home,
      env.CLAUDE_CREDENTIALS_FILE || ".local/login/.claude/.credentials.json",
    ),
    agyCredentialsFile: resolve(
      home,
      env.AGY_CREDENTIALS_FILE ||
        ".local/login/.gemini/antigravity-cli/antigravity-oauth-token",
    ),
    codexModel: env.CODEX_MODEL || "",
    claudeModel: env.CLAUDE_MODEL || "",
    agyModel: env.AGY_MODEL || "",
    deliveryToken: env.DELIVERY_TOKEN || "",
    home,
    host: env.HOST || "127.0.0.1",
    autoUpdate: env.AUTO_UPDATE !== "false",
    // Inside a workbench preview there is no browser here; its owner arrives
    // through the enclosing workbench, which vouches for them.
    openBrowser: env.OPEN_BROWSER !== "false" && !parent.WORKBENCH_OWNER_TOKEN,
    publishHost: env.PUBLISH_HOST || "",
    workerPublicUrl: env.WORKER_PUBLIC_URL || "",
    previewPorts: env.PREVIEW_PORTS || "",
    agentImageUpdateHours: env.AGENT_IMAGE_UPDATE_HOURS || "",
  };
  for (const dir of [
    resolve(home, ".local"),
    config.dataDir,
    config.executionDir,
    config.repositoryRoot,
    config.loginHome,
    ...adapters().map((adapter) => resolve(config.loginHome, adapter.homeDir)),
    config.runnerDir,
  ])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  // New installations follow releases. Without the file an installation
  // follows main, as every one from before this choice does.
  if (created && !existsSync(resolve(config.dataDir, "workbench.sqlite")))
    changeHostSettings(
      { dataDir: config.dataDir, hostUpdates: "launcher" },
      { follow: "releases" },
    );
  // Last, because a profile marks the installation as existing: one that was
  // interrupted before this starts over instead of following main.
  if (created) writeFileSync(envFile, created, { flag: "wx", mode: 0o600 });
  return config;
}

// Deliberate allowlists prevent shell API keys and cloud credentials entering either service.
export function localEnvironments(
  config: LocalConfig,
  parent: NodeJS.ProcessEnv = process.env,
) {
  const base: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "SYSTEMROOT",
    "WINDIR",
  ])
    if (parent[name]) base[name] = parent[name];
  const app: NodeJS.ProcessEnv = {
    ...base,
    NODE_ENV: "development",
    DEV_AUTH: "true",
    APP_ORIGIN: config.origin,
    PREVIEW_ORIGIN: config.previewOrigin,
    PORT: String(config.port),
    HOST: config.host,
    PUBLISH_HOST: config.publishHost,
    DATA_DIR: config.dataDir,
    WORKER_TOKEN: config.workerToken,
    RUNNER_TOKEN: config.runnerToken,
    WORKER_URL: `http://127.0.0.1:${config.port + 1}`,
    CODEX_MODEL: config.codexModel,
    CLAUDE_MODEL: config.claudeModel,
    AGY_MODEL: config.agyModel,
    LAUNCHER_UPDATES: config.autoUpdate ? "on" : "paused",
    // Set by an enclosing workbench for an installation running in its preview.
    ...(parent.WORKBENCH_OWNER_TOKEN
      ? { WORKBENCH_OWNER_TOKEN: parent.WORKBENCH_OWNER_TOKEN }
      : {}),
  };
  // The runner gets its own token and directory and none of the others'.
  const runner: NodeJS.ProcessEnv = {
    ...base,
    NODE_ENV: "development",
    WORKSPACE_URL: `http://127.0.0.1:${config.port}`,
    RUNNER_TOKEN: config.runnerToken,
    RUNNER_DIR: config.runnerDir,
    // The address the owner's browser uses, which passkeys are bound to.
    RUNNER_APP_ORIGIN: config.origin,
    ...(parent.RUNNER_ALLOW_PRIVATE_ADDRESSES === "true" && {
      RUNNER_ALLOW_PRIVATE_ADDRESSES: "true",
    }),
  };
  const worker: NodeJS.ProcessEnv = {
    ...base,
    WORKSPACE_URL: `http://127.0.0.1:${config.port}`,
    WORKER_PORT: String(config.port + 1),
    WORKER_TOKEN: config.workerToken,
    EXECUTION_DIR: config.executionDir,
    REPOSITORY_ROOT: config.repositoryRoot,
    AGENT_IMAGE: config.image,
    CONTAINER_PIDS_LIMIT: String(config.containerPidsLimit),
    BUILD_CACHE_LIMIT: config.buildCacheLimit,
    CODEX_AUTH_FILE: config.codexAuthFile,
    CLAUDE_CREDENTIALS_FILE: config.claudeCredentialsFile,
    AGY_CREDENTIALS_FILE: config.agyCredentialsFile,
    DELIVERY_TOKEN: config.deliveryToken,
    PUBLISH_HOST: config.publishHost,
    WORKER_PUBLIC_URL: config.workerPublicUrl,
    PREVIEW_PORTS: config.previewPorts,
    ...(config.agentImageUpdateHours
      ? { AGENT_IMAGE_UPDATE_HOURS: config.agentImageUpdateHours }
      : {}),
  };
  // Docker Desktop/Colima may select a non-default local context. This is not passed to containers.
  for (const name of [
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
  ])
    if (parent[name]) worker[name] = parent[name];
  return { app, worker, runner };
}

/** The system command that opens an address in the default browser. */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  wsl = platform === "linux" &&
    /microsoft/i.test(
      existsSync("/proc/version") ? readFileSync("/proc/version", "utf8") : "",
    ),
): [string, string[]] {
  // url.dll needs no shell quoting, unlike cmd's start.
  if (platform === "win32")
    return ["rundll32", ["url.dll,FileProtocolHandler", url]];
  if (platform === "darwin") return ["open", [url]];
  if (wsl) return ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

export interface Check {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}
type Runner = typeof command;
export async function localChecks(
  config: LocalConfig,
  run: Runner = command,
): Promise<Check[]> {
  const checks: Check[] = [];
  const docker = await run(
    "docker",
    ["info", "--format", "{{.ServerVersion}}"],
    { timeout: 10_000 },
  ).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  checks.push({
    name: "Docker",
    ok: docker.code === 0,
    required: true,
    detail:
      docker.code === 0
        ? `Daemon ${docker.stdout.trim()}`
        : "Start a local Docker engine, then rerun this check.",
  });
  const image =
    docker.code === 0
      ? await run("docker", ["image", "inspect", config.image], {
          timeout: 10_000,
        }).catch(() => ({ code: 1 }))
      : { code: 1 };
  checks.push({
    name: "Agent image",
    ok: image.code === 0,
    required: true,
    detail: image.code === 0 ? config.image : "Run npm run local:image.",
  });
  for (const adapter of adapters()) {
    const name = `${harnessInfo[adapter.id].name} subscription`;
    const path = config[adapter.credentials.configKey];
    let ok = false;
    try {
      ok = adapter.credentials.valid(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      /* Report missing or invalid login without exposing contents. */
    }
    checks.push({
      name,
      ok,
      // Signing in from Settings needs the worker, so a missing subscription
      // must never prevent the launcher from starting it. Either provider can
      // be used independently.
      required: false,
      detail: ok
        ? "Subscription credential format found (online validity not checked)."
        : `Sign in from Settings → Subscriptions, run npm run local:login -- ${adapter.id}, or set its credential file in .env.local.`,
    });
  }
  let models = !!config.codexModel && !!config.claudeModel && !!config.agyModel;
  let githubConnected = false;
  const database = resolve(config.dataDir, "workbench.sqlite");
  if (existsSync(database)) {
    const store = new Store(database);
    try {
      const settings = store.get("settings", "settings");
      githubConnected = !!store.get("meta", "github:credential");
      if (settings)
        models = [...Object.values(settings.providers), settings.review].every(
          (role) => !!role.model.trim(),
        );
    } finally {
      store.close();
    }
  }
  checks.push({
    name: "Models",
    ok: models,
    required: false,
    detail: models
      ? "Every provider and independent review have explicit models."
      : "Unset models default to the worker's catalog (Claude opus, Antigravity gemini-4-hydrogen, Codex's first listed model); change them in Settings.",
  });
  checks.push({
    name: "GitHub delivery",
    ok: !!config.deliveryToken || githubConnected,
    required: false,
    detail: config.deliveryToken
      ? "A delivery token is configured (online validity not checked)."
      : githubConnected
        ? "GitHub is connected through the workspace UI (online validity not checked)."
        : "Use Connect GitHub in the workspace before private clones or pull requests; DELIVERY_TOKEN is an optional override.",
  });
  return checks;
}

export const loginArgs = (
  config: LocalConfig,
  provider: Provider,
  tty: boolean,
) => loginContainerArgs(config.image, config.loginHome, provider, tty);
