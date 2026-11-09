import { unreachable } from "./ui.tsx";

/** What a refresh reloads: the workbench state, the open session's view, or both. */
export type Parts = { state: boolean; view: boolean };

/**
 * Runs the workbench's refreshes one at a time, merging requests made while
 * one runs into the next.
 *
 * A background refresh, one that events or the heartbeat start rather than
 * the owner, that can't reach the workbench marks it disconnected instead of
 * showing an error: the proxy answers for the application while it restarts,
 * and the next refresh that succeeds catches up. Errors of refreshes the owner
 * asked for still reach the banner, and a banner a background refresh put up
 * goes away once refreshes succeed again.
 */
export function createRefresher(deps: {
  /** Reloads the parts asked for; throws when they could not be loaded. */
  load: (want: Parts) => Promise<void>;
  setError: (update: (current: string) => string) => void;
  setConnected: (connected: boolean) => void;
}) {
  let running = false,
    due = { state: false, view: false, foreground: false },
    // The banner a background refresh put up, cleared when one succeeds.
    shown: string | undefined,
    disconnected = false;
  function failed(error: Error, background: boolean) {
    if (background && unreachable(error)) {
      disconnected = true;
      deps.setConnected(false);
      return;
    }
    const message = String(error.message);
    shown = background ? message : undefined;
    deps.setError(() => message);
  }
  function succeeded() {
    if (disconnected) {
      disconnected = false;
      deps.setConnected(true);
    }
    if (shown !== undefined) {
      const stale = shown;
      shown = undefined;
      deps.setError((current) => (current === stale ? "" : current));
    }
  }
  async function refresh(
    parts: Parts = { state: true, view: true },
    { background = false } = {},
  ): Promise<void> {
    due = {
      state: due.state || parts.state,
      view: due.view || parts.view,
      foreground: due.foreground || !background,
    };
    if (running) return;
    running = true;
    try {
      while (due.state || due.view) {
        const want = due;
        due = { state: false, view: false, foreground: false };
        try {
          await deps.load({ state: want.state, view: want.view });
        } catch (e) {
          failed(e as Error, !want.foreground);
          return;
        }
        succeeded();
      }
    } finally {
      running = false;
      // Requests made while the failed one ran keep whose they were.
      if (due.state || due.view)
        void refresh({ state: false, view: false }, { background: true });
    }
  }
  return refresh;
}
