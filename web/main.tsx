import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import Setup, { type SetupState } from "./Setup";
import { readJson } from "./ui.tsx";
import "@fontsource-variable/dm-sans/wght.css";
import "@fontsource-variable/manrope/wght.css";
import "./style.css";
import "./theme.ts";
import { reloadIfUnstyled } from "./stale-build.ts";

// A page whose main stylesheet didn't load reloads once before rendering.
if (!reloadIfUnstyled()) {
  const root = createRoot(document.getElementById("root")!);
  const render = (view: React.ReactNode) =>
    root.render(<React.StrictMode>{view}</React.StrictMode>);
  render(<App />);
  // A hosted installation without an owner serves only its setup.
  void fetch("/api/setup")
    .then(async (r) => (r.ok ? await readJson(r) : undefined))
    .then((value) => {
      const setup =
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as SetupState | { setup: false })
          : undefined;
      if (setup?.setup) render(<Setup initial={setup} />);
    })
    .catch(() => {});
}
