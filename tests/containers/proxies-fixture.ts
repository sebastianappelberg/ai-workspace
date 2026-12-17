// Runs inside a container of proxies.test.ts. `serve` is the real application
// as a hosted installation runs it, with a session whose preview is a small
// application beside it; `visit NAME COOKIE` opens that preview through the
// proxy as a browser does; `dns` answers Traefik's DNS challenges.
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { request, type RequestOptions } from "node:https";
import { WebSocket, WebSocketServer, type ClientOptions } from "ws";

const [mode, name, cookie] = process.argv.slice(2);

if (mode === "serve") {
  const application = createServer((req, res) => {
    if (req.url === "/events") {
      // One event and then silence: it only arrives if the proxy does not wait.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      return;
    }
    let received = 0;
    req.on("data", (chunk: Buffer) => (received += chunk.length));
    req.on("end", () =>
      res.end(`${req.headers["x-forwarded-host"]} ${received}`),
    );
  });
  new WebSocketServer({ server: application }).on("connection", (ws) =>
    ws.on("message", (message) => ws.send(`echo ${String(message)}`)),
  );
  application.listen(5173, "127.0.0.1");

  mkdirSync(process.env.DATA_DIR!, { recursive: true });
  const { Store } = await import("../../server/store.ts");
  const { Domain } = await import("../../server/domain.ts");
  const { migrate } = await import("../../server/migrations.ts");
  const { readConfig } = await import("../../server/auth.ts");
  const { previewGrant, previewHost } =
    await import("../../server/preview-grants.ts");
  const config = readConfig(),
    database = `${config.dataDir}/workbench.sqlite`,
    store = new Store(database);
  migrate(store, database);
  const domain = new Domain(store),
    owner = config.allowedLogin!;
  const session = domain.createSession(owner, {
    projectId: domain.createProject(owner, "Test").id,
    prompt: "Discuss",
    requestId: "initial",
  });
  const environment = store.require("environments", session.id);
  store.put("environments", {
    ...environment,
    status: "ready",
    definition: { ...environment.definition, ports: [5173] },
    services: [{ port: 5173, target: "http://127.0.0.1:5173" }],
  });
  const cookie = `__Host-workbench_preview=${previewGrant(store, session.id, 5173, "owner", 3_600_000)}`;
  const at = (id: string, port: number) =>
    previewHost(config, id, port).hostname;
  store.close();
  await import("../../server/index.ts");
  console.log(
    JSON.stringify({
      cookie,
      preview: at(session.id, 5173),
      // Neither is a preview: a port nobody declared, and no session at all.
      others: [
        at(session.id, 8080),
        at("00000000-0000-4000-8000-000000000000", 5173),
      ],
    }),
  );
}

if (mode === "visit") {
  const ca = readFileSync(process.env.SSL_CERT_FILE!);
  const ask = (path: string, options: RequestOptions = {}, body?: Buffer) =>
    new Promise<{ status?: number; headers?: object; body: string }>((done) => {
      const sent = request(
        {
          host: "127.0.0.1",
          servername: name,
          ca,
          path,
          agent: false,
          timeout: 20_000,
          ...options,
          headers: { host: name, ...options.headers },
        },
        (response) => {
          let text = "";
          const { statusCode: status, headers } = response;
          const finish = () => done({ status, headers, body: text });
          response.on("data", (chunk) => {
            text += String(chunk);
            if (path === "/events") {
              finish();
              sent.destroy();
            }
          });
          response.on("end", finish);
        },
      );
      sent.on("timeout", () => sent.destroy(new Error("timeout")));
      sent.on("error", (error) => done({ body: String(error) }));
      sent.end(body);
    });
  const mine = { headers: { cookie } };
  const socket = new Promise<string>((done) => {
    const options: ClientOptions & { servername: string } = {
      ca,
      servername: name,
      origin: `https://${name}`,
      headers: { host: name, cookie },
    };
    const ws = new WebSocket("wss://127.0.0.1/", options);
    ws.on("open", () => ws.send("hello"));
    ws.on("message", (message) => {
      done(String(message));
      ws.close();
    });
    ws.on("error", (error) => done(String(error)));
  });
  console.log(
    JSON.stringify({
      page: await ask("/", mine),
      stranger: await ask("/"),
      events: await ask("/events", mine),
      upload: await ask(
        "/",
        { ...mine, method: "POST" },
        Buffer.alloc(5_000_000),
      ),
      socket: await socket,
    }),
  );
}

// From the two calls of the httpreq provider to those of pebble-challtestsrv.
if (mode === "dns")
  createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const { fqdn: host, value } = JSON.parse(body);
    const { ok } = await fetch(
      `http://127.0.0.1:8055/${req.url === "/present" ? "set" : "clear"}-txt`,
      { method: "POST", body: JSON.stringify({ host, value }) },
    );
    res.writeHead(ok ? 200 : 500).end();
  }).listen(8056, "127.0.0.1");
