import { getRequestListener } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { previewDoors, previewGateway } from "./preview.ts";
import { WebSocket, WebSocketServer } from "ws";
import { Store, entity } from "./store.ts";
import { hostNoticeSchema } from "./validation.ts";
import { migrate } from "./migrations.ts";
import { readConfig, authenticated, validOwnerOrigin } from "./auth.ts";
import { createApp } from "./app.ts";
import { WorkerGateway } from "./gateway.ts";
import { createGitHubConnection } from "./github.ts";
import { Domain } from "./domain.ts";
import { developmentUi } from "./dev-ui.ts";
export const config = readConfig();
const database = resolve(config.dataDir, "workbench.sqlite");
export const store = new Store(database);
const migrated = migrate(store, database);
if (migrated.to !== migrated.from)
  console.log(
    `Workbench data migrated from version ${migrated.from} to ${migrated.to}.`,
  );
const workerUrl = process.env.WORKER_URL || "http://127.0.0.1:3081";
const github = createGitHubConnection(store, config.dataDir);
github.warm();
const gateway = new WorkerGateway(workerUrl, config.workerToken || "");
// Each session's own address is served by the workbench, which lets in only
// its owner and holders of a share link.
const doors = previewDoors(store, config, process.env.HOST || "127.0.0.1");
const app = createApp(store, config, gateway, github, doors.listening),
  domain = new Domain(store);
const developing = process.env.WORKBENCH_DEV_UI === "true";
if (!developing) {
  app.use("/*", serveStatic({ root: "./dist" }));
  app.get("*", serveStatic({ path: "./dist/index.html" }));
}
const listener = getRequestListener(app.fetch);
const preview = previewGateway(store, config);
doors.reconcile();
const doorTimer = setInterval(() => doors.reconcile(), 1000);
export const server = createServer((req, res) => {
  if (preview.http(req, res)) return;
  if (ui?.handles(req))
    return ui.middlewares(req, res, () => void listener(req, res));
  void listener(req, res);
});
const ui = developing ? await developmentUi(server, config) : undefined;
const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on("upgrade", async (req, socket, head) => {
  if (preview.upgrade(req, socket, head)) return;
  if (ui?.socket(req)) return;
  try {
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
    if (!validOwnerOrigin(c.req.raw.headers, config))
      throw new Error("Origin denied");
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
server.listen(
  Number(process.env.PORT || 3080),
  process.env.HOST || "127.0.0.1",
  () => console.log(`Workbench listening on ${config.origin}`),
);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const ws of sockets.clients) ws.close();
  clearInterval(doorTimer);
  doors.close();
  server.close();
  setTimeout(() => server.closeAllConnections(), 500);
  await ui?.close();
  await github.stop();
  setTimeout(() => {
    store.close();
    process.exit(0);
  }, 1000);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
// The local launcher stops children over IPC because signals cannot request a
// graceful exit on Windows. The channel must not keep the process alive.
process.channel?.unref();
process.on("message", (message: any) => {
  if (message === "stop") void stop();
  // The launcher reports updates of its own checkout for the header notice.
  else if (message?.type === "host-update")
    store.transaction(() => {
      store.put("meta", {
        ...entity("host:update"),
        value: JSON.stringify(hostNoticeSchema.parse(message.notice)),
      });
      store.event("host.updated", {});
    });
});
