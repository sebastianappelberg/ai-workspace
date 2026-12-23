import { getRequestListener } from "@hono/node-server";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { frontDoor } from "./front-door.ts";
import { previewDoors, previewGateway } from "./preview.ts";
import { createPreviews } from "./preview-use.ts";
import { Store } from "./store.ts";
import { migrate } from "./migrations.ts";
import { acquireInstallation } from "./installation.ts";
import { readConfig } from "./auth.ts";
import { createApp } from "./app.ts";
import { WorkerGateway } from "./gateway.ts";
import { createGitHubConnection } from "./github.ts";
import { terminalSockets } from "./terminal-socket.ts";
import { developmentUi } from "./dev-ui.ts";
import { serveBuiltUi } from "./static-ui.ts";
import { listenTlsAsk } from "./tls-ask.ts";
import { startEventRetention, startLeaseRecovery } from "./recovery.ts";
import { ensureSetupCode } from "./setup.ts";
import {
  OperationsData,
  startOperationsRetention,
} from "./connections/index.ts";
export const config = readConfig();
const database = resolve(config.dataDir, "workbench.sqlite");
const releaseInstallation = acquireInstallation(database);
process.once("exit", releaseInstallation);
// The installer shows this code to whoever set up the host.
const setupCodePath = config.setup
  ? ensureSetupCode(config.dataDir)
  : undefined;
export const store = new Store(database);
const migrated = migrate(store, database);
if (migrated.to !== migrated.from)
  console.log(
    `Workbench data migrated from version ${migrated.from} to ${migrated.to}.`,
  );
const workerUrl = process.env.WORKER_URL || "http://127.0.0.1:3081";
const github = createGitHubConnection(store, config.dataDir);
const gateway = new WorkerGateway(workerUrl, config.workerToken || "");
// Each session's own address is served by the workbench, which lets in only
// its owner and holders of a share link.
const previews = createPreviews(store, gateway);
const doors = previewDoors(
  store,
  config,
  process.env.HOST || "127.0.0.1",
  previews,
);
// Collected observations live beside the database, not in it.
const operationsData = new OperationsData(
  resolve(config.dataDir, "operations.sqlite"),
);
// History collected before resources were shared moves to its resource once.
const rekey = store.get("meta", "operations:rekey");
if (rekey) {
  operationsData.rekey(JSON.parse(rekey.value));
  store.remove("meta", rekey.id);
}
const app = createApp(
    store,
    config,
    gateway,
    github,
    doors.listening,
    fetch,
    operationsData,
    previews,
  ),
  // The application's own Domain: automations installed the schedule tick
  // on it, so recovery fires due schedules. A second Domain would not.
  { domain } = app;
// The local launcher starts it held where it may still roll an update back,
// together with the data from before it (scripts/local.ts): it then answers
// only whether it is up, and does nothing else until it is told to serve.
let held = process.env.WORKBENCH_HOLD === "true";
let stopBackground = () => {};
function serve() {
  held = false;
  github.warm();
  const stops = [
    startLeaseRecovery(domain),
    startEventRetention(store),
    startOperationsRetention(operationsData),
  ];
  doors.reconcile();
  const doorTimer = setInterval(() => doors.reconcile(), 1000);
  stopBackground = () => {
    for (const stop of stops) stop();
    clearInterval(doorTimer);
  };
}
const developing = process.env.WORKBENCH_DEV_UI === "true";
if (!developing) serveBuiltUi(app);
const listener = getRequestListener(app.fetch);
const preview = previewGateway(store, config, previews);
const door = frontDoor(config);
// Only hosted installations set the port (deploy/ai-workspace.service).
const askPort = Number(process.env.TLS_ASK_PORT || 0);
const ask = askPort ? listenTlsAsk(store, config, askPort) : undefined;
if (!held) serve();
export const server = createServer((req, res) => {
  if (held && req.url?.split("?")[0] !== "/api/health") {
    res.writeHead(503, { "retry-after": "1", "content-type": "text/plain" });
    res.end("The workbench is starting.\n");
    return;
  }
  if (door.http(req, res)) return;
  if (preview.http(req, res)) return;
  if (ui?.handles(req))
    return ui.middlewares(req, res, () => void listener(req, res));
  void listener(req, res);
});
const ui = developing ? await developmentUi(server, config) : undefined;
const terminals = terminalSockets(store, config, domain, workerUrl);
server.on("upgrade", (req, socket, head) => {
  if (held) return socket.destroy();
  if (door.upgrade(req, socket, head)) return;
  if (preview.upgrade(req, socket, head)) return;
  if (ui?.socket(req)) return;
  if (!terminals.upgrade(req, socket, head)) socket.destroy();
});
server.listen(
  Number(process.env.PORT || 3080),
  process.env.HOST || "127.0.0.1",
  () => {
    console.log(`Workbench listening on ${config.origin}`);
    if (setupCodePath)
      console.log(
        `No owner is set up yet. Open ${config.origin}/setup and enter the setup code from ${setupCodePath}.`,
      );
  },
);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  stopBackground();
  for (const ws of terminals.sockets.clients) ws.close();
  doors.close();
  ask?.close();
  server.close();
  setTimeout(() => server.closeAllConnections(), 500);
  await ui?.close();
  await github.stop();
  setTimeout(() => {
    store.close();
    operationsData.close();
    process.exit(0);
  }, 1000);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
// The local launcher stops children over IPC because signals cannot request a
// graceful exit on Windows. The channel must not keep the process alive.
process.channel?.unref();
// It never outlives the launcher that started it.
process.on("disconnect", () => void stop());
if (process.send && !process.connected) void stop();
// A failed update also starts a session that fixes it (server/update-fix.ts).
const hostNotice = (notice: unknown) => app.hostNotice(notice);
// The launcher reports again what still holds, so what an earlier one last
// said about how things stood, or was doing, does not outlive it.
if (config.hostUpdates === "launcher") {
  const last = store.get("meta", "host:update");
  if (
    last &&
    ["available", "waiting", "running"].includes(JSON.parse(last.value).status)
  )
    store.remove("meta", last.id);
}
process.on("message", (message: unknown) => {
  if (message === "stop") void stop();
  else if (message === "serve" && held && !stopping) serve();
  // The launcher reports updates of its own checkout for the header notice.
  else if (
    message &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "host-update" &&
    "notice" in message
  )
    hostNotice(message.notice);
});
// A hosted installation's updater (deploy/update.sh) leaves its latest notice
// here: its progress, what it did before starting the application, or why the
// running release stays. It runs at the owner's request too, so look often.
function readHostNotice(file: string) {
  try {
    const notice = JSON.parse(readFileSync(file, "utf8"));
    const known = store.get("meta", "host:update")?.value;
    if (!known || JSON.parse(known).at !== notice.at) hostNotice(notice);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.error(`Ignoring the update notice: ${(error as Error).message}`);
  }
}
const noticeFile = process.env.HOST_NOTICE_FILE;
if (noticeFile) {
  readHostNotice(noticeFile);
  setInterval(() => readHostNotice(noticeFile), 5_000).unref();
}
