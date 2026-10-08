import { spawn } from "node:child_process";
import { test as base } from "@playwright/test";
export { expect } from "@playwright/test";

// Every worker gets its own fixture server (store, ports, preview app), so
// journeys can run in parallel without sharing state. Tests within a worker
// still share it, as they did when the whole suite ran serially.
export const test = base.extend<{}, { serverOrigin: string }>({
  serverOrigin: [
    async ({}, use, workerInfo) => {
      const port = 4300 + workerInfo.parallelIndex * 4;
      const origin = `http://127.0.0.1:${port}`;
      const server = spawn(
        process.execPath,
        ["--import", "tsx", "tests/browser-server.ts"],
        {
          env: {
            ...process.env,
            BROWSER_PORT: String(port),
            BROWSER_PREVIEW_APP_PORT: String(port + 2),
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let stderr = "";
      server.stderr!.on("data", (chunk) => (stderr += chunk));
      const exited = new Promise<void>((done) =>
        server.once("exit", () => done()),
      );
      const deadline = Date.now() + 20_000;
      for (;;) {
        if (server.exitCode !== null)
          throw new Error(`Browser fixture server exited:\n${stderr}`);
        if (Date.now() > deadline)
          throw new Error(`Browser fixture server did not start:\n${stderr}`);
        try {
          if ((await fetch(`${origin}/api/health`)).ok) break;
        } catch {}
        await new Promise((done) => setTimeout(done, 100));
      }
      await use(origin);
      server.kill("SIGTERM");
      await exited;
    },
    { scope: "worker" },
  ],
  baseURL: async ({ serverOrigin }, use) => use(serverOrigin),
});
