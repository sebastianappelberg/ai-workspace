import type { ClientRequest, IncomingMessage } from "node:http";
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import { defaultColor, themeBootScript, themeCss } from "./shared/theme.ts";
// The default palette and the stored-theme script are inlined in the page head
// so the first paint already uses the browser's theme.
const theme: Plugin = {
  name: "workspace-theme",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: {
        name: "theme-color",
        content: defaultColor("surface-muted", "light"),
      },
      injectTo: "head",
    },
    { tag: "style", children: themeCss(), injectTo: "head" },
    { tag: "script", children: themeBootScript, injectTo: "head" },
  ],
};
// The web app manifest that makes the workspace installable, for example on a
// phone's home screen, where it can receive push notifications.
const manifest = () =>
  JSON.stringify({
    name: "Workbench",
    short_name: "Workbench",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: defaultColor("bg", "light"),
    theme_color: defaultColor("surface-muted", "light"),
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  });
const installable: Plugin = {
  name: "workspace-manifest",
  configureServer(server) {
    server.middlewares.use("/manifest.webmanifest", (_req, res) => {
      res.setHeader("Content-Type", "application/manifest+json");
      res.end(manifest());
    });
  },
  generateBundle() {
    this.emitFile({
      type: "asset",
      fileName: "manifest.webmanifest",
      source: manifest(),
    });
  },
};
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const backend = `http://127.0.0.1:${env.PORT || "3080"}`;
  // The backend accepts changes only from its own origin. Opened through a
  // forwarding proxy, such as a workbench preview, this UI has another origin.
  // Browsers mark their own same-origin requests in a header pages cannot set,
  // so only those are presented with the backend origin; cross-site requests
  // keep theirs and are still rejected.
  const origin = new URL(env.APP_ORIGIN || "http://localhost:5173").origin;
  const configure: ProxyOptions["configure"] = (proxy) => {
    const sameOrigin = (request: ClientRequest, incoming: IncomingMessage) => {
      if (incoming.headers["sec-fetch-site"] === "same-origin")
        request.setHeader("origin", origin);
    };
    proxy.on("proxyReq", sameOrigin);
    proxy.on("proxyReqWs", sameOrigin);
  };
  return {
    plugins: [react(), theme, installable],
    server: {
      proxy: {
        "/api": { target: backend, ws: true, configure },
        "/auth": { target: backend, configure },
      },
    },
    build: {
      outDir: "dist",
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: "editor-language",
                test: /\/@(?:codemirror\/lang-javascript|lezer\/javascript)\//,
              },
            ],
          },
        },
      },
    },
  };
});
