import { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { dataVersionAt, followSuccessor } from "../server/supervisor.ts";
import {
  alive,
  exited,
  git,
  launcherTest,
  workbench,
} from "./launcher-fixture.ts";

// Handing over to a changed launcher, and updating from one version to the next.

describe(
  "the local launcher",
  { concurrency: 1, skip: process.platform === "win32" },
  () => {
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
        // Killed, it closes the hand-over pipe a moment before it is gone.
        const pid = await service;
        for (const end = Date.now() + 2000; alive(pid) && Date.now() < end;)
          await delay(20);
        assert.equal(alive(pid), false);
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
        const handOver = followSuccessor(successor, {
          graceMs: 200,
          lateMs: 1000,
        });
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
