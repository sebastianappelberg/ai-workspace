import { serve } from "@hono/node-server";
import { Server } from "node:http";
import { resolve } from "node:path";
import { Store, entity, now } from "./store.ts";
import { readConfig } from "./auth.ts";
import { createApp } from "./app.ts";
import { createGitHubConnection } from "./github.ts";
import {
  checkHttpMonitors,
  evaluateMonitors,
  recordStartupGap,
  recordTick,
  createMonitor,
} from "./monitoring.ts";
const config = readConfig();
const store = new Store(resolve(config.dataDir, "workspace.sqlite"));
const github = createGitHubConnection(store, config.dataDir);
const app = createApp(store, config, fetch, github);
const selfHealthUrl = `http://127.0.0.1:${process.env.PORT || 3000}/api/health`;
const existingSelfMonitor = store
  .list("monitors")
  .find(
    (m) =>
      m.projectId === "workspace" &&
      m.name === "Workspace" &&
      m.kind === "http" &&
      /^http:\/\/127\.0\.0\.1:\d+\/api\/health$/.test(m.url || ""),
  );
if (existingSelfMonitor && existingSelfMonitor.url !== selfHealthUrl)
  store.put("monitors", {
    ...existingSelfMonitor,
    url: selfHealthUrl,
    status: "unknown",
    lastObservedAt: undefined,
    consecutiveFailures: 0,
  });
if (
  !store
    .list("monitors")
    .some((m) => m.id === "workspace-health" || m.name === "Workspace")
)
  createMonitor(store, {
    projectId: "workspace",
    name: "Workspace",
    kind: "http",
    url: selfHealthUrl,
    timezone: "UTC",
    intervalSeconds: 300,
    graceSeconds: 60,
    maxRuntimeSeconds: 300,
  });
recordStartupGap(store);
let checking = false;
const tick = async () => {
  if (checking) return;
  checking = true;
  try {
    await checkHttpMonitors(store);
    evaluateMonitors(store);
    recordTick(store);
  } catch (error) {
    console.error("Monitoring tick failed", error);
  } finally {
    checking = false;
  }
};
const timer = setInterval(tick, 30_000);
const server = serve(
  {
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: Number(process.env.PORT || 3000),
  },
  () => {
    console.log(`Workspace listening on ${config.origin}`);
    void tick();
  },
);
let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  server.close(async () => {
    await github.stop();
    recordTick(store);
    store.put("gaps", {
      ...entity(),
      start: now(),
      reason: "Deployment stopped; monitoring unavailable until restart.",
    });
    store.close();
    process.exit(0);
  });
  // Open browser tabs hold /api/events streams that never end on their own,
  // so close() would wait forever. Let ordinary requests finish, then drop the rest.
  if (server instanceof Server)
    setTimeout(() => server.closeAllConnections(), 2_000);
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
