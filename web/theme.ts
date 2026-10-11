import { useSyncExternalStore } from "react";
import {
  normalizeStoredTheme,
  resolvePalette,
  themeColors,
  themeStorageKey,
  type Scheme,
  type StoredTheme,
} from "../shared/theme.ts";

// The workspace theme is per browser: one palette for every project and session.
const dark = matchMedia("(prefers-color-scheme: dark)"),
  listeners = new Set<() => void>();
let current = read();

function read() {
  try {
    return normalizeStoredTheme(
      JSON.parse(localStorage.getItem(themeStorageKey) || "null"),
    );
  } catch {
    return normalizeStoredTheme(null);
  }
}
export const currentScheme = (stored = current): Scheme =>
  stored.mode === "system" ? (dark.matches ? "dark" : "light") : stored.mode;
/** Resolved colors for code that cannot use CSS variables, such as the terminal. */
export const currentPalette = () => resolvePalette(current, currentScheme());

function apply() {
  const root = document.documentElement;
  if (current.mode === "system") delete root.dataset.theme;
  else root.dataset.theme = current.mode;
  for (const { name } of themeColors)
    for (const scheme of ["light", "dark"] as const) {
      const color = current[scheme][name];
      if (color) root.style.setProperty(`--${name}-${scheme}`, color);
      else root.style.removeProperty(`--${name}-${scheme}`);
    }
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", currentPalette()["surface-muted"]);
}
const notify = () => {
  apply();
  for (const listener of listeners) listener();
};

export function saveTheme(next: StoredTheme) {
  current = normalizeStoredTheme(next);
  localStorage.setItem(themeStorageKey, JSON.stringify(current));
  notify();
}
export function onThemeChange(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
export const useTheme = () =>
  useSyncExternalStore(onThemeChange, () => current);

dark.addEventListener("change", notify);
addEventListener("storage", (e) => {
  if (e.key !== themeStorageKey) return;
  current = read();
  notify();
});
apply();
