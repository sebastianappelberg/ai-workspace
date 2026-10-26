import { availableParallelism, totalmem } from "node:os";
import { defineConfig } from "@playwright/test";
// Each worker starts its own fixture server (tests/browser/fixtures.ts), so
// the suite can run in parallel. A worker is a browser, its renderer and a
// fixture server: about two cores and up to 768 MB under load. Beyond that,
// workers only compete: one on a dual-core machine, two on four cores or in a
// 2 GB container, at most three. Override with --workers.
const memory = Math.min(process.constrainedMemory() || Infinity, totalmem());
export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: true,
  workers: Math.max(
    1,
    Math.min(
      3,
      Math.floor(availableParallelism() / 2),
      Math.floor(memory / (768 * 2 ** 20)),
    ),
  ),
  retries: 0,
  timeout: 30_000,
  use: {
    trace: "retain-on-failure",
    // Containers often give /dev/shm only 64 MB, which crashes Chromium tabs
    // once several run at once.
    launchOptions: { args: ["--disable-dev-shm-usage"] },
  },
});
