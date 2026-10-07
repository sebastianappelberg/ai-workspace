import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  readdirSync,
  statSync,
  watch as watchFiles,
} from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadLocal,
  localChecks,
  localEnvironments,
  loginArgs,
  sourceGraph,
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
async function start(withAgents: boolean, develop = false) {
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
  // Development serves the UI through Vite with hot module replacement instead
  // of the built bundle.
  const appEnvironment = develop
    ? { ...env.app, WORKBENCH_DEV_UI: "true" }
    : env.app;
  if (!develop && buildStale()) {
    console.log("Building the local application…");
    await foreground(npm.executable, [...npm.args, "run", "build"], env.app);
  }
  let app: ChildProcess | undefined;
  let worker: ChildProcess | undefined;
  let stopping = false;
  let exitCode = 0;
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  // Children replaced on purpose; their exit is not a failure.
  const replaced = new WeakSet<ChildProcess>();
  const spawnService = (entry: string, environment: NodeJS.ProcessEnv) =>
    spawn(process.execPath, ["--import", "tsx", entry], {
      cwd: root,
      env: environment,
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      detached: process.platform !== "win32",
    });
  const running = (child?: ChildProcess): child is ChildProcess =>
    !!child && child.exitCode === null && child.signalCode === null;
  const waitExit = (child?: ChildProcess) =>
    new Promise<void>((done) => {
      if (!running(child)) done();
      else child.once("exit", () => done());
    });
  // Signals cannot request a graceful exit on Windows, so ask over IPC.
  const stopChild = async (child?: ChildProcess) => {
    if (!running(child)) return;
    if (child.connected) child.send("stop");
    else child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGTERM"), 60_000);
    await waitExit(child);
    clearTimeout(force);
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
    finished();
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
      if (stopping || replaced.has(child)) return;
      // While developing, a crash is usually a half-saved edit: wait for the fix.
      if (develop) {
        console.error(
          `${name} stopped (${code}). It restarts after the next code change.`,
        );
        return;
      }
      console.error(`${name} stopped unexpectedly (${code}).`);
      exitCode = 1;
      void shutdown();
    });
  };
  const startApp = () => {
    app = spawnService("server/index.ts", appEnvironment);
    watch(app, "Application");
  };
  const startWorker = () => {
    worker = spawnService("server/worker.ts", env.worker);
    watch(worker, "Worker");
  };
  // Never run two applications or workers against the same database: each
  // replacement starts only after its predecessor has exited.
  let appRestart = Promise.resolve();
  const restartApp = () =>
    (appRestart = appRestart.then(async () => {
      if (running(app)) {
        replaced.add(app);
        await stopChild(app);
      }
      if (stopping) return;
      startApp();
      console.log("Application restarted with the changed code.");
    }));
  let draining = false;
  const restartWorker = () => {
    if (draining || stopping) return;
    if (!running(worker)) {
      startWorker();
      console.log("Worker restarted with the changed code.");
      return;
    }
    // An agent turn is never interrupted: the worker claims nothing new and
    // exits once idle. The replacement loads whatever code exists by then.
    const previous = worker;
    draining = true;
    replaced.add(previous);
    previous.once("exit", () => {
      draining = false;
      if (stopping) return;
      startWorker();
      console.log("Worker restarted with the changed code.");
    });
    previous.send("drain");
    console.log(
      "Worker code changed; it restarts as soon as no agent turn is running.",
    );
  };
  const watchSources = () => {
    const changed = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      const files = [...changed];
      changed.clear();
      const touches = (entry: string) => {
        const graph = sourceGraph(resolve(root, entry));
        return files.some((file) => graph.has(file));
      };
      if (touches("server/index.ts")) void restartApp();
      if (withAgents && touches("server/worker.ts")) restartWorker();
    };
    for (const directory of ["server", "shared"])
      watchFiles(
        resolve(root, directory),
        { recursive: true },
        (_event, name) => {
          if (!name || !/\.tsx?$/.test(name)) return;
          changed.add(resolve(root, directory, name));
          clearTimeout(timer);
          timer = setTimeout(flush, 300);
        },
      ).unref();
  };
  startApp();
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
    if (withAgents) startWorker();
    if (develop) watchSources();
    console.log(
      `\nWorkspace: ${config.origin}\nPreviews: ${config.previewOrigin}\nData: ${config.dataDir}\n${withAgents ? "Agent worker is running locally." : "Workspace only. For agents, finish npm run local:doctor and run npm run local:agents."}\n${develop ? "Development mode: the UI hot-reloads, the application restarts on server changes, and the worker restarts once no agent turn is running.\n" : ""}Press Ctrl+C to stop.\n`,
    );
    await done;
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
  else if (action === "dev") await start(true, true);
  else throw new Error(`Unknown local command: ${action}`);
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Local startup failed",
  );
  process.exitCode = 1;
}
