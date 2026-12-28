import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  type ClientRequest,
} from "node:http";
import type { Duplex } from "node:stream";
import httpProxy from "http-proxy";
import { previewOpen, type Environment } from "../shared/types.ts";
import type { Store } from "./store.ts";
import { createPreviews, type Previews } from "./preview-use.ts";
import { ownerHeader, previewOwnerToken, type Config } from "./auth.ts";
import {
  previewSession,
  previewAccess,
  previewCookie,
  previewExchange,
  previewTarget,
  type PreviewRole,
} from "./preview-grants.ts";

// Applications in previews never receive these, under the `__Host-` names used
// over HTTPS or the bare ones.
const gatewayCookie =
  /^\s*(?:__Host-)?(?:workbench_preview|workbench_door(?:_\d+)?|workbench_local_\d+|workspace_session|workspace_oauth|workspace_setup)\s*=/;
function stripGatewayCookies(request: ClientRequest) {
  const value = String(request.getHeader("cookie") || "")
    .split(";")
    .filter((part) => !gatewayCookie.test(part))
    .join(";");
  if (value.trim()) request.setHeader("cookie", value);
  else request.removeHeader("cookie");
}

const cookies = (req: IncomingMessage) =>
  Object.fromEntries(
    (req.headers.cookie || "").split(";").map((x) => x.trim().split("=")),
  );
/**
 * Only the workbench says who the owner is: a header a browser sent is
 * dropped, and owner requests get the session's own value.
 */
function vouch(
  req: IncomingMessage,
  config: Config,
  sessionId: string,
  role: PreviewRole,
  protocol: string,
): Record<string, string> {
  delete req.headers[ownerHeader];
  // Never extend forwarding information supplied by preview code or browsers.
  for (const name of [
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-forwarded-port",
  ])
    delete req.headers[name];
  return {
    "x-forwarded-host": req.headers.host || "",
    "x-forwarded-proto": protocol.replace(/:$/, ""),
    ...(role === "owner" && config.workerToken
      ? { [ownerHeader]: previewOwnerToken(config.workerToken, sessionId) }
      : {}),
  };
}

/** On every answer from a preview's hostname, whichever proxy is in front. */
const previewHeaders = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/** Opening a page, not a script's request or a poll. */
const pageVisit = (req: IncomingMessage) =>
  req.method === "GET" &&
  (req.headers["sec-fetch-mode"]
    ? req.headers["sec-fetch-mode"] === "navigate"
    : /text\/html/.test(String(req.headers.accept)));

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Answers a request with access to a preview that isn't open. Only a page
 * visit starts it: tabs left open keep reconnecting and polling, which would
 * otherwise start every preview again right after it stopped.
 */
async function answerClosed(
  previews: Previews,
  environment: Environment,
  role: PreviewRole,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const failed = environment.preview?.status === "failed";
  const headers = {
    "Cache-Control": "no-store",
    ...(failed ? {} : { "Retry-After": "2" }),
  };
  if (!pageVisit(req)) {
    res.writeHead(503, { ...headers, "Content-Type": "text/plain" });
    return res.end(
      failed
        ? "This preview did not start."
        : "This preview is not running. Opening its page starts it.",
    );
  }
  let detail = "This page opens the application by itself.";
  if (failed)
    // The error quotes the application's log, which is the owner's alone.
    detail =
      role === "owner"
        ? `${environment.preview?.error ?? ""}\n\nStart it again from the Preview panel of its session.`
        : "Its owner can start it again.";
  else {
    try {
      previews.use(environment.id);
      if ((await previews.start(environment.id)).waiting)
        detail =
          "It starts once the tests or other work running in its session finish. This page then opens the application by itself.";
    } catch (error) {
      if (role === "owner")
        detail = `${(error as Error).message}\n\nThis page keeps trying.`;
    }
  }
  const title = failed
    ? "This preview did not start"
    : "This preview is starting…";
  res.writeHead(503, {
    ...headers,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">${failed ? "" : '<meta http-equiv="refresh" content="2">'}<title>${title}</title><style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:44rem;margin:15vh auto;padding:0 1.5rem}p{white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body><h1>${title}</h1><p role="status">${escapeHtml(detail)}</p></body></html>`,
  );
}

export function previewGateway(
  store: Store,
  config: Config,
  previews = createPreviews(store),
) {
  const proxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: true,
    xfwd: false,
  });
  function target(req: IncomingMessage) {
    const match = previewSession(req.headers.host || "", config);
    if (!match) return;
    const id = match[1],
      port = Number(match[2]),
      env = store.get("environments", id);
    const role =
      env &&
      env.status === "ready" &&
      !store.get("sessions", id)?.orchestrate &&
      previewAccess(store, id, port, cookies(req)[previewCookie(config)]);
    if (!env || !role) return;
    const service = env.services.find((x) => x.port === port);
    if (service && !previewTarget(service.target, config)) return;
    if (service)
      return {
        env,
        role,
        options: {
          target: service.target,
          headers: vouch(
            req,
            config,
            id,
            role,
            new URL(config.previewOrigin!).protocol,
          ),
        },
      };
  }
  proxy.on("proxyReq", (p) => {
    p.removeHeader("authorization");
    stripGatewayCookies(p);
  });
  proxy.on("proxyReqWs", (p) => {
    p.removeHeader("authorization");
    stripGatewayCookies(p);
  });
  proxy.on("proxyRes", (r) => {
    delete r.headers["access-control-allow-origin"];
    if (r.headers["set-cookie"])
      r.headers["set-cookie"] = r.headers["set-cookie"].map((x) =>
        x.replace(/;\s*Domain=[^;]+/gi, ""),
      );
    Object.assign(r.headers, previewHeaders);
  });
  proxy.on("error", (_e, _req, res) => {
    if ("writeHead" in res) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("Preview is starting or unavailable. Inspect session logs.");
    } else res.destroy();
  });

  return {
    http(req: IncomingMessage, res: ServerResponse) {
      const match = previewSession(req.headers.host || "", config);
      if (!match) return false;
      // Also on the sign-in that the application answers, and on refusals.
      for (const [name, value] of Object.entries(previewHeaders))
        res.setHeader(name, value);
      if (req.url?.startsWith("/__auth?")) return false;
      const service = target(req);
      if (!service) {
        res.writeHead(403);
        res.end("Preview access denied or environment unavailable");
      } else if (!previewOpen(service.env))
        void answerClosed(previews, service.env, service.role, req, res);
      else {
        previews.use(service.env.id);
        proxy.web(req, res, service.options);
      }
      return true;
    },
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const match = previewSession(req.headers.host || "", config);
      if (!match) return false;
      const service = target(req);
      const origin = `${config.previewOrigin!.startsWith("https:") ? "https" : "http"}://${req.headers.host}`;
      if (
        !service ||
        !previewOpen(service.env) ||
        req.headers.origin !== origin
      )
        socket.destroy();
      else {
        previews.use(service.env.id);
        proxy.ws(req, socket, head, service.options);
      }
      return true;
    },
    close() {
      proxy.close();
    },
  };
}

// Cookies are shared across a hostname's ports; each door needs its own.
const doorCookie = (port: number) => `workbench_door_${port}`;
/**
 * The door is each session's own address (s-SESSION.localhost:PORT, the
 * runtime's WORKBENCH_PUBLIC_URL_<port>): the workbench listens on that port
 * and forwards only browsers it let in, so a preview opened in its own tab is
 * as private as the embedded one. The application receives the Host as sent,
 * including subdomains, and its own cookies and headers untouched.
 */
export function previewDoors(
  store: Store,
  config: Config,
  host = "127.0.0.1",
  previews = createPreviews(store),
) {
  const servers = new Map<number, Server>();
  const blocked = new Set<number>();
  const proxy = httpProxy.createProxyServer({ ws: true, xfwd: false });
  proxy.on("error", (_e, _req, res) => {
    if ("writeHead" in res) {
      if (!res.headersSent)
        res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("Preview is starting or unavailable. Inspect session logs.");
    } else res.destroy();
  });
  function entry(listening: number, hostname: string) {
    const found = store
      .all("environments")
      .flatMap((env) =>
        (env.services ?? [])
          .filter(
            (service) =>
              service.url && Number(new URL(service.url).port) === listening,
          )
          .map((service) => ({ env, service, home: new URL(service.url!) })),
      );
    const named = (x: (typeof found)[number]) =>
      hostname === x.home.hostname || hostname.endsWith(`.${x.home.hostname}`);
    // A stopped session may still list an address another one now uses.
    return (
      found.find((x) => named(x) && x.env.status === "ready") ??
      found.find((x) => x.env.status === "ready") ??
      found[0]
    );
  }
  function admit(listening: number, req: IncomingMessage) {
    let hostname = "";
    try {
      hostname = new URL(`http://${req.headers.host}`).hostname;
    } catch {
      /* A malformed Host names no session. */
    }
    const found = entry(listening, hostname);
    if (
      !found ||
      found.env.status !== "ready" ||
      !previewTarget(found.service.target, config)
    )
      return { found: undefined };
    // Only the session's own hostnames: a rebound foreign name never gets in.
    const ours =
      hostname === found.home.hostname ||
      hostname.endsWith(`.${found.home.hostname}`);
    const role =
      ours &&
      previewAccess(
        store,
        found.env.id,
        found.service.port,
        cookies(req)[doorCookie(listening)],
      );
    if (role) {
      const value = String(req.headers.cookie || "")
        .split(";")
        .filter((part) => !/^\s*workbench_door(?:_\d+)?\s*=/.test(part))
        .join(";");
      if (value.trim()) req.headers.cookie = value;
      else delete req.headers.cookie;
    }
    return { found, ours, role };
  }
  function handle(
    listening: number,
    req: IncomingMessage,
    res: ServerResponse,
  ) {
    const { found, ours, role } = admit(listening, req);
    if (!found) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      return res.end(
        "This preview is not running. Open its session in the workbench to start it.",
      );
    }
    let url: URL;
    try {
      url = new URL(req.url || "/", "http://door");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      return res.end("Invalid preview address");
    }
    if (url.pathname === "/__auth" && ours) {
      const grant = previewExchange(
        store,
        found.env.id,
        found.service.port,
        url.searchParams.get("token") ?? undefined,
      );
      const to = url.searchParams.get("to") || "/";
      if (!grant) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        return res.end(
          "This preview link has expired. Ask for a new one, or open the preview from the workbench.",
        );
      }
      res.writeHead(302, {
        // The application's subdomains, such as its own previews, share it.
        "Set-Cookie": `${doorCookie(listening)}=${grant.cookie}; Domain=${found.home.hostname}; Path=/; Max-Age=${grant.maxAge}; HttpOnly; SameSite=Lax`,
        Location: /^\/(?![/\\])/.test(to) ? to : "/",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      return res.end();
    }
    if (!role) {
      // A page visit by the owner returns signed in after a round trip
      // through the workbench; anyone else meets its sign-in.
      if (
        ours &&
        req.method === "GET" &&
        (req.headers["sec-fetch-mode"] === "navigate" ||
          /text\/html/.test(String(req.headers.accept)))
      ) {
        const back = `${found.home.protocol}//${req.headers.host}${req.url || "/"}`;
        res.writeHead(302, {
          Location: `${config.origin}/api/sessions/${found.env.id}/preview/open?port=${found.service.port}&to=${encodeURIComponent(back)}`,
          "Cache-Control": "no-store",
        });
        return res.end();
      }
      res.writeHead(401, { "Content-Type": "text/plain" });
      return res.end("Open this preview from the workbench.");
    }
    if (!previewOpen(found.env))
      return void answerClosed(previews, found.env, role, req, res);
    previews.use(found.env.id);
    proxy.web(req, res, {
      target: found.service.target,
      headers: vouch(req, config, found.env.id, role, found.home.protocol),
    });
  }
  function upgrade(
    listening: number,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) {
    const { found, role } = admit(listening, req);
    let origin: URL | undefined;
    try {
      origin = new URL(String(req.headers.origin));
    } catch {
      /* Browsers always send an origin with a WebSocket. */
    }
    if (
      !found ||
      !role ||
      !previewOpen(found.env) ||
      !origin ||
      Number(origin.port) !== listening ||
      !(
        origin.hostname === found.home.hostname ||
        origin.hostname.endsWith(`.${found.home.hostname}`)
      )
    )
      return socket.destroy();
    previews.use(found.env.id);
    proxy.ws(req, socket, head, {
      target: found.service.target,
      headers: vouch(req, config, found.env.id, role, found.home.protocol),
    });
  }
  /** Listens on every session address in use and closes the rest. */
  function reconcile() {
    const wanted = new Set<number>();
    for (const env of store.all("environments"))
      for (const service of env.services ?? [])
        if (service.url) wanted.add(Number(new URL(service.url).port));
    for (const [port, server] of servers)
      if (!wanted.has(port)) {
        servers.delete(port);
        server.close();
        server.closeAllConnections();
      }
    for (const port of wanted)
      if (!servers.has(port)) {
        const server = createServer((req, res) => handle(port, req, res));
        server.on("upgrade", (req, socket, head) =>
          upgrade(port, req, socket, head),
        );
        server.once("error", (error) => {
          // Retried on the next reconciliation, reported once.
          if (!blocked.has(port))
            console.error(
              `Preview door on port ${port}: ${error.message}. It opens once the port is free.`,
            );
          blocked.add(port);
          if (servers.get(port) === server) servers.delete(port);
        });
        server.once("listening", () => blocked.delete(port));
        servers.set(port, server);
        server.listen(port, host);
      }
  }
  return {
    reconcile,
    ports: () => [...servers.keys()],
    listening: (port: number) => !!servers.get(port)?.listening,
    close() {
      for (const server of servers.values()) {
        server.close();
        server.closeAllConnections();
      }
      servers.clear();
      proxy.close();
    },
  };
}
