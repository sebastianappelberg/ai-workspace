import {
  useEffect,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { swipeTracker } from "./swipe.ts";

export const mac = /Mac|iPhone|iPad/.test(navigator.platform);
/** The page's own title, shown on the overview. */
export const appTitle = document.title;
// Touch keyboards need Return for multiline prompts; submission has a button.
export const touchKeyboard = () => matchMedia("(any-pointer: coarse)").matches;
/** ⌘E on Mac and Ctrl+E elsewhere: Mac text fields keep Ctrl+E for the line end. */
export const launchKey = mac ? "⌘ E" : "Ctrl E";
export const isLaunchKey = (e: KeyboardEvent) =>
  e.key.toLowerCase() === "e" && !e.altKey && !e.shiftKey && command(e);

export const narrowScreen = window.matchMedia("(max-width: 600px)");
/** The width up to which a session shows its conversation or its panel, as tabs (web/style.css). */
export const tabbedSession = window.matchMedia("(max-width: 850px)");

/** A desktop: a wide screen whose main pointer is a mouse or trackpad, so the
 *  cursor can wait in the message box without raising a touch keyboard. */
export const desktop = () =>
  !narrowScreen.matches && matchMedia("(pointer: fine)").matches;
/** ⌘ or Ctrl, whichever the platform's shortcuts use, and not the other. */
export const command = (e: KeyboardEvent) =>
  mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
export const mergeKey = mac ? "⌘ ⇧ ↵" : "Ctrl ⇧ ↵",
  archiveKey = mac ? "⌘ ⌥ ⌫" : "Ctrl Alt ⌫";
// Read from the physical key: Option changes the character on a Mac.
export const isMergeKey = (e: KeyboardEvent) =>
  (e.code === "Enter" || e.code === "NumpadEnter") &&
  command(e) &&
  e.shiftKey &&
  !e.altKey;
export const isArchiveKey = (e: KeyboardEvent) =>
  e.code === "Backspace" && command(e) && e.altKey && !e.shiftKey;

export function signInHref(sessionId?: string) {
  const back = new URL(location.href);
  if (sessionId) back.searchParams.set("session", sessionId);
  else back.searchParams.delete("session");
  return `/auth/github?returnTo=${encodeURIComponent(back.pathname + back.search + back.hash)}`;
}

/**
 * Scrolls a field into the visible part of the box that scrolls it, with a
 * little room around it. Only that box moves, never the page.
 */
export function reveal(field: Element | null) {
  if (!(field instanceof HTMLElement) || field === document.body) return;
  for (let box = field.parentElement; box; box = box.parentElement) {
    const { overflowY } = getComputedStyle(box);
    if (!/auto|scroll/.test(overflowY) || box.scrollHeight <= box.clientHeight)
      continue;
    const room = 16,
      shown = box.getBoundingClientRect(),
      at = field.getBoundingClientRect();
    const below = at.bottom + room - shown.bottom,
      above = shown.top + room - at.top;
    // A field taller than the box shows its top, where typing starts.
    if (above > 0 || at.height + 2 * room > shown.height)
      box.scrollTop -= above;
    else if (below > 0) box.scrollTop += below;
    return;
  }
}

/**
 * Safari keeps the full-height layout when the on-screen keyboard opens and
 * slides the page up to the focused field: the header leaves the screen and
 * the page scrolls past its end. While the keyboard is up, the workspace
 * takes the visible area instead and stays pinned to it. That undoes
 * Safari's slide, so the focused field is then scrolled into the visible
 * area within its own scrolling box; otherwise a field low on a page, such as
 * a form just opened below a list, stays behind the keyboard.
 */
export function useKeyboardViewport(workspace: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const visible = window.visualViewport,
      node = workspace.current;
    if (!visible || !node) return;
    const root = document.documentElement;
    let height = 0;
    const update = () => {
      // Pinch zoom also shrinks the visible area; only the keyboard keeps the scale.
      const keyboard =
        Math.abs(visible.scale - 1) < 0.01 &&
        visible.height < root.clientHeight - 80;
      root.classList.toggle("keyboard-open", keyboard);
      Object.assign(node.style, {
        position: keyboard ? "fixed" : "",
        inset: keyboard ? "0 0 auto 0" : "",
        height: keyboard ? `${visible.height}px` : "",
        transform: keyboard ? `translateY(${visible.offsetTop}px)` : "",
      });
      // Each time the visible area shrinks, as the keyboard opens or grows.
      const shrank = keyboard && visible.height < height;
      height = keyboard ? visible.height : root.clientHeight;
      if (shrank) reveal(document.activeElement);
    };
    // Moving to another field with the keyboard already up.
    const focused = (event: FocusEvent) => {
      if (root.classList.contains("keyboard-open"))
        requestAnimationFrame(() => reveal(event.target as Element));
    };
    // Closing, Safari can skip the last size report or leave the page slid up
    // until the next touch, floating the composer above the screen's bottom.
    // So look again as the keyboard goes; the workspace itself never scrolls.
    let timers: ReturnType<typeof setTimeout>[] = [];
    const settle = () => {
      update();
      if (
        !root.classList.contains("keyboard-open") &&
        Math.abs(visible.scale - 1) < 0.01 &&
        !document.activeElement?.matches(
          "input, textarea, select, [contenteditable]",
        ) &&
        (window.scrollY || visible.offsetTop)
      )
        window.scrollTo(0, 0);
    };
    const left = () => {
      timers.forEach(clearTimeout);
      timers = [100, 300, 600].map((delay) => setTimeout(settle, delay));
    };
    update();
    visible.addEventListener("resize", update);
    visible.addEventListener("scroll", update);
    document.addEventListener("focusout", left);
    document.addEventListener("focusin", focused);
    return () => {
      timers.forEach(clearTimeout);
      visible.removeEventListener("resize", update);
      visible.removeEventListener("scroll", update);
      document.removeEventListener("focusout", left);
      document.removeEventListener("focusin", focused);
      root.classList.remove("keyboard-open");
    };
  }, [workspace]);
}

/**
 * On phones a sideways swipe anywhere opens the drawer, which follows the
 * finger, and a swipe back closes it. The screen's edges stay the system's
 * Back where there is one (see swipe.ts). The backdrop dims as far as the
 * drawer is open.
 */
export function useDrawerSwipe(
  drawer: RefObject<HTMLElement | null>,
  backdrop: RefObject<HTMLElement | null>,
  enabled: boolean,
  open: boolean,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    const node = drawer.current,
      shade = backdrop.current;
    if (!enabled || !node || !shade) return;
    // Open, only its session list scrolls. Safari moves the page behind the
    // drawer for a drag anywhere else, or one the list can't follow, being
    // too short or already at that end, so such a drag scrolls nothing.
    let held: { y: number; list?: HTMLElement } | undefined;
    const holds = (e: TouchEvent) => {
      if (!held || !e.cancelable) return false;
      const list = held.list;
      if (!list) return true;
      const dy = e.touches[0].clientY - held.y;
      if (dy > 0) return list.scrollTop <= 0;
      if (dy < 0)
        return list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
      return false;
    };
    const width = () => node.getBoundingClientRect().width;
    const offset = (dx: number) =>
      Math.min(0, Math.max(-width(), open ? dx : dx - width()));
    const settle = () => {
      node.classList.remove("dragging");
      node.style.transform = "";
      shade.classList.remove("dragging");
      shade.style.opacity = "";
    };
    const swipe = swipeTracker({
      // Closed, it opens from the page; open, it closes from itself or the backdrop.
      side: (e) =>
        open
          ? -1
          : node.contains(e.target as Node) ||
              document.querySelector("dialog[open]")
            ? undefined
            : 1,
      width,
      follow: (dx) => {
        node.classList.add("dragging");
        shade.classList.add("dragging");
        const x = offset(dx);
        node.style.transform = `translateX(${x}px)`;
        shade.style.opacity = String(1 + x / width());
      },
      release: (done) => {
        settle();
        if (done) setOpen(!open);
      },
    });
    const start = (e: TouchEvent) => {
      const list = node.querySelector("nav");
      held = open
        ? {
            y: e.touches[0].clientY,
            list: list?.contains(e.target as Node) ? list : undefined,
          }
        : undefined;
      swipe.start(e);
    };
    const move = (e: TouchEvent) => {
      if (holds(e)) e.preventDefault();
      swipe.move(e);
    };
    document.addEventListener("touchstart", start, { passive: true });
    document.addEventListener("touchmove", move, { passive: false });
    document.addEventListener("touchend", swipe.end);
    document.addEventListener("touchcancel", swipe.cancel);
    return () => {
      settle();
      document.removeEventListener("touchstart", start);
      document.removeEventListener("touchmove", move);
      document.removeEventListener("touchend", swipe.end);
      document.removeEventListener("touchcancel", swipe.cancel);
    };
  }, [drawer, backdrop, enabled, open, setOpen]);
}

// Keep draft updates local: typing must not render the history or supporting panels.
export type EmptyHeight = { current?: { key: string; height: number } };

/** Grows a message box with its draft, from one line up to its CSS max-height. */
export function fitMessage(
  node: HTMLTextAreaElement,
  empty: EmptyHeight,
  placeholder: string,
) {
  // Measuring empties the box for a moment. Hold the space around it, or the
  // conversation above grows meanwhile and the browser clamps its scroll.
  const outer = node.parentElement!;
  outer.style.minHeight = `${outer.offsetHeight}px`;
  node.style.height = "";
  if (node.scrollHeight) {
    // A placeholder wrapping onto more lines sizes the empty message; the
    // first keystroke must not shrink it under the owner's thumb.
    const key = `${node.clientWidth}:${placeholder}`;
    if (empty.current?.key !== key) {
      const probe = node.cloneNode() as HTMLTextAreaElement;
      probe.value = "";
      probe.style.cssText = `position: absolute; visibility: hidden; width: ${node.clientWidth}px`;
      node.after(probe);
      empty.current = { key, height: probe.scrollHeight };
      probe.remove();
    }
    const height = Math.max(node.scrollHeight, empty.current.height);
    node.style.height = `${height + 1}px`;
  }
  outer.style.minHeight = "";
}

/**
 * A message box's keys: Shift+Tab switches the turn mode, Ctrl+Enter adds a
 * line, and Enter sends unless a touch keyboard's Return is adding one.
 */
export function messageKey(
  ev: ReactKeyboardEvent<HTMLTextAreaElement>,
  toggleMode: (() => void) | undefined,
  newline: (draft: string, caret: number) => void,
) {
  if (ev.key === "Tab" && ev.shiftKey && toggleMode) {
    ev.preventDefault();
    toggleMode();
    return;
  }
  if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
  if (ev.ctrlKey) {
    ev.preventDefault();
    const input = ev.currentTarget,
      start = input.selectionStart,
      end = input.selectionEnd;
    newline(
      input.value.slice(0, start) + "\n" + input.value.slice(end),
      start + 1,
    );
  } else if (!ev.shiftKey && !ev.altKey) {
    if (touchKeyboard() && !ev.metaKey) return;
    ev.preventDefault();
    ev.currentTarget.form?.requestSubmit();
  }
}

export function atBottom(
  el: HTMLElement,
  bottom = el.scrollHeight - el.clientHeight,
) {
  return bottom - el.scrollTop < 40;
}
