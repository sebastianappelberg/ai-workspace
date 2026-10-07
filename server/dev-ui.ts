// Local development only: serve the UI through Vite with hot module replacement
// on the application's own origin, so authentication, the API and preview
// isolation behave exactly as they do with the built UI.
import type { IncomingMessage, Server } from "node:http";
import type { Config } from "./auth.ts";

export async function developmentUi(server: Server, config: Config) {
  const origin = new URL(config.origin);
  if (
    process.env.NODE_ENV === "production" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
  )
    throw new Error("The development UI is only available locally");
  const { createServer } = await import("vite");
  const vite = await createServer({
    server: { middlewareMode: true, hmr: { server } },
    appType: "spa",
  });
  return {
    // Preview hosts, the API and authentication never reach Vite.
    handles(req: IncomingMessage) {
      return (
        req.headers.host === origin.host &&
        !/^\/(?:api|auth)(?:[/?]|$)/.test(req.url || "/")
      );
    },
    // Vite answers its own hot-update socket on the shared server.
    socket(req: IncomingMessage) {
      return (
        req.headers.host === origin.host &&
        req.headers["sec-websocket-protocol"] === "vite-hmr"
      );
    },
    middlewares: vite.middlewares,
    close: () => vite.close(),
  };
}
