import { spawn } from "node:child_process";
import { test as base } from "@playwright/test";
import { localOwnerCookie, localOwnerKey } from "../../server/auth.ts";
export { expect } from "@playwright/test";
// Matches the worker token in tests/browser-server.ts.
const owner = (origin: string) => ({
  name: localOwnerCookie(origin),
  value: localOwnerKey("browser-worker"),
});

// Every worker gets its own fixture server (store, ports, preview app), so
// journeys can run in parallel without sharing state. Tests within a worker
// share its server, which restores the seeded data before each one, so no
// journey depends on which others ran before it.
export const test = base.extend<
  { fresh: void },
  { serverOrigin: string; serverHost: string }
>({
  // Passkeys need a name, not an address, so their journeys use localhost in
  // a worker of their own.
  serverHost: ["127.0.0.1", { scope: "worker", option: true }],
  serverOrigin: [
    async ({ serverHost }, use, workerInfo) => {
      const port = 4300 + workerInfo.parallelIndex * 4;
      const origin = `http://${serverHost}:${port}`;
      const server = spawn(
        process.execPath,
        ["--import", "tsx", "tests/browser-server.ts"],
        {
          env: {
            ...process.env,
            BROWSER_PORT: String(port),
            BROWSER_HOST: serverHost,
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
  fresh: [
    async ({ serverOrigin }, use) => {
      const { name, value } = owner(serverOrigin);
      const response = await fetch(`${serverOrigin}/api/test/reset`, {
        method: "POST",
        headers: { cookie: `${name}=${value}`, origin: serverOrigin },
      });
      if (!response.ok)
        throw new Error(`Fixture reset failed: ${await response.text()}`);
      await use();
    },
    { auto: true },
  ],
  baseURL: async ({ serverOrigin }, use) => use(serverOrigin),
  // The owner signs in through the launcher's link; journeys start signed in.
  context: async ({ context, serverOrigin }, use) => {
    await context.addCookies([{ ...owner(serverOrigin), url: serverOrigin }]);
    await use(context);
  },
  request: async ({ playwright, serverOrigin }, use) => {
    const { name, value } = owner(serverOrigin);
    const request = await playwright.request.newContext({
      baseURL: serverOrigin,
      extraHTTPHeaders: { cookie: `${name}=${value}` },
    });
    await use(request);
    await request.dispose();
  },
});
