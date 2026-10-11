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
    plugins: [react(), theme],
    server: {
      proxy: {
        "/api": { target: backend, ws: true, configure },
        "/auth": { target: backend, configure },
      },
    },
    build: {
      outDir: "dist",
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (
              id.includes("/@codemirror/lang-javascript/") ||
              id.includes("/@lezer/javascript/")
            )
              return "editor-language";
          },
        },
      },
    },
  };
});
