// Caddy asks here before it obtains a certificate on demand (on_demand_tls in
// deploy/Caddyfile.on-demand). A listener of its own on loopback, because on
// the application's listener a visitor's request and Caddy's look the same:
// both come from Caddy.
import { createServer } from "node:http";
import type { Config } from "./auth.ts";
import { previewHost, previewSession } from "./preview-grants.ts";
import type { Store } from "./store.ts";

/**
 * Whether the workbench serves this hostname: its own, or the preview of a
 * port that a session declares while neither it nor its project is archived.
 * Share links and sign-ins to a preview use the same hostname.
 */
export function servesHostname(store: Store, config: Config, name: string) {
  if (name === new URL(config.origin).hostname) return true;
  if (!config.previewOrigin) return false;
  const { port: listening } = new URL(config.previewOrigin);
  const match = previewSession(
    listening ? `${name}:${listening}` : name,
    config,
  );
  if (!match) return false;
  const [, id, digits] = match;
  const port = Number(digits);
  // One spelling per preview: 05173 would be one more certificate, of which a
  // domain gets only so many a week.
  if (previewHost(config, id, port).hostname !== name) return false;
  const session = store.get("sessions", id);
  if (!session || session.archivedAt) return false;
  const project = store.get("projects", session.projectId);
  if (!project || project.archivedAt) return false;
  const environment = store.get("environments", id);
  return (environment?.definition ?? project.definition).ports.includes(port);
}

/** 200 or 404, and nothing else to learn: no body, and the same 404 for all. */
export function tlsAsk(store: Store, config: Config) {
  return createServer((req, res) => {
    let served = false;
    try {
      const url = new URL(req.url ?? "", "http://localhost");
      const names = url.searchParams.getAll("domain");
      served =
        req.method === "GET" &&
        url.pathname === "/tls/ask" &&
        names.length === 1 &&
        servesHostname(store, config, names[0].toLowerCase());
    } catch (error) {
      // Not an answer, so no certificate. Caddy asks again at the next visit.
      console.error(`The certificate check failed: ${String(error)}`);
    }
    res.writeHead(served ? 200 : 404).end();
  });
}

/**
 * Listens on loopback whatever HOST says. Without it only new certificates
 * are missing, so a port that is taken never stops the application.
 */
export function listenTlsAsk(store: Store, config: Config, port: number) {
  const server = tlsAsk(store, config);
  server.on("error", (error) =>
    console.error(
      `The certificate check does not listen on 127.0.0.1:${port}, so a proxy that asks it gets no new certificates: ${error.message}`,
    ),
  );
  server.listen(port, "127.0.0.1");
  return server;
}
