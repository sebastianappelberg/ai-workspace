import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { Store } from "./store.ts";
import { command } from "./execution.ts";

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
  workerToken: string;
  codexAuthFile: string;
  claudeCredentialsFile: string;
  codexModel: string;
  claudeModel: string;
  deliveryToken: string;
}

export function setupLocal(root: string): string {
  const path = resolve(root, ".env.local");
  if (!existsSync(path)) {
    const token = randomBytes(32).toString("hex");
    writeFileSync(
      path,
      `# Local hosting only. This file is ignored by Git.\n# npm run local loads this profile, independently of .env and shell API keys.\nPORT=3080\nDATA_DIR=.local/workbench-data\nEXECUTION_DIR=.local/workbench-runtime\nREPOSITORY_ROOT=.local/repositories\nWORKER_TOKEN=${token}\nAGENT_IMAGE=workspace-agent:local\n# npm run local:login stores subscription credentials at these locations.\nCODEX_AUTH_FILE=.local/login/.codex/auth.json\nCLAUDE_CREDENTIALS_FILE=.local/login/.claude/.credentials.json\n# Optional initial defaults; unset models follow the worker's catalog. Change them in Settings.\nCODEX_MODEL=\nCLAUDE_MODEL=\n# Optional repository-scoped GitHub token for private fetches and PR delivery.\nDELIVERY_TOKEN=\n`,
      { flag: "wx", mode: 0o600 },
    );
  }
  return path;
}

export function loadLocal(root: string): LocalConfig {
  const envFile = setupLocal(root);
  const env = parseEnv(readFileSync(envFile, "utf8"));
  const port = Number(env.PORT || "3080");
  if (!Number.isInteger(port) || port < 1024 || port > 65534)
    throw new Error("PORT in .env.local must be an integer from 1024 to 65534");
  if (!/^[a-f0-9]{64}$/.test(env.WORKER_TOKEN || ""))
    throw new Error(
      "WORKER_TOKEN in .env.local must contain 64 random hexadecimal characters",
    );
  const config: LocalConfig = {
    root,
    envFile,
    port,
    origin: `http://localhost:${port}`,
    previewOrigin: `http://preview.localhost:${port}`,
    dataDir: resolve(root, env.DATA_DIR || ".local/workbench-data"),
    executionDir: resolve(
      root,
      env.EXECUTION_DIR || ".local/workbench-runtime",
    ),
    repositoryRoot: resolve(root, env.REPOSITORY_ROOT || ".local/repositories"),
    loginHome: resolve(root, ".local/login"),
    image: env.AGENT_IMAGE || "workspace-agent:local",
    workerToken: env.WORKER_TOKEN!,
    codexAuthFile: resolve(
      root,
      env.CODEX_AUTH_FILE || ".local/login/.codex/auth.json",
    ),
    claudeCredentialsFile: resolve(
      root,
      env.CLAUDE_CREDENTIALS_FILE || ".local/login/.claude/.credentials.json",
    ),
    codexModel: env.CODEX_MODEL || "",
    claudeModel: env.CLAUDE_MODEL || "",
    deliveryToken: env.DELIVERY_TOKEN || "",
  };
  for (const dir of [
    resolve(root, ".local"),
    config.dataDir,
    config.executionDir,
    config.repositoryRoot,
    config.loginHome,
    resolve(config.loginHome, ".codex"),
    resolve(config.loginHome, ".claude"),
  ])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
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
    DATA_DIR: config.dataDir,
    WORKER_TOKEN: config.workerToken,
    WORKER_URL: `http://127.0.0.1:${config.port + 1}`,
    CODEX_MODEL: config.codexModel,
    CLAUDE_MODEL: config.claudeModel,
  };
  const worker: NodeJS.ProcessEnv = {
    ...base,
    WORKSPACE_URL: `http://127.0.0.1:${config.port}`,
    WORKER_PORT: String(config.port + 1),
    WORKER_TOKEN: config.workerToken,
    EXECUTION_DIR: config.executionDir,
    REPOSITORY_ROOT: config.repositoryRoot,
    AGENT_IMAGE: config.image,
    CODEX_AUTH_FILE: config.codexAuthFile,
    CLAUDE_CREDENTIALS_FILE: config.claudeCredentialsFile,
    DELIVERY_TOKEN: config.deliveryToken,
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
  return { app, worker };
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
  for (const [name, path, provider] of [
    ["Codex subscription", config.codexAuthFile, "codex"],
    ["Claude subscription", config.claudeCredentialsFile, "claude"],
  ] as const) {
    let ok = false;
    try {
      const auth = JSON.parse(readFileSync(path, "utf8"));
      ok =
        provider === "codex"
          ? !!auth.tokens?.access_token && !auth.OPENAI_API_KEY
          : !!auth.claudeAiOauth?.accessToken;
    } catch {
      /* Report missing or invalid login without exposing contents. */
    }
    checks.push({
      name,
      ok,
      required: true,
      detail: ok
        ? "Subscription credential format found (online validity not checked)."
        : `Run npm run local:login -- ${provider}, or set its credential file in .env.local.`,
    });
  }
  let models = !!config.codexModel && !!config.claudeModel;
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
      ? "Both providers and independent review have explicit models."
      : "Unset models default to the worker's catalog (Claude opus, Codex's first listed model); change them in Settings.",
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

export function loginArgs(
  config: LocalConfig,
  provider: "codex" | "claude",
  tty: boolean,
): string[] {
  const args = [
    "run",
    "--rm",
    "-i",
    ...(tty ? ["-t"] : []),
    "--init",
    "--user",
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=256m",
    "-e",
    "HOME=/home/agent",
    "-e",
    "CODEX_HOME=/home/agent/.codex",
    "-e",
    "CLAUDE_CONFIG_DIR=/home/agent/.claude",
    "--mount",
    `type=bind,src=${config.loginHome},dst=/home/agent`,
    "-w",
    "/home/agent",
    config.image,
  ];
  return [
    ...args,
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

// Source files reachable through relative imports from an entry point. The
// development launcher restarts a service only when one of these changes.
export function sourceGraph(entry: string, seen = new Set<string>()) {
  const file = resolve(entry);
  if (seen.has(file) || !existsSync(file)) return seen;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(
    /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+\.tsx?)["']/g,
  ))
    sourceGraph(resolve(dirname(file), match[1]), seen);
  return seen;
}
