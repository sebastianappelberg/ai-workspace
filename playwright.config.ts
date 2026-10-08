import { defineConfig } from "@playwright/test";
// Each worker starts its own fixture server (tests/browser/fixtures.ts), so
// the suite can run in parallel. One worker by default: on the dual-core
// development machine extra workers only compete for CPU. Override with
// --workers on larger machines or CI.
export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: true,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  use: { trace: "retain-on-failure" },
});
