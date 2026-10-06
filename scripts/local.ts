import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadLocal,
  localChecks,
  localEnvironments,
  loginArgs,
} from "../server/local.ts";
import {
  agentRevision,
  latestVersions,
  verifyAdapters,
} from "../server/harnesses.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const action = process.argv[2] || "start";
const config = loadLocal(root);
const env = localEnvironments(config);
// Node refuses to spawn npm.cmd directly on Windows (EINVAL), so prefer the npm
// CLI script npm run exposes and fall back to a shell there.
const npmCli = process.env.npm_execpath;
const npm = npmCli?.endsWith(".js")
  ? { executable: process.execPath, args: [npmCli] }
  : { executable: "npm", args: [] };
function foreground(
  executable: string,
  args: string[],
  environment = env.worker,
) {
  return new Promise<void>((done, reject) => {
    const child = spawn(executable, args, {
      cwd: root,
      env: environment,
      stdio: "inherit",
      shell: process.platform === "win32" && executable === "npm",
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? done()
        : reject(new Error(`${executable} exited with code ${code}`)),
    );
  });
}
async function freePort(withAgents: boolean) {
  for (const port of [config.port, ...(withAgents ? [config.port + 1] : [])])
    await new Promise<void>((done, reject) => {
      const probe = createServer();
      probe.once("error", (error) =>
        reject(
          new Error(
            `Port ${port} is unavailable. Stop the existing instance or change PORT in .env.local. (${(error as NodeJS.ErrnoException).code})`,
          ),
        ),
      );
      probe.listen(port, "127.0.0.1", () => probe.close(() => done()));
    });
}
// A build older than its frontend sources serves a UI that no longer matches
// the API (for example after a pull), so rebuild rather than reuse it.
function buildStale() {
  const built = resolve(root, "dist/index.html");
  if (!existsSync(built)) return true;
  const builtAt = statSync(built).mtimeMs;
  const newer = (path: string): boolean => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory()) return stat.mtimeMs > builtAt;
    return readdirSync(path).some((name) => newer(resolve(path, name)));
  };
  return [
    "web",
    "shared",
    "index.html",
    "vite.config.ts",
    "package-lock.json",
  ].some((path) => newer(resolve(root, path)));
}
async function start(withAgents: boolean) {
  // Check before touching the database or launching a worker belonging to another instance.
  await freePort(withAgents);
  if (withAgents) {
    const checks = await localChecks(config);
    for (const check of checks)
      console.log(
        `${check.ok ? "OK" : check.required ? "NEEDS SETUP" : "OPTIONAL"}  ${check.name}: ${check.detail}`,
      );
    if (checks.some((check) => check.required && !check.ok))
      throw new Error(
        "Agent setup is incomplete. Run npm run local for the workspace, finish setup, then retry npm run local:agents.",
      );
  }
  if (buildStale()) {
    console.log("Building the local application…");
    await foreground(npm.executable, [...npm.args, "run", "build"], env.app);
  }
  let app: ChildProcess | undefined;
  let worker: ChildProcess | undefined;
  let stopping = false;
  let exitCode = 0;
  const spawnService = (entry: string, environment: NodeJS.ProcessEnv) =>
    spawn(process.execPath, ["--import", "tsx", entry], {
      cwd: root,
      env: environment,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
  const waitExit = (child?: ChildProcess) =>
    new Promise<void>((done) => {
      if (!child || child.exitCode !== null || child.signalCode !== null)
        done();
      else child.once("exit", () => done());
    });
  const stopChild = async (child?: ChildProcess) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await waitExit(child);
  };
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log(
      "Stopping the worker before closing the workspace; preserving local state…",
    );
    await stopChild(worker);
    await stopChild(app);
    process.exitCode = exitCode;
  };
  // npm or the controlling terminal may end the launcher before its async
  // shutdown finishes. Never leave a detached app or worker behind.
  process.once("exit", () => {
    for (const child of [worker, app])
      if (child && child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
  });
  // npm may forward a second terminal signal while shutdown is in progress.
  // Keep handlers installed so it cannot interrupt the worker-first sequence.
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  const watch = (child: ChildProcess, name: string) => {
    child.once("error", (error) => {
      console.error(`${name}: ${error.message}`);
      exitCode = 1;
      void shutdown();
    });
    child.once("exit", (code) => {
      if (!stopping) {
        console.error(`${name} stopped unexpectedly (${code}).`);
        exitCode = 1;
        void shutdown();
      }
    });
  };
  app = spawnService("server/index.ts", env.app);
  watch(app, "Application");
  try {
    let ready = false;
    for (let i = 0; i < 100 && !stopping; i++) {
      try {
        const response = await fetch(
          `http://127.0.0.1:${config.port}/api/health`,
          { signal: AbortSignal.timeout(1000) },
        );
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        /* Wait for the child listener. */
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    if (stopping) return;
    if (!ready) throw new Error("The local application did not become ready.");
    if (withAgents) {
      worker = spawnService("server/worker.ts", env.worker);
      watch(worker, "Worker");
    }
    console.log(
      `\nWorkspace: ${config.origin}\nPreviews: ${config.previewOrigin}\nData: ${config.dataDir}\n${withAgents ? "Agent worker is running locally." : "Workspace only. For agents, finish npm run local:doctor and run npm run local:agents."}\nPress Ctrl+C to stop.\n`,
    );
    await waitExit(app);
  } catch (error) {
    exitCode = 1;
    await shutdown();
    throw error;
  }
}
try {
  if (action === "setup")
    console.log(
      `Local configuration: ${config.envFile}\nOpen the workspace with npm run local. Agent readiness: npm run local:doctor.`,
    );
  else if (action === "doctor") {
    const checks = await localChecks(config);
    for (const c of checks)
      console.log(
        `${c.ok ? "OK" : c.required ? "NEEDS SETUP" : "OPTIONAL"}  ${c.name}: ${c.detail}`,
      );
    process.exitCode = checks.some((c) => c.required && !c.ok) ? 1 : 0;
  } else if (action === "image") {
    // The worker keeps this image current; this builds it immediately.
    const versions = await latestVersions();
    console.log(
      `Building Codex ${versions.codex} and Claude Code ${versions.claude}…`,
    );
    await foreground("docker", [
      "build",
      "--pull",
      "-f",
      "deploy/agent.Dockerfile",
      "--build-arg",
      `CODEX_VERSION=${versions.codex}`,
      "--build-arg",
      `CLAUDE_VERSION=${versions.claude}`,
      "--build-arg",
      `AGENT_REVISION=${agentRevision("deploy/agent.Dockerfile")}`,
      "-t",
      config.image,
      "deploy",
    ]);
    await verifyAdapters(config.image);
  } else if (action === "login") {
    const provider = process.argv[3];
    if (provider !== "codex" && provider !== "claude")
      throw new Error(
        "Use npm run local:login -- codex or npm run local:login -- claude.",
      );
    console.log(
      "Complete subscription login using the URL shown by the CLI. Login mounts only .local/login, with no project files or infrastructure credentials.",
    );
    await foreground(
      "docker",
      loginArgs(config, provider, !!process.stdin.isTTY),
    );
  } else if (action === "start") await start(false);
  else if (action === "agents") await start(true);
  else throw new Error(`Unknown local command: ${action}`);
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Local startup failed",
  );
  process.exitCode = 1;
}
