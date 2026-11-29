import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { Store } from "./store.ts";
import { DomainError, type Domain } from "./domain.ts";
import {
  authenticatedRequest,
  secureEqual,
  validOwnerOrigin,
  type Config,
} from "./auth.ts";
import {
  closeReason,
  terminalBlocked,
  terminalClose,
} from "../shared/terminal.ts";
import type { Session } from "../shared/types.ts";
/**
 * Accepts a WebSocket whose protocol errors, such as a client's unmasked
 * frame, end only that connection. Without an error listener they would be
 * thrown and stop the whole process.
 */
function acceptSocket(
  sockets: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  use: (ws: WebSocket) => void,
) {
  sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.on("error", () => ws.terminate());
    use(ws);
  });
}
/** Accepts a socket only to close it with the reason it is refused. */
function refuseSocket(
  sockets: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  code: number,
  reason: string,
) {
  acceptSocket(sockets, req, socket, head, (ws) =>
    ws.close(code, closeReason(reason)),
  );
}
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
  // An environment operation, such as a proof of the session's definition,
  // runs no shell beside it.
  const blockedFor = (s: Session | undefined) => {
    const op = s && domain.operations.open(s.id);
    return (
      terminalBlocked(s) ||
      (op
        ? op.kind === "prove"
          ? "The environment definition is being validated; reconnect when it finishes"
          : "An environment operation is running; reconnect when it finishes"
        : undefined)
    );
  };
  const refuse = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    code: number,
    reason: string,
  ) => refuseSocket(sockets, req, socket, head, code, reason);
  function connect(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    sessionId: string,
    /** Why the login that opened the terminal no longer may use it. */
    signedOut: () => string | undefined,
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
    // Errors after opening are followed by a close, which is forwarded.
    upstream.on("error", (error) => {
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
      acceptSocket(sockets, req, socket, head, (ws) => {
        // Checked for each message both ways, and every second: a login
        // that expired or signed out ends the terminal, like manual control.
        const release = () => {
          const reason =
            signedOut() || blockedFor(store.get("sessions", sessionId));
          if (reason) ws.close(terminalClose.denied, reason);
          return !!reason;
        };
        const timer = setInterval(release, 1000);
        ws.on("message", (data) => {
          if (!release()) upstream.send(data);
        });
        upstream.on("message", (data) => {
          if (ws.readyState === WebSocket.OPEN && !release()) ws.send(data);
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
    const blocked = blockedFor(session);
    if (blocked) deny(blocked);
    else
      connect(req, socket, head, session.id, () =>
        authenticatedRequest(request, store, config) === owner
          ? undefined
          : "Sign in again to use the terminal",
      );
  }
  return {
    sockets,
    /** Handles the upgrade when it is a terminal socket. */
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const path = /^\/api\/sessions\/([a-zA-Z0-9-]+)\/terminal$/.exec(
        req.url || "",
      );
      if (!path) return false;
      // A connection reset while the upgrade is decided must not be thrown.
      socket.on("error", () => socket.destroy());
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

/** What the worker's terminal upgrade needs from the worker. */
export interface WorkerTerminal {
  token: string;
  sockets: WebSocketServer;
  session(id: string): Promise<Session>;
  attach(id: string, ws: WebSocket): void;
  close(id: string): Promise<void>;
}
/**
 * Opens a session's shell for the application. Refusals close with a reason
 * the application passes on to the browser.
 */
export function workerTerminalUpgrade(worker: WorkerTerminal) {
  return async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const refuse = (code: number, reason: string) =>
      refuseSocket(worker.sockets, req, socket, head, code, reason);
    if (!secureEqual(req.headers.authorization || "", `Bearer ${worker.token}`))
      return refuse(
        terminalClose.denied,
        "The worker rejected the application's credentials",
      );
    const m = /^\/terminal\/([a-zA-Z0-9-]+)$/.exec(req.url || "");
    if (!m) return socket.destroy();
    let s: Session;
    try {
      s = await worker.session(m[1]);
    } catch (error) {
      return refuse(
        terminalClose.unavailable,
        `The worker could not read the session: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const blocked = terminalBlocked(s);
    if (blocked) return refuse(terminalClose.denied, blocked);
    acceptSocket(worker.sockets, req, socket, head, (ws) => {
      worker.attach(s.id, ws);
      const timer = setInterval(() => {
        void worker
          .session(s.id)
          .then((v) => {
            if (v.writer !== "owner" || v.activeExecutionId)
              void worker.close(s.id);
          })
          .catch(() =>
            ws.close(
              terminalClose.unavailable,
              "The worker could not check manual control",
            ),
          );
      }, 2000);
      ws.on("close", () => clearInterval(timer));
    });
  };
}
