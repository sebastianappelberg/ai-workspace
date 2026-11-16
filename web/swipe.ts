import { iosApp } from "./places.ts";

/** Whether a sideways swipe from this element belongs to it, not the page. */
export function ownsSwipe(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      "input, textarea, select, [contenteditable], .xterm, .cm-editor",
    )
  )
    return true;
  // Code blocks, tables, diffs and tab rows scroll sideways under the finger.
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const overflow = getComputedStyle(el).overflowX;
      if (overflow === "auto" || overflow === "scroll") return true;
    }
  }
  return false;
}

/**
 * Whether a swipe from here is the system's Back: Safari and Android's
 * gesture navigation go back from the screen's side edges. The app installed
 * on an iPhone keeps no history to go back to (see places.ts), so there the
 * edges are the page's too.
 */
const systemEdge = (x: number) =>
  !iosApp && (x < 24 || x > window.innerWidth - 24);

/**
 * Calls back when the owner asks to close something, by Android's Back or
 * Escape, where the browser has close watchers; it returns nothing elsewhere.
 */
export function closeWatcher(close: () => void) {
  const Watcher = (
    window as unknown as {
      CloseWatcher?: new () => {
        onclose: (() => void) | null;
        destroy(): void;
      };
    }
  ).CloseWatcher;
  if (!Watcher) return;
  const watcher = new Watcher();
  watcher.onclose = close;
  return watcher;
}

export const reducedMotion = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Follows a sideways swipe across a page. A touch becomes one once it has
 * moved 10px, clearly more sideways than up or down and toward the side the
 * gesture goes. From then on it follows the finger, and on release it is done
 * when past 40% of the width or flung that way.
 */
export function swipeTracker(gesture: {
  /** Which way a touch starting here may swipe: 1 right, -1 left. */
  side: (event: TouchEvent) => 1 | -1 | undefined;
  width: () => number;
  /** The finger is dx from where it started, to the right when positive. */
  follow: (dx: number) => void;
  /** Let go: past where the gesture is done, or short of it or interrupted. */
  release: (done: boolean) => void;
}) {
  let swipe:
    | {
        x: number;
        y: number;
        at: number;
        dx: number;
        side: 1 | -1;
        dragging: boolean;
      }
    | undefined;
  /** Ends the swipe in hand; one being dragged goes back where it was. */
  const drop = () => {
    const ended = swipe;
    swipe = undefined;
    if (ended?.dragging) gesture.release(false);
  };
  return {
    start(event: TouchEvent) {
      // Another finger landing interrupts a swipe, which no lift then ends.
      drop();
      if (event.touches.length !== 1 || ownsSwipe(event.target)) return;
      if (String(getSelection() || "")) return;
      const t = event.touches[0];
      if (systemEdge(t.clientX)) return;
      const side = gesture.side(event);
      if (side)
        swipe = {
          x: t.clientX,
          y: t.clientY,
          at: event.timeStamp,
          dx: 0,
          side,
          dragging: false,
        };
    },
    move(event: TouchEvent) {
      if (!swipe) return;
      const t = event.touches[0],
        dx = t.clientX - swipe.x,
        dy = t.clientY - swipe.y;
      if (!swipe.dragging) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        if (Math.abs(dx) < 1.5 * Math.abs(dy) || Math.sign(dx) !== swipe.side) {
          swipe = undefined;
          return;
        }
        swipe.dragging = true;
      }
      if (event.cancelable) event.preventDefault();
      swipe.dx = dx;
      gesture.follow(dx);
    },
    end(event: TouchEvent) {
      const ended = swipe;
      swipe = undefined;
      if (!ended?.dragging) return;
      const toward = ended.dx * ended.side,
        speed = toward / Math.max(1, event.timeStamp - ended.at);
      gesture.release(toward > gesture.width() * 0.4 || speed > 0.5);
    },
    cancel: drop,
  };
}
