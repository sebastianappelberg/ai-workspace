import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import Setup, { type SetupState } from "./Setup";
import "@fontsource-variable/dm-sans/wght.css";
import "@fontsource-variable/manrope/wght.css";
import "./style.css";
import "./theme.ts";

const root = createRoot(document.getElementById("root")!);
const render = (view: React.ReactNode) =>
  root.render(<React.StrictMode>{view}</React.StrictMode>);
render(<App />);
// A hosted installation without an owner serves only its setup.
void fetch("/api/setup")
  .then((r) => (r.ok ? r.json() : { setup: false }))
  .then((setup: SetupState | { setup: false }) => {
    if (setup.setup) render(<Setup initial={setup} />);
  })
  .catch(() => {});
