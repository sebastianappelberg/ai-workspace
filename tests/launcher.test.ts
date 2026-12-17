import test, { describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  dataVersionAt,
  followSuccessor,
  type HostNotice,
} from "../server/supervisor.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";

// The real launcher, application, worker and runner, in a checkout that
// follows an origin of its own. Only Docker is a stub.

const token = "ab".repeat(32);
const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-C", cwd, ...identity, ...args], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
/** Two ports in a row, which the application and the worker take. */
async function freePorts(): Promise<number> {
  const open = (port: number) =>
    new Promise<number | undefined>((done) => {
      const probe = createServer();
      probe.once("error", () => done(undefined));
      probe.listen(port, "127.0.0.1", () => {
        const { port: found } = probe.address() as { port: number };
        probe.close(() => done(found));
      });
    });
  for (;;) {
    const port = (await open(0))!;
    if (port < 65_000 && (await open(port + 1))) return port;
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

const sources = [
  "server",
  "shared",
  "contract",
  "integrations",
  "runner",
  "scripts",
  "deploy",
  "docs",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  ".gitignore",
];
/** The workbench's code in a directory: this checkout's, or a revision's. */
function placeCode(directory: string, revision?: string) {
  for (const path of sources)
    rmSync(resolve(directory, path), { recursive: true, force: true });
  if (!revision) {
    for (const path of sources)
      cpSync(path, resolve(directory, path), { recursive: true });
    return;
  }
  mkdirSync(directory, { recursive: true });
  const archive = spawnSync("git", ["archive", revision, ...sources], {
    maxBuffer: 1 << 30,
  });
  assert.equal(archive.status, 0, archive.stderr?.toString());
  const unpacked = spawnSync("tar", ["-x", "-C", directory], {
    input: archive.stdout,
    maxBuffer: 1 << 30,
  });
  assert.equal(unpacked.status, 0, unpacked.stderr?.toString());
}

async function workbench(
  t: TestContext,
  { hook = "", from = undefined as string | undefined } = {},
) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-launcher-"));
  const origin = resolve(root, "origin"),
    host = resolve(root, "host"),
    data = resolve(host, ".local/workbench-data"),
    bin = resolve(root, "bin");
  placeCode(origin, from);
  // host/node_modules is symlinked to this checkout's node_modules, so keep
  // the manifests matching it and never let a fixture's npm ci wipe /repo/node_modules.
  if (from)
    for (const file of ["package.json", "package-lock.json"])
      cpSync(file, resolve(origin, file));
  git(origin, "init", "-q", "-b", "main");
  const commit = (message: string) => {
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", message);
    return git(origin, "rev-parse", "HEAD");
  };
  const first = commit("first");
  git(root, "clone", "-q", origin, host);
  symlinkSync(resolve("node_modules"), resolve(host, "node_modules"));
  // A build that no change makes stale, so that none runs here.
  const page = resolve(host, "dist/index.html");
  mkdirSync(resolve(host, "dist"));
  writeFileSync(page, "<!doctype html>");
  utimesSync(page, 4e9, 4e9);
  mkdirSync(bin);
  writeFileSync(
    resolve(bin, "docker"),
    "#!/bin/sh\n[ $1 != info ] || echo 1\n",
  );
  chmodSync(resolve(bin, "docker"), 0o755);
  // Checks every second instead of every minute.
  const preload = resolve(root, "preload.mjs");
  writeFileSync(
    preload,
    `const every = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...rest) => every(fn, ms === 60_000 ? 1000 : ms, ...rest);
${hook}`,
  );
  const port = await freePorts();
  writeFileSync(
    resolve(host, ".env.local"),
    `PORT=${port}\nWORKER_TOKEN=${token}\nAGENT_IMAGE_UPDATE_HOURS=0\nOPEN_BROWSER=false\n`,
  );
  mkdirSync(data, { recursive: true });

  let output = "";
  const started: ChildProcess[] = [];
  const start = (env: NodeJS.ProcessEnv = {}) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/local.ts", "start"],
      {
        cwd: host,
        env: {
          // Nothing of a workbench these tests themselves run in.
          HOME: root,
          PATH: `${bin}:${process.env.PATH}`,
          NODE_OPTIONS: `--import ${preload}`,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
    started.push(child);
    return child;
  };
  const until = async <T>(what: string, get: () => T | Promise<T>) => {
    for (const end = Date.now() + 60_000; Date.now() < end; await delay(50)) {
      const value = await get();
      if (value) return value;
      if (started.every((c) => c.exitCode !== null || c.signalCode !== null))
        break;
    }
    assert.fail(`No ${what}:\n${output.slice(-4000)}`);
  };
  /** Process IDs a fixture wrote, one per line. */
  const pids = (name: string) =>
    existsSync(resolve(root, name))
      ? readFileSync(resolve(root, name), "utf8").split("\n").filter(Boolean)
      : [];
  const notice = async (): Promise<HostNotice | undefined> => {
    const origin = `http://localhost:${port}`;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/state`, {
        headers: {
          cookie: `${localOwnerCookie(origin)}=${localOwnerKey(token)}`,
        },
        signal: AbortSignal.timeout(2000),
      });
      return (await response.json()).hostUpdate;
    } catch {
      return undefined;
    }
  };
  const request = resolve(data, "update-requested");
  t.after(async () => {
    for (const child of started)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((done) => child.once("close", done)),
          delay(20_000, undefined, { ref: false }),
        ]);
      }
    for (const pid of [...pids("app"), ...pids("launcher"), ...pids("worker")])
      if (alive(Number(pid))) process.kill(Number(pid), "SIGKILL");
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    root,
    origin,
    host,
    data,
    first,
    commit,
    start,
    until,
    pids,
    notice,
    output: () => output,
    url: `http://127.0.0.1:${port}`,
    head: () => git(host, "rev-parse", "HEAD"),
    press: () => writeFileSync(request, ""),
    pressed: () => existsSync(request),
    healthy: () =>
      fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1000),
      }).then(
        (r) => r.ok,
        () => false,
      ),
    noticed: (status: HostNotice["status"], message: RegExp) =>
      until(`${status} ${message}`, async () => {
        const n = await notice();
        return n?.status === status && message.test(n.message) ? n : undefined;
      }),
    /** This checkout's code, at the origin. */
    placeCurrent: () => placeCode(origin),
    /** Adds code that runs before the rest of the launcher. */
    launcherDoes(code: string) {
      const path = resolve(origin, "scripts/local.ts");
      writeFileSync(path, `${code}\n${readFileSync(path, "utf8")}`);
    },
    /** Adds code to the application for once it has migrated the data. */
    applicationDoes(code: string) {
      const path = resolve(origin, "server/index.ts");
      const [before, after] = readFileSync(path, "utf8").split(
        "const workerUrl =",
      );
      writeFileSync(
        path,
        `import { appendFileSync as note } from "node:fs";\n${before}note(${JSON.stringify(resolve(root, "app"))}, process.pid + "\\n");\n${code}\nconst workerUrl =${after}`,
      );
    },
    /** Adds code that runs before the rest of a service: "server/worker.ts" or "runner/main.ts". */
    serviceDoes(entry: string, code: string) {
      const path = resolve(origin, entry);
      writeFileSync(path, `${code}\n${readFileSync(path, "utf8")}`);
    },
    /** Makes the launcher a changed one, with an application that migrates the data. */
    changeLauncher(code = "") {
      const note = `import { appendFileSync as note } from "node:fs";\nnote(${JSON.stringify(resolve(root, "launcher"))}, process.pid + "\\n");`;
      this.launcherDoes(`${note}\n${code}`);
      const path = resolve(origin, "server/migrations.ts");
      appendFileSync(
        path,
        "\nmigrations.push((store) => void store.get('settings', 'settings'));\n",
      );
    },
    /** An application that stays up without ever answering, and dislikes to stop. */
    deafApplication() {
      this.applicationDoes(`
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => setTimeout(() => process.exit(0), 1500));
process.on("message", (m) => m === "stop" && setTimeout(() => process.exit(0), 1500));
await new Promise(() => setInterval(() => {}, 1000));`);
    },
  };
}
const exited = (child: ChildProcess) =>
  new Promise<number | null>((done) =>
    child.exitCode !== null || child.signalCode !== null
      ? done(child.exitCode)
      : child.once("exit", done),
  );
const launcherTest = (name: string, fn: (t: TestContext) => Promise<void>) =>
  test(name, { timeout: 180_000 }, fn);

/** The first launcher has rolled back, and runs what it ran before. */
async function rolledBack(
  w: Awaited<ReturnType<typeof workbench>>,
  launcher: ChildProcess,
  version: number,
  reason: RegExp,
) {
  const failed = await w.noticed("failed", reason);
  assert.equal(failed.step, "start");
  assert.match(failed.message, /failed and was rolled back/);
  assert.equal(w.head(), w.first);
  assert.equal(dataVersionAt(resolve(w.data, "workbench.sqlite")), version);
  assert.equal(await w.healthy(), true);
  assert.equal(launcher.exitCode, null);
  for (const pid of [...w.pids("launcher"), ...w.pids("app")])
    assert.equal(alive(Number(pid)), false, `${pid} still runs`);
}

describe(
  "the local launcher",
  { concurrency: 1, skip: process.platform === "win32" },
  () => {
    launcherTest(
      "a changed launcher whose services do not start is rolled back with its data",
      async (t) => {
        const w = await workbench(t);
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
        // Manual from here on, or it is tried again every minute.
        writeFileSync(resolve(w.data, "manual-updates"), "");
        w.changeLauncher();
        w.applicationDoes("process.exit(7);");
        const next = w.commit("does not start");
        w.press();
        await rolledBack(w, launcher, version, /stopped \(exit code 1\)/);
        assert.equal((await w.notice())!.revision, next);
        assert.ok(
          existsSync(resolve(w.data, `workbench.sqlite.pre-v${version}`)),
          "the successor had migrated the data",
        );
        launcher.kill("SIGTERM");
        assert.equal(await exited(launcher), 0);
        assert.equal(await w.healthy(), false);
      },
    );

    launcherTest(
      "a changed launcher that dies leaves nothing running beside the restored services",
      async (t) => {
        const w = await workbench(t);
        w.changeLauncher(
          `import { existsSync as there } from "node:fs";
setInterval(() => there(${JSON.stringify(resolve(w.root, "app"))}) && process.kill(process.pid, "SIGKILL"), 20);`,
        );
        w.deafApplication();
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
        writeFileSync(resolve(w.data, "manual-updates"), "");
        w.commit("dies with its application running");
        w.press();
        await rolledBack(w, launcher, version, /stopped \(SIGKILL\)/);
        assert.equal(w.pids("app").length, 1);
      },
    );

    launcherTest(
      "a changed launcher killed before it reports its application waits for that to stop before restoring",
      async (t) => {
        const w = await workbench(t);
        // Its services are never reported, as when it dies right after starting one.
        w.changeLauncher(
          `import { existsSync as there } from "node:fs";
const send = process.send?.bind(process);
if (send) process.send = (message, ...rest) => message?.type === "launcher-service" || send(message, ...rest);
setInterval(() => there(${JSON.stringify(resolve(w.root, "app"))}) && process.kill(process.pid, "SIGKILL"), 20);`,
        );
        w.applicationDoes("");
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
        writeFileSync(resolve(w.data, "manual-updates"), "");
        w.commit("dies with its application unreported");
        w.press();
        await rolledBack(w, launcher, version, /stopped \(SIGKILL\)/);
        assert.equal(w.pids("app").length, 1);
      },
    );

    launcherTest(
      "until an update is installed, its application answers only whether it is up",
      async (t) => {
        const w = await workbench(t);
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
        writeFileSync(resolve(w.data, "manual-updates"), "");
        w.changeLauncher();
        w.applicationDoes("");
        // Its worker runs, and never says that it has started.
        w.serviceDoes(
          "server/worker.ts",
          `import { appendFileSync as note } from "node:fs";
note(${JSON.stringify(resolve(w.root, "worker"))}, process.pid + "\\n");
const send = process.send?.bind(process);
if (send) process.send = (message, ...rest) => message?.type === "service-started" || send(message, ...rest);`,
        );
        w.commit("a worker that never starts");
        w.press();
        await w.until("the new worker", () => w.pids("worker").length);
        assert.equal(await w.healthy(), true);
        const state = await fetch(`${w.url}/api/state`);
        assert.equal(state.status, 503);
        await state.body?.cancel();
        assert.equal(await w.notice(), undefined);
        process.kill(Number(w.pids("launcher")[0]), "SIGKILL");
        await rolledBack(w, launcher, version, /stopped \(SIGKILL\)/);
        assert.equal(alive(Number(w.pids("worker")[0])), false);
      },
    );

    for (const [entry, name, code] of [
      ["server/worker.ts", "worker", 5],
      ["runner/main.ts", "operations runner", 6],
    ] as const)
      for (const relaunch of [true, false])
        launcherTest(
          `an update whose ${name} does not start is rolled back${relaunch ? ", from a changed launcher" : ""}`,
          async (t) => {
            const w = await workbench(t);
            const launcher = w.start();
            await w.until("the first start", w.healthy);
            const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
            writeFileSync(resolve(w.data, "manual-updates"), "");
            if (relaunch) w.changeLauncher();
            w.serviceDoes(entry, `process.exit(${code});`);
            // Only changes under server/ and the like restart the services.
            writeFileSync(resolve(w.origin, "server/note.ts"), "export {};\n");
            w.commit(`a ${name} that does not start`);
            w.press();
            const failed = await w.noticed("failed", /rolled back/);
            assert.match(
              failed.message,
              relaunch
                ? /updated launcher stopped \(exit code 1\)/
                : new RegExp(
                    `The ${name} stopped \\(exit code ${code}\\) before it had started`,
                  ),
            );
            if (relaunch)
              assert.match(
                w.output(),
                new RegExp(
                  `The ${name} stopped \\(exit code ${code}\\) before it had started`,
                ),
              );
            await rolledBack(w, launcher, version, /rolled back/);
          },
        );

    launcherTest(
      "an update whose worker is stuck in its startup is rolled back",
      async (t) => {
        // Ten minutes to start are three seconds here.
        const w = await workbench(t, {
          hook: `const later = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => later(fn, ms === 600_000 ? 3000 : ms, ...rest);`,
        });
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
        writeFileSync(resolve(w.data, "manual-updates"), "");
        // It never says that it has started, and cannot act on a drain.
        w.serviceDoes(
          "server/worker.ts",
          `import { appendFileSync as note } from "node:fs";
note(${JSON.stringify(resolve(w.root, "worker"))}, process.pid + "\\n");
const on = process.on.bind(process);
process.on = (event, listener) => on(event, event === "message" ? (m, ...rest) => m === "drain" || listener(m, ...rest) : listener);
const send = process.send?.bind(process);
if (send) process.send = (message, ...rest) => message?.type === "service-started" || send(message, ...rest);`,
        );
        w.commit("a worker stuck in its startup");
        w.press();
        await rolledBack(
          w,
          launcher,
          version,
          /The worker did not start within 10 minutes/,
        );
        assert.equal(alive(Number(w.pids("worker")[0])), false);
      },
    );

    launcherTest(
      "an update whose application stops while its worker starts is rolled back",
      async (t) => {
        const w = await workbench(t);
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
        writeFileSync(resolve(w.data, "manual-updates"), "");
        const workerFile = JSON.stringify(resolve(w.root, "worker"));
        // The worker starts once the application is up, and takes its time.
        w.serviceDoes(
          "server/worker.ts",
          `import { appendFileSync as note } from "node:fs";
note(${workerFile}, process.pid + "\\n");
const send = process.send?.bind(process);
if (send) process.send = (message, ...rest) => message?.type === "service-started" ? setTimeout(() => send(message, ...rest), 2000) : send(message, ...rest);`,
        );
        w.applicationDoes(
          `import { existsSync as there } from "node:fs";
setInterval(() => there(${workerFile}) && process.exit(9), 20);`,
        );
        w.commit("an application that stops while its worker starts");
        w.press();
        await rolledBack(
          w,
          launcher,
          version,
          /application stopped \(exit code 9\) before it served/,
        );
      },
    );

    launcherTest(
      "a launcher that fails before its first start falls back to the version it has",
      async (t) => {
        const w = await workbench(t);
        w.changeLauncher("process.exit(3);");
        w.commit("exits at once");
        const launcher = w.start();
        await w.until("the rollback", () => w.output().includes("restoring"));
        writeFileSync(resolve(w.data, "manual-updates"), "");
        await w.until("the version from before", w.healthy);
        assert.match(w.output(), /stopped \(exit code 3\) before its services/);
        assert.equal(w.head(), w.first);
        assert.equal(launcher.exitCode, null);
      },
    );

    launcherTest(
      "a changed launcher takes over, and from then on its exit is an ordinary one",
      async (t) => {
        const w = await workbench(t);
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        const version = dataVersionAt(resolve(w.data, "workbench.sqlite"));
        w.changeLauncher();
        w.applicationDoes("");
        const next = w.commit("good");
        w.press();
        const updated = await w.noticed("updated", /Workbench updated to/);
        assert.equal(updated.revision, next);
        const [successor] = w.pids("launcher").map(Number);
        assert.equal(alive(successor), true);
        assert.equal(
          dataVersionAt(resolve(w.data, "workbench.sqlite")),
          version + 1,
        );
        // It updates itself in turn, and is responsible as the first one was.
        writeFileSync(resolve(w.data, "manual-updates"), "");
        w.launcherDoes("process.exit(3);");
        w.commit("does not start");
        w.press();
        await w.noticed("failed", /stopped \(exit code 3\)/);
        assert.equal(w.head(), next);
        assert.equal(alive(successor), true);
        // Its end now rolls nothing back, whatever the reason.
        await delay(2000); // Right after an update, exits are its own.
        process.kill(Number(w.pids("app").at(-1)), "SIGKILL");
        assert.equal(await exited(launcher), 1);
        assert.equal(w.head(), next);
        assert.equal(
          dataVersionAt(resolve(w.data, "workbench.sqlite")),
          version + 1,
        );
        assert.doesNotMatch(
          w.output().split("exit code 3").at(-1)!,
          /restoring/,
        );
      },
    );

    for (const [name, stop] of [
      ["SIGTERM", (pid: number) => process.kill(pid, "SIGTERM")],
      // A terminal signals both; this one reaches only the first launcher.
      ["SIGINT", (pid: number) => process.kill(pid, "SIGINT")],
    ] as const)
      launcherTest(
        `${name} during the hand-over stops everything and rolls nothing back`,
        async (t) => {
          const w = await workbench(t);
          const launcher = w.start();
          await w.until("the first start", w.healthy);
          w.changeLauncher();
          w.deafApplication();
          const next = w.commit("never answers");
          await w.until("the new application", () => w.pids("app").length);
          stop(launcher.pid!);
          await exited(launcher);
          for (const pid of [...w.pids("launcher"), ...w.pids("app")])
            assert.equal(alive(Number(pid)), false, `${pid} still runs`);
          assert.equal(w.head(), next);
          assert.doesNotMatch(w.output(), /restoring|rolled back/);
          assert.equal(await w.healthy(), false);
        },
      );

    launcherTest(
      "a launcher started by one that does not wait for it works as before",
      async (t) => {
        const w = await workbench(t);
        const launcher = w.start({ WORKBENCH_UPDATED_TO: w.first });
        await w.noticed("updated", /Workbench updated to/);
        launcher.kill("SIGTERM");
        assert.equal(await exited(launcher), 0);
      },
    );

    launcherTest(
      "a press that comes while the last one is looked for is answered too",
      async (t) => {
        // Presses right after the launcher looked whether somebody had.
        const w = await workbench(t, {
          hook: `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const look = fs.existsSync;
let presses = 0;
fs.existsSync = (path) => {
  const there = look(path);
  if (String(path).endsWith("update-requested") && !there && presses++ === 0) fs.writeFileSync(path, "");
  return there;
};
syncBuiltinESMExports();`,
        });
        writeFileSync(resolve(w.data, "manual-updates"), "");
        w.start();
        await w.noticed("current", /Already up to date/);
        assert.equal(w.pressed(), false);
      },
    );

    launcherTest(
      "a withdrawn version is no longer offered when the latest one failed before, and unpushed commits say why nothing is installed",
      async (t) => {
        const w = await workbench(t);
        writeFileSync(resolve(w.data, "manual-updates"), "");
        w.start();
        await w.until("the first start", w.healthy);
        w.applicationDoes("process.exit(7);");
        const broken = w.commit("does not start");
        await w.noticed("available", new RegExp(broken.slice(0, 7)));
        w.press();
        const failed = await w.noticed("failed", /rolled back/);
        // The failure stays as it is: a fix session starts from it.
        await delay(2500);
        assert.deepEqual(await w.notice(), failed);
        writeFileSync(resolve(w.origin, "server/note.ts"), "export {};\n");
        const later = w.commit("later");
        await w.noticed("available", new RegExp(later.slice(0, 7)));
        git(w.origin, "reset", "-q", "--hard", broken);
        const waiting = await w.noticed("waiting", /failed to install before/);
        assert.match(waiting.message, new RegExp(broken.slice(0, 7)));
        assert.match(waiting.message, /Update now .* tries it again/);
        assert.equal(waiting.revision, w.first);
        await delay(2500);
        assert.deepEqual(await w.notice(), waiting, "It is said once");
        w.press();
        await w.noticed("failed", /rolled back/);
        // Commits of the owner's that origin's main lacks.
        git(w.origin, "reset", "-q", "--hard", w.first);
        git(w.host, "commit", "-q", "--allow-empty", "-m", "mine");
        const ahead = await w.noticed(
          "waiting",
          /does not contain the running/,
        );
        assert.equal(ahead.revision, w.head());
      },
    );

    // The launcher the owner's installation runs now, which knows nothing of this.
    launcherTest(
      "the launcher of ad67f30 updates itself to this one by itself",
      async (t) => {
        const before = "ad67f3004aa077f911195c88e18c7f1d30c7c517";
        if (spawnSync("git", ["cat-file", "-e", before]).status)
          return t.skip(`This clone does not have ${before}`);
        const w = await workbench(t, { from: before });
        const launcher = w.start();
        await w.until("the first start", w.healthy);
        w.placeCurrent();
        const next = w.commit("this change");
        const updated = await w.noticed("updated", /Workbench updated to/);
        assert.equal(updated.revision, next);
        assert.equal(w.head(), next);
        assert.match(w.output(), /The launcher itself changed/);
        assert.equal(launcher.exitCode, null);
        // And it goes on from there by itself.
        w.launcherDoes("");
        const later = w.commit("the next one");
        await w.until("the next update", async () => {
          const n = await w.notice();
          return n?.status === "updated" && n.revision === later;
        });
        launcher.kill("SIGTERM");
        assert.equal(await exited(launcher), 0);
        assert.equal(await w.healthy(), false);
      },
    );

    launcherTest(
      "a successor that hangs is ended with its services",
      async () => {
        // Neither it nor its service stops when asked.
        const hangs = `process.on("SIGTERM", () => {}); process.on("message", () => {}); setInterval(() => {}, 1000);`;
        const successor = spawn(
          process.execPath,
          [
            "-e",
            `${hangs}
const service = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${hangs} console.log("up")`)}], { detached: true, stdio: ["ignore", "pipe", "ignore", "ignore", 4] });
service.stdout.once("data", () => process.send({ type: "launcher-service", pid: service.pid }));`,
          ],
          { stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"] },
        );
        const service = new Promise<number>((done) =>
          successor.on("message", (m: { pid: number }) => done(m.pid)),
        );
        const handOver = followSuccessor(successor, {
          limitMs: 1500,
          graceMs: 200,
        });
        await assert.rejects(handOver.ready, /did not have its services ready/);
        assert.equal(alive(successor.pid!), true);
        await handOver.end();
        assert.equal(successor.signalCode, "SIGKILL");
        assert.equal(alive(await service), false);
      },
    );

    launcherTest(
      "a service the successor never reported keeps the version from before from starting while it runs",
      async () => {
        // Started with the hand-over pipe, it stops neither when asked nor with its launcher.
        const successor = spawn(
          process.execPath,
          [
            "-e",
            `const service = require("node:child_process").spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { detached: true, stdio: ["ignore", "ignore", "ignore", "ignore", 4] });
console.log(service.pid); setTimeout(() => process.exit(1), 300);`,
          ],
          { stdio: ["ignore", "pipe", "ignore", "ipc", "pipe"] },
        );
        const service = new Promise<number>((done) =>
          successor.stdout!.once("data", (pid) => done(Number(String(pid)))),
        );
        const handOver = followSuccessor(successor, { graceMs: 200 });
        await assert.rejects(handOver.ready, /stopped \(exit code 1\)/);
        try {
          await assert.rejects(handOver.end(), /still runs/);
          assert.equal(alive(await service), true);
        } finally {
          process.kill(await service, "SIGKILL");
        }
      },
    );
  },
);
