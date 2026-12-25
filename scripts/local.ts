import { setTimeout as delay } from "node:timers/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch as watchFiles,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  browserCommand,
  loadLocal,
  localChecks,
  localEnvironments,
  loginArgs,
} from "../server/local.ts";
import {
  agentRevision,
  latestReleases,
  releaseBuildArgs,
  verifyAdapters,
} from "../server/harnesses.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import {
  followsReleases,
  runningRevisionFile,
  runningVersionFile,
  takeUpdateRequest,
  updateRequestFile,
  updatesManually,
} from "../server/host-update.ts";
import { harnessIds, harnessInfo, isHarness } from "../shared/harnesses.ts";
import { command } from "../server/execution.ts";
import { killChild, serviceStopGraceMs } from "../server/child-process.ts";
import { recordWorkerExit } from "../server/worker-health.ts";
import {
  dataVersionAt,
  drainChild,
  followSuccessor,
  graphPaths,
  handOverFd,
  hostUpdatePlan,
  inspectCheckout,
  normalizeRemote,
  outputTail,
  restoreDataBackup,
  running,
  runningCheckout,
  sourceGraph,
  stopChild,
  superviseService,
  waitExit,
  type HostCheckout,
  type HostNotice,
  type SuccessorMessage,
} from "../server/supervisor.ts";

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
const hostChildren = new Set<ChildProcess>();
let managingServices = false;
function trackHostChild(child: ChildProcess) {
  hostChildren.add(child);
  child.once("close", () => hostChildren.delete(child));
}
const hostCommand = (executable: string, args: string[]) =>
  command(executable, args, {
    timeout: 120_000,
    detached: managingServices && process.platform !== "win32",
    onSpawn: trackHostChild,
  });
/** A failed command run with its output kept: the tail of what it printed. */
class CommandFailed extends Error {
  readonly output: string;
  constructor(message: string, output: string) {
    super(message);
    this.output = output;
  }
}
function foreground(
  executable: string,
  args: string[],
  environment = env.worker,
  /** Also keep the output's tail for an error, still printing it. */
  keep = false,
) {
  return new Promise<void>((done, reject) => {
    const child = spawn(executable, args, {
      cwd: root,
      env: environment,
      stdio: keep ? ["inherit", "pipe", "pipe"] : "inherit",
      shell: process.platform === "win32" && executable === "npm",
      detached: managingServices && process.platform !== "win32",
    });
    trackHostChild(child);
    let output = "";
    for (const [stream, target] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ] as const)
      stream?.on("data", (chunk: Buffer) => {
        target.write(chunk);
        output = outputTail(output, chunk.toString());
      });
    child.once("error", reject);
    // close, not exit: the kept output is complete only once its pipes end.
    child.once(keep ? "close" : "exit", (code) =>
      code === 0
        ? done()
        : reject(
            new CommandFailed(`${executable} exited with code ${code}`, output),
          ),
    );
  });
}
const npmRun = (...args: string[]) =>
  foreground(npm.executable, [...npm.args, ...args], env.app);
/** npm for an update step, whose failing output a fix session reads. */
const npmStep = (...args: string[]) =>
  foreground(npm.executable, [...npm.args, ...args], env.app, true);
async function freePort() {
  for (const port of [config.port, config.port + 1])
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
// The host checkout is the owner's: Git runs with their normal configuration.
const hostGit = (args: string[]) => hostCommand("git", ["-C", root, ...args]);
async function git(args: string[]) {
  const r = await hostGit(args);
  if (r.code)
    throw new Error((r.stderr || r.stdout).trim() || `git ${args[0]} failed`);
  return r.stdout.trim();
}
// Host tools act as the owner by presenting the owner cookie, never a link.
const ownerFetch = (path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${config.port}${path}`, {
    ...init,
    headers: {
      cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
      origin: config.origin,
      ...init.headers,
    },
    signal: AbortSignal.timeout(10_000),
  });
// Opens the workspace in the default browser, signed in through a one-time
// code that expires within minutes. Only without a browser is it printed.
async function openWorkspace() {
  const response = await ownerFetch("/auth/local/code", { method: "POST" });
  if (!response.ok)
    throw new Error(
      `The workspace at ${config.origin} did not respond (${response.status}). Start it with npm run local.`,
    );
  const { url } = (await response.json()) as { url: string };
  const [executable, args] = browserCommand(url);
  const opened = await new Promise<boolean>((done) => {
    const child = spawn(executable, args, { stdio: "ignore", detached: true });
    child.once("error", () => done(false));
    // Some openers return before the browser starts, others never return.
    child.once("exit", (code) => done(code === 0));
    setTimeout(() => done(true), 5000).unref();
    child.unref();
  });
  if (!opened)
    console.log(
      `No browser could be opened here. Within two minutes, open this one-time address: ${url}`,
    );
  return opened;
}
// The launcher that started this one after an update answers for it until its
// services are ready, and then lets them serve (followSuccessor). It gave this
// one a channel and the hand-over pipe, which every service gets too. One from
// before it did gives neither, and isn't told.
let predecessor = Boolean(
  process.connected && process.env.WORKBENCH_UPDATED_TO,
);
const tellPredecessor = (message: SuccessorMessage) => {
  if (predecessor && process.connected)
    process.send!(message, undefined, {}, () => {});
};
const short = (revision: string) => revision.slice(0, 7);
const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
async function start(develop = false) {
  // Check before touching the database or launching a worker belonging to another instance.
  await freePort();
  const checks = await localChecks(config);
  for (const check of checks)
    console.log(
      `${check.ok ? "OK" : check.required ? "NEEDS SETUP" : "OPTIONAL"}  ${check.name}: ${check.detail}`,
    );
  if (checks.some((check) => check.required && !check.ok))
    throw new Error(
      "Local startup needs Docker and the agent image. Fix the checks above, then retry. Subscription sign-in is available in Settings → Subscriptions after startup.",
    );
  // Development serves the UI through Vite with hot module replacement instead
  // of the built bundle.
  const appEnvironment = develop
    ? { ...env.app, WORKBENCH_DEV_UI: "true" }
    : env.app;
  if (!develop && buildStale()) {
    console.log("Building the local application…");
    await npmRun("run", "build");
  }
  const database = resolve(config.dataDir, "workbench.sqlite");
  let app: ChildProcess | undefined;
  let worker: ChildProcess | undefined;
  let runner: ChildProcess | undefined;
  // A launcher started after its own code changed. Once its services are ready
  // this one only relays; until then "handOver" is set, and this one answers
  // for what becomes of it.
  let successor: ChildProcess | undefined;
  let handOver: ReturnType<typeof followSuccessor> | undefined;
  let stopping = false;
  // Set while the launcher updates its own checkout. Exits are then expected,
  // and file changes are the update's own.
  let updating = false;
  let exitCode = 0;
  let notice: HostNotice | undefined = process.env.WORKBENCH_UPDATED_TO
    ? {
        status: "updated",
        revision: process.env.WORKBENCH_UPDATED_TO,
        message: `Workbench updated to ${process.env.WORKBENCH_UPDATED_VERSION || short(process.env.WORKBENCH_UPDATED_TO)}.`,
        at: new Date().toISOString(),
      }
    : undefined;
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  const stopService = async (child: ChildProcess | undefined, name: string) => {
    if (
      await stopChild(child, {
        onForce: () =>
          console.error(
            `${name} did not stop within ${serviceStopGraceMs / 1000} seconds; forcing its local processes to exit. Saved state is retained, but final shutdown reporting may be incomplete.`,
          ),
      })
    )
      exitCode = 1;
    if (child?.exitCode) exitCode = 1;
  };
  // Children replaced on purpose; their exit is not a failure.
  const replaced = new WeakSet<ChildProcess>();
  // Services that said they have started (service-started).
  const begun = new WeakSet<ChildProcess>();
  const spawnService = (entry: string, environment: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, [entry], {
      cwd: root,
      env: environment,
      stdio: [
        "inherit",
        "inherit",
        "inherit",
        "ipc",
        ...(predecessor ? [handOverFd] : []),
      ],
      detached: process.platform !== "win32",
    });
    // Includes spontaneous exits and development drains, which do not always
    // pass through stopChild. Persistent containers aren't process descendants.
    child.once("exit", () => killChild(child, "SIGKILL"));
    child.on("message", (message: unknown) => {
      if ((message as { type?: unknown })?.type === "service-started")
        begun.add(child);
    });
    if (child.pid)
      tellPredecessor({ type: "launcher-service", pid: child.pid });
    return child;
  };
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    workerSupervisor.cancel();
    runnerSupervisor.cancel();
    if (handOver) {
      // Nothing is rolled back: what the update installed starts next time.
      const stopped = await handOver.end().then(
        () => true,
        (error) => console.error(describe(error)),
      );
      finished();
      process.exit(stopped ? (successor?.exitCode ?? 1) : 1);
    }
    if (successor) return;
    console.log(
      "Stopping the worker before closing the workspace; preserving local state…",
    );
    await stopService(worker, "Worker");
    await stopService(runner, "Operations runner");
    await stopService(app, "Application");
    // An update fetch/install or pending network request must not keep the
    // launcher alive after services stopped. Only children it spawned belong here.
    for (const child of hostChildren) killChild(child, "SIGKILL");
    finished();
    process.exit(exitCode);
  };
  // npm or the controlling terminal may end the launcher before its async
  // shutdown finishes. Never leave a detached app or worker behind.
  process.once("exit", () => {
    for (const child of [worker, runner, app, successor])
      if (child && child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
  });
  // npm may forward a second terminal signal while shutdown is in progress.
  // Keep handlers installed so it cannot interrupt the worker-first sequence.
  // A successor receives the terminal's signal itself; forward only SIGTERM.
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => {
    successor?.kill("SIGTERM");
    void shutdown();
  });
  // From the launcher that started this one, while it still answers for it.
  process.on("message", (message) => {
    if (message === "stop") void shutdown();
  });
  managingServices = true;
  const report = (next: HostNotice) => {
    notice = next;
    console.log(next.message);
    if (app?.connected) app.send({ type: "host-update", notice: next });
  };
  const watch = (child: ChildProcess, name: string) => {
    child.once("error", (error) => {
      console.error(`${name}: ${error.message}`);
      exitCode = 1;
      void shutdown();
    });
    child.once("exit", (code, signal) => {
      if (stopping || updating || replaced.has(child)) return;
      // While developing, a crash is usually a half-saved edit: wait for the fix.
      // A signal from outside, such as the out-of-memory killer in a memory-
      // limited preview, is not the code's fault, so the service comes back.
      if (develop && signal) {
        console.error(`${name} was stopped by ${signal}; restarting it.`);
        setTimeout(() => {
          if (app === child) void restartApp("after it was stopped");
        }, 2000);
        return;
      }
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
  // Every merge to main published by this installation's worker is a reason to
  // check whether it was this checkout's origin.
  let origin = "";
  // Held, it answers only whether it is up until it is told to serve.
  const startApp = (held = false) => {
    app = spawnService(
      "server/index.ts",
      held ? { ...appEnvironment, WORKBENCH_HOLD: "true" } : appEnvironment,
    );
    watch(app, "Application");
  };
  const workerSupervisor = superviseService(
    () => {
      worker = spawnService("server/worker.ts", env.worker);
      worker.on("message", (message: unknown) => {
        if (
          message &&
          typeof message === "object" &&
          "type" in message &&
          message.type === "main-published" &&
          "remote" in message &&
          typeof message.remote === "string" &&
          origin &&
          normalizeRemote(message.remote) === normalizeRemote(origin)
        )
          void hostUpdate("a merge to main");
      });
      return worker;
    },
    {
      canRestart: () => !stopping && !updating && running(app),
      expectedExit: (child) => stopping || replaced.has(child),
      onCrash: (reason, retryMs) => {
        try {
          recordWorkerExit(config.executionDir, reason);
        } catch (error) {
          console.error(`Could not record worker exit: ${describe(error)}`);
        }
        console.error(
          `Worker stopped unexpectedly (${reason}). Restarting in ${retryMs / 1000} seconds; interrupted turns become resumable when their leases expire.`,
        );
      },
    },
  );
  const startWorker = () => workerSupervisor.start();
  // Monitoring doesn't wait for agent turns: the runner has none, so it just
  // restarts. Nothing else depends on it, so a crash stays its own problem.
  const runnerSupervisor = superviseService(
    () => (runner = spawnService("runner/main.ts", env.runner)),
    {
      canRestart: () => !stopping && !updating && running(app),
      expectedExit: (child) => stopping || replaced.has(child),
      onCrash: (reason, retryMs) =>
        console.error(
          `Operations runner stopped unexpectedly (${reason}). Restarting in ${retryMs / 1000} seconds.`,
        ),
    },
  );
  const stopRunner = async () => {
    runnerSupervisor.cancel();
    if (running(runner)) {
      replaced.add(runner!);
      await stopService(runner, "Operations runner");
    }
  };
  const healthy = async (child: ChildProcess | undefined, attempts: number) => {
    for (let i = 0; i < attempts && !stopping && running(child); i++) {
      try {
        const response = await fetch(
          `http://127.0.0.1:${config.port}/api/health`,
          { signal: AbortSignal.timeout(1000) },
        );
        if (response.ok) return true;
      } catch {
        /* Wait for the child listener. */
      }
      await delay(100);
    }
    return false;
  };
  // What Settings shows as running, which the application reads from here.
  const recordRunning = async () => {
    const at = await runningCheckout(hostGit).catch(() => undefined);
    for (const [file, value] of [
      [runningRevisionFile, at?.revision],
      [runningVersionFile, at?.version],
    ] as const) {
      const path = resolve(config.dataDir, file);
      if (value) writeFileSync(path, `${value}\n`, { mode: 0o600 });
      else rmSync(path, { force: true });
    }
  };
  // A service says once it has started; an exit before that is a failure.
  const started = (child: ChildProcess | undefined, name: string) =>
    new Promise<void>((done, fail) => {
      if (!running(child)) return fail(new Error(`${name} did not start.`));
      const limit = setTimeout(
        () => finish(new Error(`${name} did not start within 10 minutes.`)),
        10 * 60_000,
      );
      const told = (message: unknown) => {
        if ((message as { type?: unknown })?.type === "service-started")
          finish();
      };
      const exited = (code: number | null, signal: string | null) =>
        finish(
          new Error(
            `${name} stopped (${signal ?? `exit code ${code}`}) before it had started.`,
          ),
        );
      const finish = (error?: Error) => {
        clearTimeout(limit);
        child.off("message", told);
        child.off("exit", exited);
        if (error) fail(error);
        else done();
      };
      child.on("message", told);
      child.once("exit", exited);
    });
  // The launcher that started this one lets its services serve, or nothing does.
  const takeOver = () =>
    new Promise<void>((done, fail) => {
      const told = (message: unknown) => {
        if ((message as { type?: unknown })?.type !== "launcher-go") return;
        process.off("disconnect", gone);
        process.off("message", told);
        predecessor = false;
        done();
      };
      const gone = () => {
        process.off("message", told);
        fail(
          new Error(
            "The launcher that started this one stopped before it handed over.",
          ),
        );
      };
      if (!process.connected) return gone();
      process.on("message", told);
      process.once("disconnect", gone);
      tellPredecessor({ type: "launcher-ready" });
    });
  // Where an update may still be rolled back, together with the data from
  // before it, the application serves nothing until all services have started
  // and no launcher can roll it back any more.
  const startServices = async (rollback = false) => {
    if (stopping) return;
    await recordRunning();
    const held = rollback || predecessor;
    startApp(held);
    const ready = await healthy(app, 600);
    if (stopping) return;
    if (!ready) throw new Error("The local application did not become ready.");
    startWorker();
    runnerSupervisor.start();
    if (held) {
      try {
        await Promise.all([
          started(worker, "The worker"),
          started(runner, "The operations runner"),
        ]);
      } catch (error) {
        // Stopping ends them before they start, and that's no failure.
        if (stopping) return;
        throw error;
      }
      if (predecessor) await takeOver();
      if (stopping) return;
      // Its exit meanwhile is no one else's to notice: an update is running.
      if (!running(app) || !app.connected)
        throw new Error(
          `The local application stopped (${app?.signalCode ?? `exit code ${app?.exitCode}`}) before it served.`,
        );
      app.send("serve", () => {});
    }
    if (notice && app?.connected)
      app.send({ type: "host-update", notice }, () => {});
  };
  const stopServices = async () => {
    workerSupervisor.cancel();
    if (running(worker) && !begun.has(worker)) {
      // Before it has started it runs no turn, and may never get to act on a
      // drain, as when it is stuck in its startup: it is stopped instead.
      replaced.add(worker);
      await stopService(worker, "Worker");
    } else if (running(worker)) {
      replaced.add(worker);
      console.log(
        "Waiting for running agent turns to finish before updating the workbench…",
      );
      await drainChild(worker);
    }
    // It keeps monitoring while turns finish, and stops just before the app.
    await stopRunner();
    if (running(app)) {
      replaced.add(app);
      await stopService(app, "Application");
    }
  };
  // Lifecycle changes run one at a time, so two applications or workers never
  // run against the same database: each replacement starts after its
  // predecessor has exited.
  let lifecycle = Promise.resolve();
  const serialized = (fn: () => Promise<void>) =>
    (lifecycle = lifecycle.then(fn).catch((error) => {
      console.error(describe(error));
    }));
  const restartApp = (reason = "with the changed code") =>
    serialized(async () => {
      if (running(app)) {
        replaced.add(app);
        await stopService(app, "Application");
      }
      if (stopping) return;
      startApp();
      if (notice && (await healthy(app, 600)))
        app!.send({ type: "host-update", notice });
      console.log(`Application restarted ${reason}.`);
    });
  let draining = false;
  const restartWorker = () => {
    if (draining || stopping || updating) return;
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
      if (stopping || updating) return;
      startWorker();
      console.log("Worker restarted with the changed code.");
    });
    previous.send("drain");
    console.log(
      "Worker code changed; it restarts as soon as no agent turn is running.",
    );
  };
  // A changed launcher cannot replace itself in place: a successor with the
  // same arguments takes over once this one has stopped the services. Fails
  // when the successor does before its own services are ready.
  const relaunch = async (revision: string, version = "") => {
    console.log("The launcher itself changed; starting its updated version…");
    const child = spawn(
      process.execPath,
      [...process.execArgv, ...process.argv.slice(1)],
      {
        cwd: root,
        env: {
          ...process.env,
          WORKBENCH_UPDATED_TO: revision,
          WORKBENCH_UPDATED_VERSION: version,
        },
        stdio: ["inherit", "inherit", "inherit", "ipc", "pipe"],
      },
    );
    successor = child;
    handOver = followSuccessor(child);
    await handOver.ready;
    if (stopping) return;
    // From here on its exit is this launcher's, whatever the reason.
    handOver.commit();
    handOver = undefined;
    void waitExit(child).then(() => {
      process.exitCode = child.exitCode ?? 1;
      stopping = true;
      finished();
    });
  };
  const changed = new Set<string>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let skipped = "";
  // The target that last failed, which manual updates don't offer again.
  let failedTarget = "";
  const requestFile = resolve(config.dataDir, updateRequestFile);
  // The installation follows its origin's releases or main, as Settings say:
  // whenever there is a newer one, a clean host checkout fast-forwards,
  // reinstalls if dependencies changed, and restarts after running agent turns
  // finish. With manual updates it only says so until the owner presses Update
  // now, which leaves a file here. Anything unexpected is skipped or rolled
  // back and reported, never forced.
  const hostUpdate = (trigger: string) =>
    serialized(async () => {
      if (stopping || successor || !config.autoUpdate) return;
      const requested = takeUpdateRequest(config);
      const releases = followsReleases(config);
      const say = (
        status: HostNotice["status"],
        revision: string,
        message: string,
        more?: Pick<HostNotice, "step">,
      ) =>
        report({
          status,
          revision,
          message,
          at: new Date().toISOString(),
          ...more,
        });
      let checkout: HostCheckout;
      try {
        checkout = await inspectCheckout(
          hostGit,
          releases,
          graphPaths(root, "scripts/local.ts"),
        );
        origin = await git(["remote", "get-url", "origin"]);
      } catch (error) {
        console.error(`Workbench update check failed: ${describe(error)}`);
        const head =
          requested && (await git(["rev-parse", "HEAD"]).catch(() => ""));
        if (head)
          say(
            "failed",
            head,
            `Could not fetch ${releases ? "the releases" : "main"}, so the workbench stays on ${short(head)}. The terminal that runs the workbench shows Git's error.`,
            { step: "fetch" },
          );
        return;
      }
      if (stopping) return;
      // A commit can be tagged while it runs.
      await recordRunning();
      const plan = hostUpdatePlan(checkout);
      const target = checkout.release ?? short(checkout.remote);
      // How things stand is said once, and again only when it changes or the
      // owner asks; a press is always answered.
      const stands = (
        status: "available" | "waiting",
        revision: string,
        message: string,
      ) => {
        if (
          requested ||
          notice?.status !== status ||
          notice.revision !== revision ||
          notice.message !== message
        )
          say(status, revision, message);
      };
      if (plan.action === "current") {
        if (
          requested ||
          notice?.status === "available" ||
          notice?.status === "waiting"
        )
          say(
            "current",
            checkout.head,
            checkout.release
              ? `Already up to date: ${target} is the latest release.`
              : `Already up to date: main is at ${target}.`,
          );
        return;
      }
      if (plan.action === "wait")
        return stands("waiting", checkout.head, plan.reason);
      if (plan.action === "skip") {
        if (!requested && skipped === checkout.remote + plan.reason) return;
        skipped = checkout.remote + plan.reason;
        report({
          status: "skipped",
          revision: checkout.remote,
          message: `Workbench update to ${target} skipped: ${plan.reason}.`,
          at: new Date().toISOString(),
        });
        return;
      }
      skipped = "";
      if (!requested && updatesManually(config)) {
        if (failedTarget !== checkout.remote)
          stands(
            "available",
            checkout.remote,
            `Workbench ${target} is available. Install it with Update now in Settings → System.`,
          );
        // The failure keeps its own notice, with the log. Only what says how
        // things stood before it is out of date.
        else if (notice?.status === "available" || notice?.status === "waiting")
          stands(
            "waiting",
            checkout.head,
            `The latest ${checkout.release ? "release" : "revision of main"}, ${target}, failed to install before, so the workbench stays on ${short(checkout.head)} and waits for a newer one. Update now in Settings → System tries it again.`,
          );
        return;
      }
      if (requested)
        say(
          "running",
          checkout.remote,
          `Updating to ${target}. Running agent turns finish first…`,
        );
      console.log(`Updating the workbench to ${target} after ${trigger}…`);
      updating = true;
      const version = dataVersionAt(database);
      // Before the first start there is nothing to restart.
      const live = running(app);
      let merged = false;
      // The step a failure belongs to; only code steps start a fix session.
      let step: NonNullable<HostNotice["step"]> = "fetch";
      try {
        if (plan.restart || plan.relaunch) await stopServices();
        if (stopping) return;
        // Draining can take a while; never update over edits made meanwhile.
        if (await git(["status", "--porcelain", "--untracked-files=no"])) {
          skipped = checkout.remote + "dirty";
          report({
            status: "skipped",
            revision: checkout.remote,
            message: `Workbench update to ${target} skipped: the host checkout has local changes.`,
            at: new Date().toISOString(),
          });
          if (live && (plan.restart || plan.relaunch)) await startServices();
          return;
        }
        await git(["merge", "--ff-only", "--quiet", checkout.remote]);
        merged = true;
        if (stopping) return;
        step = "install";
        if (plan.install) await npmStep("ci");
        if (stopping) return;
        step = "build";
        if (!develop && buildStale()) await npmStep("run", "build");
        if (stopping) return;
        step = "start";
        if (plan.relaunch)
          return await relaunch(checkout.remote, checkout.release);
        notice = {
          status: "updated",
          revision: checkout.remote,
          message: `Workbench updated to ${target}.`,
          at: new Date().toISOString(),
        };
        if (live && plan.restart) await startServices(true);
        else await recordRunning();
        report(notice);
      } catch (error) {
        if (stopping) return;
        failedTarget = checkout.remote;
        console.error(
          `Workbench update to ${target} failed; restoring ${short(checkout.head)}: ${describe(error)}`,
        );
        try {
          if (handOver) {
            // Nothing below may run beside what the successor started.
            await handOver.end();
            if (stopping) return;
            handOver = successor = undefined;
          }
          await stopServices();
          // --keep refuses rather than discarding anything edited meanwhile.
          if (merged) await git(["reset", "--keep", "--quiet", checkout.head]);
          if (merged && plan.install) await npmRun("ci");
          if (!develop && buildStale()) await npmRun("run", "build");
          // The new application was held, so it served nothing after the
          // data's backup was taken, and nothing is lost restoring it.
          restoreDataBackup(database, version);
          if (live) await startServices();
          report({
            status: "failed",
            revision: checkout.remote,
            message: `Workbench update to ${target} failed and was rolled back: ${describe(error).slice(0, 300)}`,
            at: new Date().toISOString(),
            step,
            ...(origin && { remote: origin }),
            ...(error instanceof CommandFailed && { log: error.output }),
          });
        } catch (rollback) {
          console.error(
            `Workbench rollback failed; stopping: ${describe(rollback)}`,
          );
          exitCode = 1;
          void shutdown();
        }
      } finally {
        // The checkout's own file events must not restart services again.
        await delay(1000);
        changed.clear();
        clearTimeout(flushTimer);
        // A successor has the services now, and watches the files itself.
        updating = !!successor;
      }
    });
  const watchSources = () => {
    // File events also fire when editors, indexers or Git touch a file without
    // changing it, so a restart needs a changed (or removed) file content.
    const contents = new Map<string, string | undefined>();
    const digest = (file: string) => {
      try {
        return createHash("sha256").update(readFileSync(file)).digest("hex");
      } catch {
        return undefined;
      }
    };
    for (const directory of ["server", "shared", "runner", "contract"])
      for (const name of readdirSync(resolve(root, directory), {
        recursive: true,
        encoding: "utf8",
      }))
        if (/\.tsx?$/.test(name)) {
          const file = resolve(root, directory, name);
          contents.set(file, digest(file));
        }
    const flush = () => {
      if (updating) return;
      const files = [...changed].filter((file) => {
        const value = digest(file);
        if (value === contents.get(file)) return false;
        contents.set(file, value);
        return true;
      });
      changed.clear();
      const touches = (entry: string) => {
        const graph = sourceGraph(resolve(root, entry));
        return files.some((file) => graph.has(file));
      };
      const appChanged = touches("server/index.ts"),
        workerChanged = touches("server/worker.ts"),
        runnerChanged = touches("runner/main.ts");
      if (appChanged || workerChanged || runnerChanged)
        console.log(
          `Changed: ${files.map((file) => relative(root, file)).join(", ")}`,
        );
      if (appChanged) void restartApp();
      if (workerChanged) restartWorker();
      if (runnerChanged)
        void serialized(async () => {
          await stopRunner();
          if (!stopping && !updating) runnerSupervisor.start();
        });
    };
    for (const directory of ["server", "shared", "runner", "contract"])
      watchFiles(
        resolve(root, directory),
        { recursive: true },
        (_event, name) => {
          if (!name || !/\.tsx?$/.test(name) || updating) return;
          changed.add(resolve(root, directory, name));
          clearTimeout(flushTimer);
          flushTimer = setTimeout(flush, 300);
        },
      ).unref();
  };
  try {
    if (config.autoUpdate) {
      origin = await git(["remote", "get-url", "origin"]).catch(() => "");
      // Catch up before starting, so the services start on the current version.
      if (!process.env.WORKBENCH_UPDATED_TO) await hostUpdate("start");
      if (successor) return await done;
    }
    await startServices();
    if (develop) watchSources();
    if (config.autoUpdate) {
      setInterval(() => void hostUpdate("a poll"), 60_000).unref();
      let answering = false;
      setInterval(() => {
        if (answering || !existsSync(requestFile)) return;
        answering = true;
        void hostUpdate("Update now").finally(() => (answering = false));
      }, 1000).unref();
    }
    // A relaunch after an update keeps the tabs that are already open.
    const opened =
      config.openBrowser &&
      !process.env.WORKBENCH_UPDATED_TO &&
      (await openWorkspace().catch((error) => {
        console.error(describe(error));
        return false;
      }));
    console.log(
      `\nWorkspace: ${config.origin}${opened ? " (opened in your browser, signed in)" : ""}\nOpen it signed in from another browser with npm run local:open.\nPreviews: ${config.previewOrigin}\nData: ${config.dataDir}\nAgent worker is running locally. Sign in from Settings → Subscriptions.\n${develop ? "Development mode: the UI hot-reloads, the application restarts on server changes, and the worker restarts once no agent turn is running.\n" : ""}${config.autoUpdate ? `The workbench follows ${followsReleases(config) ? "the releases" : "main"} of this checkout's origin${updatesManually(config) ? " and updates when you press Update now" : ""} (Settings → System; AUTO_UPDATE=false in .env.local pauses updates).\n` : ""}Press Ctrl+C to stop.\n`,
    );
    await done;
  } catch (error) {
    exitCode = 1;
    console.error(describe(error));
    await shutdown();
    throw error;
  }
}
try {
  if (action === "setup")
    console.log(
      `Local configuration: ${config.envFile}\nStart the workspace with npm run local; it opens in your browser, signed in. Agent readiness: npm run local:doctor.`,
    );
  else if (action === "open") await openWorkspace();
  else if (action === "doctor") {
    const checks = await localChecks(config);
    for (const c of checks)
      console.log(
        `${c.ok ? "OK" : c.required ? "NEEDS SETUP" : "OPTIONAL"}  ${c.name}: ${c.detail}`,
      );
    process.exitCode = checks.some((c) => c.required && !c.ok) ? 1 : 0;
  } else if (action === "image") {
    // The worker keeps this image current; this builds it immediately.
    const releases = await latestReleases();
    console.log(
      `Building ${harnessIds.map((id) => `${harnessInfo[id].product} ${releases[id].version}`).join(", ")}…`,
    );
    await foreground("docker", [
      "build",
      "--pull",
      "-f",
      "deploy/agent.Dockerfile",
      ...releaseBuildArgs(releases),
      "--build-arg",
      `AGENT_REVISION=${agentRevision("deploy/agent.Dockerfile")}`,
      "-t",
      config.image,
      "deploy",
    ]);
    await verifyAdapters(config.image);
  } else if (action === "login") {
    const provider = process.argv[3];
    if (!isHarness(provider))
      throw new Error(
        `Use ${harnessIds.map((id) => `npm run local:login -- ${id}`).join(" or ")}.`,
      );
    console.log(
      "Complete subscription login using the URL shown by the CLI. Login mounts only .local/login, with no project files or infrastructure credentials.",
    );
    await foreground(
      "docker",
      loginArgs(config, provider, !!process.stdin.isTTY),
    );
  } else if (action === "api") {
    // Host tools read owner diagnostics through the launcher, which signs the
    // request without revealing the owner key.
    // Git Bash rewrites a leading /api/... into a Windows path; keep the API part.
    const argument = (process.argv[3] || "/api/state").replaceAll("\\", "/");
    const path = "/" + argument.slice(argument.search(/api\//));
    if (!argument.includes("api/") || !/^\/api\/[\w/?=&.-]*$/.test(path))
      throw new Error("Use npm run local:api -- /api/<path>.");
    const response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
      headers: {
        cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
      },
    });
    console.log(await response.text());
    process.exitCode = response.ok ? 0 : 1;
  } else if (action === "start") await start();
  else if (action === "dev") await start(true);
  else throw new Error(`Unknown local command: ${action}`);
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Local startup failed",
  );
  process.exitCode = 1;
}
