import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { acquireInstallation } from "../server/installation.ts";
import { command } from "../server/execution.ts";

test("direct application startup refuses an owned database before creating data", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-startup-ownership-"));
  const database = resolve(root, "workbench.sqlite");
  const release = acquireInstallation(database);
  try {
    const result = await command(
      process.execPath,
      ["--import", "tsx", "server/index.ts"],
      {
        env: {
          PATH: process.env.PATH,
          DATA_DIR: root,
          APP_ORIGIN: "http://localhost:39991",
          PORT: "39991",
        },
        timeout: 15_000,
      },
    );
    assert.notEqual(result.code, 0);
    assert.match(
      result.stderr,
      /Another workbench application owns this database/,
    );
    assert.equal(existsSync(database), false);
    assert.equal(existsSync(resolve(root, "setup-code")), false);
  } finally {
    release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("database ownership ignores ports, survives crashes and permits clean handover", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-ownership-"));
  const database = resolve(root, "workbench.sqlite");
  const children: ChildProcess[] = [];
  const start = () => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { acquireInstallation } from './server/installation.ts';
       try {
         const release = acquireInstallation(process.argv[1]);
         process.send('owned');
         process.on('message', () => { release(); process.exit(0); });
       } catch (error) { process.send(error.message); process.exit(1); }`,
        database,
      ],
      {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: { ...process.env, PORT: String(32000 + children.length) },
      },
    );
    children.push(child);
    return child;
  };
  try {
    const first = start();
    assert.deepEqual(await once(first, "message"), ["owned", undefined]);
    const contender = start();
    const exited = once(contender, "exit");
    assert.match(
      String((await once(contender, "message"))[0]),
      /Another workbench application/,
    );
    assert.equal((await exited)[0], 1);
    // Acquiring ownership never opens or migrates the application's database.
    assert.equal(existsSync(database), false);
    const crashed = once(first, "exit");
    first.kill("SIGKILL");
    await crashed;
    const next = start();
    assert.equal((await once(next, "message"))[0], "owned");
    const stopped = once(next, "exit");
    next.send("stop");
    await stopped;
    const release = acquireInstallation(database);
    release();
    release();
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }),
    );
    rmSync(root, { recursive: true, force: true });
  }
});

test("aliases of an installation share ownership and independent installations do not", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-ownership-alias-"));
  const real = resolve(root, "data");
  const release = acquireInstallation(resolve(real, "workbench.sqlite"));
  try {
    symlinkSync(
      real,
      resolve(root, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.throws(
      () => acquireInstallation(resolve(root, "alias/workbench.sqlite")),
      /Another workbench application/,
    );
    const independent = acquireInstallation(
      resolve(root, "other/workbench.sqlite"),
    );
    independent();
  } finally {
    release();
    rmSync(root, { recursive: true, force: true });
  }
});
