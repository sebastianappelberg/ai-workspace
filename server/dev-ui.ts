// Local development only: serve the UI through Vite with hot module replacement
// on the application's own origin, so authentication, the API and preview
// isolation behave exactly as they do with the built UI.
import type { IncomingMessage, Server } from "node:http";
import { relative, sep } from "node:path";
import { localHostname, type Config } from "./auth.ts";

// Vite reloads the whole page for any changed HTML or tsconfig file it watches,
// even outside the UI. Session checkouts, data and build output may live in
// this directory, and agents change them constantly, so only the UI's own
// sources are watched. Server changes restart the application instead.
const uiSources = [
  "web",
  "shared",
  "index.html",
  "vite.config.ts",
  "tsconfig.json",
  "package.json",
];
export function ignoredByUi(root: string, path: string) {
  const top = relative(root, path).split(sep)[0];
  return top !== "" && top !== ".." && !uiSources.includes(top);
}

// Any host reaches the UI, as with the built bundle: a forwarding proxy, such
// as a workbench preview, presents its own. Preview hosts never reach Vite.
export function uiHost(config: Config, host = "") {
  const preview = config.previewOrigin && new URL(config.previewOrigin).host;
  return !preview || (host !== preview && !host.endsWith(`.${preview}`));
}

export async function developmentUi(server: Server, config: Config) {
  const origin = new URL(config.origin);
  if (process.env.NODE_ENV === "production" || !localHostname(origin.hostname))
    throw new Error("The development UI is only available locally");
  const { createServer } = await import("vite");
  const root = process.cwd();
  const vite = await createServer({
    server: {
      middlewareMode: true,
      hmr: { server },
      watch: { ignored: (path: string) => ignoredByUi(root, path) },
    },
    appType: "spa",
  });
  return {
    // The API and authentication never reach Vite either.
    handles(req: IncomingMessage) {
      return (
        uiHost(config, req.headers.host) &&
        !/^\/(?:api|auth)(?:[/?]|$)/.test(req.url || "/")
      );
    },
    // Vite answers its own hot-update socket on the shared server.
    socket(req: IncomingMessage) {
      return (
        uiHost(config, req.headers.host) &&
        req.headers["sec-websocket-protocol"] === "vite-hmr"
      );
    },
    middlewares: vite.middlewares,
    close: () => vite.close(),
  };
}
