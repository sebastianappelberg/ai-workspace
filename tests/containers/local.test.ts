import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { localOwnerCookie, localOwnerKey } from "../../server/auth.ts";
import { stopChild } from "../../server/child-process.ts";
import { loadLocal } from "../../server/local.ts";

for (const mode of ["start", "dev"]) {
  test(
    `local ${mode} starts the UI and worker without subscriptions and accepts UI sign-in`,
    { timeout: 120_000 },
    async () => {
      const home = mkdtempSync(resolve(tmpdir(), "workbench-local-start-"));
      const probe = createServer();
      await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
      const port = (probe.address() as { port: number }).port;
      await new Promise<void>((done) => probe.close(() => done()));
      const config = loadLocal(process.cwd(), { WORKBENCH_HOME: home });
      appendFileSync(
        config.envFile,
        `\nPORT=${port}\nOPEN_BROWSER=false\nAUTO_UPDATE=false\nAGENT_IMAGE_UPDATE_HOURS=0\nAGENT_IMAGE=${process.env.AGENT_IMAGE || "workspace-agent:local"}\n`,
      );
      // Relay the test's IPC stop as Ctrl+C so Windows also exercises the
      // launcher's normal worker-before-application shutdown.
      const launcher = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `process.argv[2] = ${JSON.stringify(mode)};
       process.on("message", message => { if (message === "stop") process.emit("SIGINT"); });
       await import("./scripts/local.ts");`,
        ],
        {
          // Never let a host's relocatable launcher settings point this
          // disposable installation at its real storage or network addresses.
          env: {
            ...process.env,
            WORKBENCH_HOME: home,
            DATA_DIR: config.dataDir,
            EXECUTION_DIR: config.executionDir,
            REPOSITORY_ROOT: config.repositoryRoot,
            APP_ORIGIN: `http://localhost:${port}`,
            PREVIEW_ORIGIN: `http://preview.localhost:${port}`,
            HOST: "127.0.0.1",
            AUTO_UPDATE: "false",
            OPEN_BROWSER: "false",
            AGENT_IMAGE_UPDATE_HOURS: "0",
            PUBLISH_HOST: "",
            WORKER_PUBLIC_URL: "",
            PREVIEW_PORTS: "",
            WORKBENCH_OWNER_TOKEN: undefined,
          },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        },
      );
      const origin = `http://127.0.0.1:${port}`;
      const headers = {
        cookie: `${localOwnerCookie(`http://localhost:${port}`)}=${localOwnerKey(config.workerToken)}`,
        origin: `http://localhost:${port}`,
        "content-type": "application/json",
      };
      const until = async (check: () => Promise<boolean>) => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          assert.equal(
            launcher.exitCode,
            null,
            "launcher exited before setup completed",
          );
          if (await check()) return;
          assert.ok(Date.now() < deadline, "timed out waiting for local setup");
          await new Promise((done) => setTimeout(done, 200));
        }
      };
      const state = async () =>
        (await fetch(`${origin}/api/state`, { headers })).json();
      try {
        await until(async () => {
          try {
            const view = await state();
            if (view.worker.status !== "ready") return false;
            assert.deepEqual(view.worker.subscriptions, {
              codex: false,
              claude: false,
              antigravity: false,
            });
            return true;
          } catch (error) {
            if (error instanceof TypeError) return false; // Listener not ready yet.
            throw error;
          }
        });
        const html = await (await fetch(origin, { headers })).text();
        assert.match(html, /<div id="root">/);
        assert.equal(html.includes("/@vite/client"), mode === "dev");
        // These owner requests are the same ones Settings uses. No account is
        // approved, and the prompt's URL and one-time code are never printed.
        for (const harness of ["claude", "codex"]) {
          const response = await fetch(
            `${origin}/api/subscriptions/${harness}/login`,
            { method: "POST", headers },
          );
          assert.equal(response.status, 200);
          await until(async () => {
            const login = (await state()).logins.find(
              (entry: { harness: string }) => entry.harness === harness,
            );
            assert.notEqual(
              login?.status,
              "failed",
              `${harness} sign-in failed before its prompt`,
            );
            return login?.status === "awaiting_user";
          });
        }
      } finally {
        const forced = await stopChild(launcher);
        assert.equal(forced, false, "launcher did not stop gracefully");
        assert.equal(launcher.exitCode, 0);
        assert.equal(existsSync(config.codexAuthFile), false);
        assert.equal(existsSync(config.claudeCredentialsFile), false);
        assert.equal(existsSync(config.agyCredentialsFile), false);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
}
