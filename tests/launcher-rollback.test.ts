import { describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { dataVersionAt } from "../server/supervisor.ts";
import {
  alive,
  exited,
  launcherTest,
  rolledBack,
  workbench,
} from "./launcher-fixture.ts";

// Updates whose changed launcher fails before it has taken over.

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
  },
);
