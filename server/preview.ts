import {
  type IncomingMessage,
  type ServerResponse,
  type ClientRequest,
} from "node:http";
import type { Duplex } from "node:stream";
import httpProxy from "http-proxy";
import type { Store } from "./store.ts";
import type { Config } from "./auth.ts";
import { previewSession, previewAccess, previewTarget } from "./app.ts";

function stripGatewayCookies(request: ClientRequest) {
  const value = String(request.getHeader("cookie") || "")
    .split(";")
    .filter(
      (part) =>
        !/^\s*(?:workbench_preview|workbench_local_\d+|workspace_session|workspace_oauth)\s*=/.test(
          part,
        ),
    )
    .join(";");
  if (value.trim()) request.setHeader("cookie", value);
  else request.removeHeader("cookie");
}

export function previewGateway(store: Store, config: Config) {
  const proxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: true,
    xfwd: false,
  });
  const cookies = (req: IncomingMessage) =>
    Object.fromEntries(
      (req.headers.cookie || "").split(";").map((x) => x.trim().split("=")),
    );
  function target(req: IncomingMessage) {
    const match = previewSession(req.headers.host || "", config);
    if (!match) return;
    const id = match[1],
      port = Number(match[2]),
      env = store.get("environments", id);
    if (
      !env ||
      env.status !== "ready" ||
      (env.preview && env.preview.status !== "ready") ||
      !previewAccess(store, id, port, cookies(req).workbench_preview)
    )
      return;
    const service = env.services.find((x) => x.port === port);
    if (service && !previewTarget(service.target, config)) return;
    if (service) {
      store.put("environments", {
        ...env,
        lastUsedAt: new Date().toISOString(),
      });
      return service.target;
    }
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
    r.headers["referrer-policy"] = "no-referrer";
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
      if (!match || req.url?.startsWith("/__auth?")) return false;
      const service = target(req);
      if (!service) {
        res.writeHead(403);
        res.end("Preview access denied or environment unavailable");
      } else proxy.web(req, res, { target: service });
      return true;
    },
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const match = previewSession(req.headers.host || "", config);
      if (!match) return false;
      const service = target(req);
      const origin = `${config.previewOrigin!.startsWith("https:") ? "https" : "http"}://${req.headers.host}`;
      if (!service || req.headers.origin !== origin) socket.destroy();
      else proxy.ws(req, socket, head, { target: service });
      return true;
    },
    close() {
      proxy.close();
    },
  };
}
