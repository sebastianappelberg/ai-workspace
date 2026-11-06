// Shows the workbench's push notifications and opens their session when one is
// tapped. It deliberately has no fetch handler and caches nothing: the
// workspace always loads from the network, so updates are never stale.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {}
  event.waitUntil(show(message));
});
// Browsers require every push to show a notification. One about the session
// a focused window already shows closes again at once.
async function show({ title, body, tag, url, sessionId, projectId }) {
  tag = tag || "workbench";
  await self.registration.showNotification(title || "Workbench", {
    body,
    tag,
    icon: "/icon-192.png",
    data: { url: url || "/", sessionId, projectId },
  });
  if (sessionId && (await watching(sessionId)))
    for (const n of await self.registration.getNotifications({ tag }))
      n.close();
}
async function watching(sessionId) {
  const windows = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const answers = await Promise.all(
    windows
      .filter((w) => w.focused && w.visibilityState === "visible")
      .map(focusedSession),
  );
  return answers.includes(sessionId);
}
// Asks a window which session it shows (web/notifications.ts answers).
function focusedSession(client) {
  return new Promise((resolve) => {
    const channel = new MessageChannel(),
      timer = setTimeout(() => resolve(undefined), 500);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    client.postMessage({ type: "focused-session" }, [channel.port2]);
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(open(event.notification.data || {}));
});
async function open({ url = "/", sessionId, projectId }) {
  const windows = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const client =
    windows.find((w) => w.focused) ||
    windows.find((w) => w.visibilityState === "visible") ||
    windows[0];
  if (!client) return self.clients.openWindow(url);
  if (sessionId) client.postMessage({ type: "open-session", sessionId });
  else if (projectId)
    client.postMessage({ type: "open-project", projectId, panel: "operations" });
  return client.focus();
}
