import { useSyncExternalStore } from "react";
import type { Session, SessionStatus } from "../shared/types.ts";

// Turn notifications are per browser, like the theme: the owner enables them
// here and the browser grants permission.
const enabledKey = "turn-notifications",
  // The tab and session the owner is looking at, shared so a background tab
  // stays quiet about the session that is focused in another tab.
  focusKey = "turn-notifications:focus",
  // Only tells open tabs apart; crypto.randomUUID() is missing on plain HTTP.
  tab = Math.random().toString(36).slice(2),
  supported = "Notification" in window && isSecureContext,
  listeners = new Set<() => void>();

export type TurnNotifications = "unsupported" | "blocked" | "off" | "on";

const read = (): TurnNotifications =>
  !supported
    ? "unsupported"
    : Notification.permission === "denied"
      ? "blocked"
      : Notification.permission === "granted" &&
          localStorage.getItem(enabledKey) === "true"
        ? "on"
        : "off";
let current = read(),
  selected: string | undefined;
const changed = () => {
  current = read();
  for (const listener of listeners) listener();
};

export async function setTurnNotifications(on: boolean) {
  localStorage.setItem(enabledKey, String(on));
  if (on && supported && Notification.permission === "default")
    await Notification.requestPermission();
  changed();
}
export const useTurnNotifications = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => current,
  );

// Focus inside the preview frame still counts: hasFocus() covers child frames.
const windowFocused = () =>
  document.visibilityState === "visible" && document.hasFocus();
function reportFocus() {
  if (windowFocused())
    localStorage.setItem(focusKey, `${tab} ${selected ?? ""}`);
  else if (localStorage.getItem(focusKey)?.startsWith(`${tab} `))
    localStorage.removeItem(focusKey);
}
export function setFocusedSession(id: string | undefined) {
  selected = id;
  reportFocus();
}
const focusedSession = () =>
  windowFocused() ? selected : localStorage.getItem(focusKey)?.split(" ")[1];

// Statuses a turn ends in where the owner is needed to move the work forward.
const ended: Partial<Record<SessionStatus, string>> = {
  idle: "Turn finished",
  question: "Agent has a question",
  review: "Review ready",
  blocked: "Turn failed",
  paused: "Paused: resume when ready",
};
const busy = new Set<SessionStatus>(["queued", "working"]);

/**
 * Notifies when a session moves from busy to a status that needs the owner,
 * unless the owner is looking at it. The first call only records statuses, so
 * history replayed on load never notifies.
 */
export function turnWatcher(open: (id: string) => void) {
  let previous: Map<string, SessionStatus> | undefined;
  return (sessions: Session[]) => {
    const before = previous;
    previous = new Map(sessions.map((s) => [s.id, s.status]));
    if (!before || current !== "on") return;
    for (const s of sessions) {
      const was = before.get(s.id),
        body = ended[s.status];
      if (!body || !was || !busy.has(was) || s.archivedAt) continue;
      if (focusedSession() === s.id) continue;
      try {
        // One notification per session: other tabs and later turns replace it.
        const n = new Notification(s.title, { body, tag: `turn:${s.id}` });
        n.onclick = () => {
          window.focus();
          open(s.id);
          n.close();
        };
      } catch {
        // Some mobile browsers only show notifications from a service worker.
      }
    }
  };
}

addEventListener("focus", reportFocus);
// While blur runs the document may still report focus, so check afterwards.
addEventListener("blur", () => setTimeout(reportFocus));
document.addEventListener("visibilitychange", reportFocus);
addEventListener("pagehide", () => {
  if (localStorage.getItem(focusKey)?.startsWith(`${tab} `))
    localStorage.removeItem(focusKey);
});
addEventListener("storage", (e) => {
  if (e.key === enabledKey) changed();
});
if (supported)
  void navigator.permissions
    ?.query({ name: "notifications" })
    .then((status) => status.addEventListener("change", changed))
    .catch(() => {});
