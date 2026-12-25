import { unreachable } from "./ui.tsx";

/**
 * What a refresh reloads: the workbench state, the open session's view, or
 * both. An event asking for it gives its cursor: a snapshot that already
 * covers that cursor answers it, so it needs no load of its own.
 */
export type Parts = { state: boolean; view: boolean; cursor?: number };
type Part = "state" | "view";
const parts: Part[] = ["state", "view"];
/** The cursor each part's snapshot covers, for a load that took one. */
export type Covered = { state?: number; view?: number };
/**
 * A load in which only some parts failed: the others were loaded and need
 * no retry.
 */
export class PartsFailed extends Error {
  override readonly cause: Error;
  readonly parts: { state: boolean; view: boolean };
  constructor(cause: Error, parts: { state: boolean; view: boolean }) {
    super(cause.message);
    this.cause = cause;
    this.parts = parts;
  }
}

/**
 * Runs the workbench's refreshes one at a time, merging requests made while
 * one runs into the next.
 *
 * A background refresh, one that events or the heartbeat start rather than
 * the owner, that can't reach the workbench marks it disconnected instead of
 * showing an error: the proxy answers for the application while it restarts,
 * and the next refresh that succeeds catches up. Other errors reach the
 * banner, which goes away once the parts that failed load again.
 *
 * A part that failed stays due and is retried with backoff. Background
 * requests meanwhile load only the other parts, so events can't retry it at
 * their own rate; a refresh the owner asked for loads everything due.
 */
export function createRefresher(deps: {
  /**
   * Reloads the parts asked for, saying what each snapshot covers; throws
   * when they could not be loaded, a PartsFailed when only some could not.
   * `owner` says the owner asked for it, so its errors show.
   */
  load: (want: {
    state: boolean;
    view: boolean;
    owner?: boolean;
  }) => Promise<Covered | void>;
  setError: (update: (current: string) => string) => void;
  setConnected: (connected: boolean) => void;
  /** Runs a retry later; tests replace the timer. */
  later?: (retry: () => void, ms: number) => void;
  /**
   * Whether automatic reads wait, as they do while the app is hidden, and
   * how to run again once they may. Asked-for refreshes still run.
   */
  paused?: () => boolean;
  whenResumed?: (run: () => void) => void;
}) {
  const later = deps.later ?? ((retry, ms) => void setTimeout(retry, ms));
  let running = false,
    // Per part, the newest cursor a load must cover; 0 when nothing is due,
    // Infinity when any new snapshot is needed.
    due = { state: 0, view: 0 },
    // Whether the owner asked for what is due.
    foreground = false,
    // The banner a failed refresh put up, cleared once the parts recover.
    shown: string | undefined,
    disconnected = false,
    // Per part, failed loads in a row, and whether its retry is waiting.
    failures = { state: 0, view: 0 },
    held = { state: false, view: false },
    // Whether a paused refresh waits to resume.
    waiting = false;
  function failed(error: Error, background: boolean) {
    if (background && unreachable(error)) {
      disconnected = true;
      deps.setConnected(false);
      return;
    }
    const message = String(error.message);
    shown = message;
    deps.setError(() => message);
  }
  function recovered() {
    if (failures.state || failures.view) return;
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
  /** Holds failed parts back from background loads until their retry. */
  function hold(failing: Part[]) {
    const fresh = failing.filter((p) => !held[p]);
    if (!fresh.length) return;
    const ms = Math.min(
      30_000,
      1_000 * 2 ** Math.max(...fresh.map((p) => failures[p])),
    );
    for (const p of fresh) {
      held[p] = true;
      failures[p]++;
    }
    later(() => {
      for (const p of fresh) held[p] = false;
      void refresh({ state: false, view: false }, { background: true });
    }, ms);
  }
  function resumeLater() {
    if (waiting) return;
    waiting = true;
    deps.whenResumed?.(() => {
      waiting = false;
      void refresh({ state: false, view: false }, { background: true });
    });
  }
  async function refresh(
    asked: Parts = { state: true, view: true },
    { background = false } = {},
  ): Promise<void> {
    const at = asked.cursor ?? Infinity;
    for (const p of parts) if (asked[p]) due[p] = Math.max(due[p], at);
    if (!background) foreground = true;
    if (running) return;
    running = true;
    try {
      for (;;) {
        const owner = foreground,
          want = {
            state: due.state > 0 && (owner || !held.state),
            view: due.view > 0 && (owner || !held.view),
          };
        if (!want.state && !want.view) return;
        // Background work stays due for the foreground catch-up, checked
        // before each read: the app may have been hidden while the last ran.
        if (!owner && deps.paused?.()) return resumeLater();
        foreground = false;
        for (const p of parts) if (want[p]) due[p] = 0;
        let covered: Covered | void;
        try {
          covered = await deps.load({ ...want, owner });
        } catch (e) {
          const error = e as Error,
            failing = parts.filter((p) =>
              error instanceof PartsFailed ? error.parts[p] : want[p],
            );
          failed(error instanceof PartsFailed ? error.cause : error, !owner);
          for (const p of parts)
            if (want[p] && !failing.includes(p)) failures[p] = 0;
          // What failed stays due: the events that asked for it are already
          // behind the cursor, so nothing else would ask again.
          for (const p of failing) due[p] = Infinity;
          hold(failing);
          continue;
        }
        for (const p of parts) if (want[p]) failures[p] = 0;
        // Requests made while it ran that its snapshots cover are answered.
        for (const p of parts) {
          const c = covered?.[p];
          if (c !== undefined && due[p] <= c) due[p] = 0;
        }
        recovered();
      }
    } finally {
      running = false;
    }
  }
  return refresh;
}
