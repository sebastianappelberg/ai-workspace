import test, { type TestContext } from "node:test";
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
import { dataVersionAt, type HostNotice } from "../server/supervisor.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";

// The real launcher, application, worker and runner, in a checkout that
// follows an origin of its own. Only Docker is a stub. The launcher tests are
// split over several files because they take minutes one after another.

const token = "ab".repeat(32);
const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
export function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-C", cwd, ...identity, ...args], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
/**
 * A free port for the application whose next one, the worker's, is free too.
 * The launcher refuses either when it is taken at its start. Tests run
 * concurrently, and their outgoing connections take ephemeral ports, so a port
 * freed from that range can be taken again before the launcher binds it. Choose
 * below the ephemeral range, where only other probes compete.
 */
export async function freeLauncherPort() {
  const bindable = (port: number) =>
    new Promise<boolean>((done) => {
      const probe = createServer();
      probe.once("error", () => done(false));
      probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
    });
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    if ((await bindable(port)) && (await bindable(port + 1))) return port;
  }
  throw new Error("No free port pair for the launcher");
}
export const alive = (pid: number) => {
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

export async function workbench(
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
  const port = await freeLauncherPort();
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
      [...(from ? ["--import", "tsx"] : []), "scripts/local.ts", "start"],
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
export const exited = (child: ChildProcess) =>
  new Promise<number | null>((done) =>
    child.exitCode !== null || child.signalCode !== null
      ? done(child.exitCode)
      : child.once("exit", done),
  );
export const launcherTest = (
  name: string,
  fn: (t: TestContext) => Promise<void>,
) => test(name, { timeout: 180_000 }, fn);

/** The first launcher has rolled back, and runs what it ran before. */
export async function rolledBack(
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
