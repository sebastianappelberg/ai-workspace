import { getRequestListener } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { previewGateway } from "./preview.ts";
import { WebSocket, WebSocketServer } from "ws";
import { Store } from "./store.ts";
import { readConfig, authenticated } from "./auth.ts";
import { createApp } from "./app.ts";
import { WorkerGateway } from "./gateway.ts";
import { createGitHubConnection } from "./github.ts";
import { Domain } from "./domain.ts";
export const config = readConfig();
export const store = new Store(resolve(config.dataDir, "workbench.sqlite"));
const workerUrl = process.env.WORKER_URL || "http://127.0.0.1:3081";
const github = createGitHubConnection(store, config.dataDir);
const gateway = new WorkerGateway(workerUrl, config.workerToken || "");
const app = createApp(store, config, gateway, github),
  domain = new Domain(store);
app.use("/*", serveStatic({ root: "./dist" }));
app.get("*", serveStatic({ path: "./dist/index.html" }));
const listener = getRequestListener(app.fetch);
const preview = previewGateway(store, config);
export const server = createServer((req, res) => {
  if (preview.http(req, res)) return;
  void listener(req, res);
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on("upgrade", async (req, socket, head) => {
  if (preview.upgrade(req, socket, head)) return;
  try {
    if (req.headers.origin !== config.origin) throw new Error("Origin denied");
    const path = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/terminal$/.exec(
      req.url || "",
    );
    if (!path) throw new Error("Unknown socket");
    const c = {
      req: {
        url: config.origin + (req.url || ""),
        raw: new Request(config.origin + (req.url || ""), {
          headers: req.headers as HeadersInit,
        }),
      },
    } as any;
    const owner = authenticated(c, store, config);
    if (!owner) throw new Error("Unauthorized");
    const session = domain.session(path[1], owner);
    if (
      session.writer !== "owner" ||
      session.activeExecutionId ||
      session.readOnly
    )
      throw new Error("Manual control required");
    const upstream = new WebSocket(
      workerUrl.replace(/^http/, "ws") + `/terminal/${session.id}`,
      { headers: { Authorization: `Bearer ${config.workerToken}` } },
    );
    upstream.once("error", () => socket.destroy());
    upstream.once("open", () => {
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const timer = setInterval(() => {
          const s = store.get("sessions", session.id);
          if (s?.writer !== "owner" || s.activeExecutionId) {
            ws.close(1008, "Manual control released");
            upstream.close();
          }
        }, 1000);
        ws.on("message", (data) => {
          const s = store.get("sessions", session.id);
          if (s?.writer !== "owner" || s.readOnly || s.activeExecutionId) {
            ws.close(1008);
            return;
          }
          upstream.send(data);
        });
        upstream.on("message", (data) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(data);
        });
        ws.on("close", () => {
          clearInterval(timer);
          upstream.close();
        });
        upstream.on("close", () => ws.close());
      });
    });
  } catch {
    socket.destroy();
  }
});
server.listen(Number(process.env.PORT || 3080), "127.0.0.1", () =>
  console.log(`Workbench listening on ${config.origin}`),
);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const ws of sockets.clients) ws.close();
  server.close();
  setTimeout(() => server.closeAllConnections(), 500);
  await github.stop();
  setTimeout(() => {
    store.close();
    process.exit(0);
  }, 1000);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
