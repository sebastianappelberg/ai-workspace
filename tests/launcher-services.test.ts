import { describe } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { dataVersionAt } from "../server/supervisor.ts";
import {
  alive,
  launcherTest,
  rolledBack,
  workbench,
} from "./launcher-fixture.ts";

// Updates whose application, worker or operations runner does not start.

describe(
  "the local launcher",
  { concurrency: 1, skip: process.platform === "win32" },
  () => {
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
  },
);
