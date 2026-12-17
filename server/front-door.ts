// What deploy/check-proxy.py asks through the public address, to see whether a
// reverse proxy brings requests and WebSockets here with their Host intact.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { Config } from "./auth.ts";
import { previewSession } from "./preview-grants.ts";

const path = "/api/front-door";

/**
 * Tells a visitor only what they sent, and which run of the application
 * answered: compared with the answer on loopback, that shows it is this one.
 * A session's preview never gets here: that path there is its own.
 */
export function frontDoor(config: Config) {
  const instance = randomUUID();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const asked = (req: IncomingMessage) =>
    req.method === "GET" &&
    req.url === path &&
    !previewSession(req.headers.host ?? "", config);
  const answer = (req: IncomingMessage) =>
    JSON.stringify({
      product: "Hosted Agent Workbench",
      instance,
      host: req.headers.host ?? "",
    });
  return {
    http(req: IncomingMessage, res: ServerResponse) {
      if (!asked(req)) return false;
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(answer(req));
      return true;
    },
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      if (!asked(req)) return false;
      sockets.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => ws.terminate());
        ws.send(answer(req));
        ws.close(1000);
      });
      return true;
    },
  };
}
