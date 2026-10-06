import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const backend = `http://127.0.0.1:${env.PORT || "3080"}`;
  return {
    plugins: [react()],
    server: {
      proxy: {
        "/api": { target: backend, ws: true },
        "/auth": backend,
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
