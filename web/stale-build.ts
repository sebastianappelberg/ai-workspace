// An iPhone home-screen app relaunched after a rebuild, or a flaky launch, can
// leave the page without its main stylesheet. At startup, before the app
// renders, nothing can have been typed or attached yet, so the page reloads
// once (at most once a minute). A resumed page may hold unsent work, so it
// only retries the stylesheet in place and otherwise offers a Reload.

const reloadedKey = "stale-build-reloaded";
const reloadGapMs = 60_000;
const barId = "stale-build-bar";

/** The page's main stylesheet: the built one, same-origin under /assets/. */
function mainStylesheet() {
  return [
    ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
  ].find((link) => {
    const url = new URL(link.href, location.href);
    return (
      url.origin === location.origin &&
      url.pathname.startsWith("/assets/") &&
      url.pathname.endsWith(".css")
    );
  });
}
// A refused stylesheet has no sheet, or in Chromium an empty one, or after an
// aborted request one whose rules can't be read; the built one is never empty.
function unusable(link: HTMLLinkElement) {
  if (!link.sheet) return true;
  try {
    return link.sheet.cssRules.length === 0;
  } catch {
    return true;
  }
}

/**
 * Reloads once when the main stylesheet is unusable at startup; returns true
 * when it does, so the app isn't rendered. Module scripts run only after the
 * page's stylesheets have finished loading, so this can check synchronously.
 */
export function reloadIfUnstyled() {
  const link = mainStylesheet();
  if (!link || !unusable(link)) return false;
  try {
    const last = Number(sessionStorage.getItem(reloadedKey)) || 0;
    if (Date.now() - last < reloadGapMs) return false;
    sessionStorage.setItem(reloadedKey, String(Date.now()));
  } catch {
    // Unable to note the reload, it could repeat without end.
    return false;
  }
  location.reload();
  return true;
}

/** Asks the owner to reload. Styled inline, since the stylesheet is missing. */
function showBar() {
  if (document.getElementById(barId)) return;
  const bar = document.createElement("div");
  bar.id = barId;
  bar.setAttribute("role", "alert");
  bar.style.cssText =
    "position:fixed;z-index:2147483647;top:calc(env(safe-area-inset-top) + 8px);left:8px;right:8px;display:flex;gap:12px;align-items:center;justify-content:space-between;padding:10px 12px;font:14px/1.4 system-ui,sans-serif;color:var(--ink);background:var(--surface);border:1px solid var(--line-strong);border-radius:8px";
  const text = document.createElement("span");
  text.textContent =
    "The workbench was updated. Reloading loses unsent attachments on this page.";
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Reload";
  button.addEventListener("click", () => location.reload());
  bar.append(text, button);
  document.body.append(bar);
}

/** On a resumed page, retries an unusable main stylesheet once in place. */
function checkResumed() {
  const link = mainStylesheet();
  if (!link) return;
  if (!unusable(link)) return document.getElementById(barId)?.remove();
  // A retry still pending from an earlier resume may have stalled.
  if (link.dataset.retrying) return showBar();
  const retry = document.createElement("link");
  retry.rel = "stylesheet";
  retry.href = link.href;
  link.dataset.retrying = "true";
  retry.addEventListener("load", () => {
    if (unusable(retry)) return retry.dispatchEvent(new Event("error"));
    link.remove();
    document.getElementById(barId)?.remove();
  });
  retry.addEventListener("error", () => {
    retry.remove();
    delete link.dataset.retrying;
    showBar();
  });
  link.after(retry);
}

window.addEventListener("pageshow", (event) => {
  if (event.persisted) checkResumed();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkResumed();
});
