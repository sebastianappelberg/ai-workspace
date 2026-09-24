import { serve } from "@hono/node-server";
import { resolve } from "node:path";
import { Store } from "./store.ts";
import { readConfig } from "./auth.ts";
import { createApp } from "./app.ts";
import { createGitHubConnection } from "./github.ts";
const config = readConfig();
const store = new Store(resolve(config.dataDir, "workspace.sqlite"));
const github = createGitHubConnection(store, config.dataDir);
const app = createApp(store, config, fetch, github);
const server = serve(
  {
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: Number(process.env.PORT || 3000),
  },
  () => console.log(`Workspace listening on ${config.origin}`),
);
let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  server.close(async () => {
    await github.stop();
    store.close();
    process.exit(0);
  });
};
process.on("SIGTERM", close);
process.on("SIGINT", close);
