import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { Store } from "./store.ts";
import { DomainError, type Domain } from "./domain.ts";
import { authenticatedRequest, validOwnerOrigin, type Config } from "./auth.ts";
import {
  closeReason,
  terminalBlocked,
  terminalClose,
} from "../shared/terminal.ts";
import type { Session } from "../shared/types.ts";
/**
 * Bridges the browser's terminal socket to the worker's. Every refusal is
 * sent as a close code and reason, so the browser shows why instead of
 * reconnecting silently.
 */
export function terminalSockets(
  store: Store,
  config: Config,
  domain: Domain,
  workerUrl: string,
) {
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
  });
  const refuse = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    code: number,
    reason: string,
  ) =>
    sockets.handleUpgrade(req, socket, head, (ws) =>
      ws.close(code, closeReason(reason)),
    );
  function connect(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    sessionId: string,
  ) {
    const upstream = new WebSocket(
      workerUrl.replace(/^http/, "ws") + `/terminal/${sessionId}`,
      { headers: { Authorization: `Bearer ${config.workerToken}` } },
    );
    let opened = false;
    // A browser that leaves before the worker answers must not leave a shell attached.
    socket.once("close", () => {
      if (!opened) upstream.close();
    });
    upstream.once("error", (error) => {
      if (!opened)
        refuse(
          req,
          socket,
          head,
          terminalClose.unavailable,
          `Terminal service unreachable: ${error.message}`,
        );
    });
    upstream.once("open", () => {
      opened = true;
      sockets.handleUpgrade(req, socket, head, (ws) => {
        const release = () => {
          const reason = terminalBlocked(store.get("sessions", sessionId));
          if (reason) ws.close(terminalClose.denied, reason);
          return !!reason;
        };
        const timer = setInterval(release, 1000);
        ws.on("message", (data) => {
          if (!release()) upstream.send(data);
        });
        upstream.on("message", (data) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(data);
        });
        ws.on("close", () => {
          clearInterval(timer);
          upstream.close();
        });
        upstream.on("close", (code, reason) => {
          // 1005 and 1006 report a missing or abnormal close and cannot be sent.
          const known = code === 1000 || (code >= 4000 && code < 5000);
          ws.close(
            known ? code : terminalClose.unavailable,
            reason.toString() || "The terminal service closed the connection",
          );
        });
      });
    });
  }
  function admit(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    sessionId: string,
  ) {
    const deny = (reason: string) =>
      refuse(req, socket, head, terminalClose.denied, reason);
    const request = new Request(config.origin + (req.url || ""), {
      headers: req.headers as HeadersInit,
    });
    if (!validOwnerOrigin(request.headers, config))
      return deny("Open the terminal from the workbench's own address");
    const owner = authenticatedRequest(request, store, config);
    if (!owner) return deny("Sign in again to use the terminal");
    let session: Session;
    try {
      session = domain.session(sessionId, owner);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return deny(error.message);
    }
    const blocked = terminalBlocked(session);
    if (blocked) deny(blocked);
    else connect(req, socket, head, session.id);
  }
  return {
    sockets,
    /** Handles the upgrade when it is a terminal socket. */
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const path = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/terminal$/.exec(
        req.url || "",
      );
      if (!path) return false;
      try {
        admit(req, socket, head, path[1]);
      } catch (error) {
        // An unexpected failure must not look like a dropped connection.
        console.error("Terminal upgrade failed:", error);
        try {
          refuse(
            req,
            socket,
            head,
            terminalClose.unavailable,
            `The terminal failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        } catch {
          socket.destroy();
        }
      }
      return true;
    },
  };
}
