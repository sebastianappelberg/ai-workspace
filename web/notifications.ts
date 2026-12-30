import { useSyncExternalStore } from "react";
import type { ListedSession } from "../shared/types.ts";
import type { State } from "./app-types.ts";
import {
  deliveryNotification,
  heldNotification,
  limitNotification,
  limitTag,
  mergeNotification,
  resetMoment,
  turnNotification,
  turnTag,
} from "../shared/notifications.ts";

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

type TurnNotifications = "unsupported" | "blocked" | "off" | "on";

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
  reportPresence();
}
export function setFocusedSession(id: string | undefined) {
  selected = id;
  reportFocus();
}
const focusedSession = () =>
  windowFocused() ? selected : localStorage.getItem(focusKey)?.split(" ")[1];

/**
 * Notifies when a session moves from busy to a status that needs the owner,
 * unless the owner is looking at it. The first call only records statuses, so
 * history replayed on load never notifies.
 */
export function turnWatcher(open: (id: string) => void) {
  opener = open;
  let previous: Map<string, ListedSession> | undefined,
    merged: Set<string> | undefined,
    limits: Set<string> | undefined;
  const show = (id: string, title: string, body: string, updatedAt: string) => {
    if (focusedSession() !== id)
      notify(id, turnTag(id), title, body, updatedAt, () => open(id));
  };
  const notify = (
    key: string,
    tag: string,
    title: string,
    body: string,
    updatedAt: string,
    clicked?: () => void,
  ) => {
    void claim(key, body, updatedAt).then((mine) => {
      if (!mine) return;
      try {
        // One notification per tag: later ones replace it.
        const n = new Notification(title, { body, tag });
        n.onclick = () => {
          window.focus();
          clicked?.();
          n.close();
        };
      } catch {
        // Some mobile browsers only show notifications from a service worker.
      }
    });
  };
  return ({
    sessions,
    merges = [],
    limitNotices = [],
  }: Pick<State, "sessions" | "merges" | "limitNotices">) => {
    const before = previous,
      mergedBefore = merged,
      limitsBefore = limits;
    previous = new Map(sessions.map((s) => [s.id, s]));
    merged = new Set(merges.map((m) => m.mergedAt + m.sessionId));
    limits = new Set(limitNotices.map((n) => n.id + n.sentAt));
    // Push notifications replace these in a browser that receives them.
    if (!before || current !== "on" || push === "on") return;
    for (const s of sessions) {
      const was = before.get(s.id);
      const body =
        turnNotification(was?.status, s) ??
        heldNotification(was, s) ??
        (s.delivery &&
          was &&
          was.delivery?.status !== s.delivery.status &&
          deliveryNotification(was.delivery?.status, s.delivery, s));
      if (body) show(s.id, s.title, body, s.updatedAt);
    }
    for (const m of merges) {
      const body = mergeNotification(m);
      if (body && !mergedBefore?.has(m.mergedAt + m.sessionId))
        show(m.sessionId, m.title, body, m.mergedAt);
    }
    for (const n of limitNotices) {
      // A tab that was away longer than claims are kept can't tell whether
      // another showed it, and it is old news by then.
      if (
        !n.sentAt ||
        limitsBefore?.has(n.id + n.sentAt) ||
        Date.now() - Date.parse(n.sentAt) >= shownFor
      )
        continue;
      const { title, body } = limitNotification(
        n,
        n.resetAt && resetMoment(n.resetAt),
      );
      const tag = limitTag(n.provider);
      notify(tag, tag, title, body, n.sentAt);
    }
  };
}

// Every open tab sees a turn end, but only the first to claim it notifies:
// replacing a notification by its tag still alerts again in some browsers,
// such as Firefox on Windows. Tabs read their own state snapshots, so a later
// change to the session can give them different updatedAt values; the same
// message shortly after counts as the same turn end.
const shownKey = "turn-notifications:shown",
  sameTurnEnd = 5_000,
  shownFor = 3_600_000;
type Shown = Record<string, { status: string; updatedAt: string; at: number }>;
async function claim(id: string, status: string, updatedAt: string) {
  const decide = () => {
    let shown: Shown = {};
    try {
      const parsed: unknown = JSON.parse(
        localStorage.getItem(shownKey) ?? "{}",
      );
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        shown = parsed as Shown;
    } catch {
      /* Ignore corrupt or unavailable localStorage; proceed with an empty map. */
    }
    const now = Date.now(),
      last = shown[id];
    if (
      last?.status === status &&
      (last.updatedAt === updatedAt || now - last.at < sameTurnEnd)
    )
      return false;
    for (const [id, entry] of Object.entries(shown))
      if (now - entry.at > shownFor) delete shown[id];
    shown[id] = { status, updatedAt, at: now };
    localStorage.setItem(shownKey, JSON.stringify(shown));
    return true;
  };
  try {
    // Without Web Locks each tab still decides alone, which mostly holds.
    return await (navigator.locks
      ? navigator.locks.request(shownKey, decide)
      : decide());
  } catch {
    return true;
  }
}

addEventListener("focus", reportFocus);
// While blur runs the document may still report focus, so check afterwards.
addEventListener("blur", () => setTimeout(reportFocus));
document.addEventListener("visibilitychange", reportFocus);
addEventListener("pagehide", () => {
  if (localStorage.getItem(focusKey)?.startsWith(`${tab} `))
    localStorage.removeItem(focusKey);
  reportPresence(true);
});
addEventListener("storage", (e) => {
  if (e.key === enabledKey) changed();
});
if (supported)
  void navigator.permissions
    ?.query({ name: "notifications" })
    .then((status) => status.addEventListener("change", changed))
    .catch(() => {});

// Push notifications reach a browser or installed app even when no workspace
// tab is open (server/push.ts sends them, public/sw.js shows them). iPhones
// and iPads receive them only in the app added to the Home Screen.
const deviceKey = "push-device",
  pushSupported =
    supported && "serviceWorker" in navigator && "PushManager" in window,
  appleMobile =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1),
  installed =
    matchMedia("(display-mode: standalone)").matches ||
    (navigator as { standalone?: boolean }).standalone === true,
  pushListeners = new Set<() => void>();
const worker = pushSupported
  ? navigator.serviceWorker.register("/sw.js").catch(() => undefined)
  : undefined;

type PushStatus = "unsupported" | "install" | "blocked" | "off" | "on";
let push: PushStatus = !pushSupported
  ? appleMobile && !installed
    ? "install"
    : "unsupported"
  : "off";
const setPushStatus = (next: PushStatus) => {
  push = next;
  for (const listener of pushListeners) listener();
};
async function readPush() {
  if (!pushSupported) return;
  if (Notification.permission === "denied") return setPushStatus("blocked");
  const subscription = await (await worker)?.pushManager.getSubscription();
  setPushStatus(
    subscription &&
      Notification.permission === "granted" &&
      localStorage.getItem(deviceKey)
      ? "on"
      : "off",
  );
}
void readPush().catch(() => {});
export const usePush = () =>
  useSyncExternalStore(
    (listener) => {
      pushListeners.add(listener);
      return () => void pushListeners.delete(listener);
    },
    () => push,
  );
/** This browser's device id in the owner's push settings, while it has one. */
export const pushDevice = () => localStorage.getItem(deviceKey) || undefined;
/** The workspace no longer lists this browser, for example after a removal elsewhere. */
export function forgetPushDevice() {
  localStorage.removeItem(deviceKey);
  void readPush().catch(() => {});
}

// Every signed-in window, with push or not, tells the workspace which session
// it shows while focused, renewing it while it stays there. Each tab reports
// for itself, so a late blur in one tab never clears another's report. The
// workspace then pushes nothing about that session (server/push.ts). The
// service worker cannot do this itself: iOS has already sounded a notification
// before it could close it, and drops subscriptions whose pushes show nothing.
const presenceRenewal = 30_000;
let presence: string | null = null,
  presenceAt = 0,
  presenceTimer: ReturnType<typeof setTimeout> | undefined;
function reportPresence(leaving = false) {
  const sessionId = (!leaving && windowFocused() && selected) || null;
  clearTimeout(presenceTimer);
  if (sessionId) presenceTimer = setTimeout(reportPresence, presenceRenewal);
  // Focus events come in bursts: repeat a report only to renew it.
  if (
    sessionId === presence &&
    (!sessionId || Date.now() - presenceAt < presenceRenewal / 2)
  )
    return;
  presence = sessionId;
  presenceAt = Date.now();
  void fetch("/api/push/presence", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tab, sessionId }),
    // Still sent when the page is closing.
    keepalive: true,
  }).catch(() => {});
}

type Call = <T = unknown>(
  path: string,
  method?: string,
  body?: unknown,
) => Promise<T>;
/**
 * Subscribes this browser and registers it with the workspace, or the reverse.
 * Call it straight from a tap: browsers ask for permission only then.
 */
export async function setPush(on: boolean, publicKey: string, call: Call) {
  // Asked first, while the tap still counts: iOS prompts only then.
  if (on && Notification.permission === "default")
    await Notification.requestPermission();
  if (on && Notification.permission !== "granted") return readPush();
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!on) {
    await subscription?.unsubscribe();
    const id = pushDevice();
    localStorage.removeItem(deviceKey);
    if (id) await call(`/push/subscriptions/${id}`, "DELETE").catch(() => {});
    return readPush();
  }
  const key = Uint8Array.from(
    atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")),
    (c) => c.charCodeAt(0),
  );
  const options = { userVisibleOnly: true, applicationServerKey: key };
  try {
    subscription ??= await registration.pushManager.subscribe(options);
  } catch (error) {
    await readPush();
    throw error;
  }
  // A subscription made for another key, before the workspace's key changed,
  // can no longer receive its messages.
  const current = subscription.options.applicationServerKey;
  if (current && new Uint8Array(current).join() !== key.join()) {
    await subscription.unsubscribe();
    subscription = await registration.pushManager.subscribe(options);
  }
  const { id } = await call<{ id: string }>(
    "/push/subscriptions",
    "POST",
    subscription.toJSON(),
  );
  localStorage.setItem(deviceKey, id);
  await readPush();
}

// A notification opens its session: in a new window through the address,
// and in an open one through a message from the service worker.
let opener: ((id: string) => void) | undefined;
const linked = new URLSearchParams(location.search).get("session");
if (linked) {
  const url = new URL(location.href);
  url.searchParams.delete("session");
  history.replaceState(history.state, "", url);
}
/** The session the address asked to open, read once at load. */
export const linkedSession = linked || undefined;
// An operations notice opens its project's page the same way.
let projectOpener: ((id: string, panel?: string) => void) | undefined;
const linkedProjectId = new URLSearchParams(location.search).get("project");
const linkedPanel = new URLSearchParams(location.search).get("panel");
if (linkedProjectId) {
  const url = new URL(location.href);
  url.searchParams.delete("project");
  url.searchParams.delete("panel");
  history.replaceState(history.state, "", url);
}
/** The project page the address asked to open, read once at load. */
export const linkedProject = linkedProjectId
  ? { id: linkedProjectId, panel: linkedPanel || undefined }
  : undefined;
export function onProjectLink(open: (id: string, panel?: string) => void) {
  projectOpener = open;
}
navigator.serviceWorker?.addEventListener("message", (event) => {
  const message = event.data;
  if (message?.type === "focused-session")
    event.ports[0]?.postMessage(windowFocused() ? selected : undefined);
  else if (message?.type === "open-session" && message.sessionId)
    opener?.(message.sessionId);
  else if (message?.type === "open-project" && message.projectId)
    projectOpener?.(message.projectId, message.panel);
});
