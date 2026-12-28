import { expect } from "./fixtures.ts";
import type { Locator, Page } from "@playwright/test";

// The launcher's one box finds sessions and describes new work.
export const LAUNCHER = "Find a session or describe new work";

/**
 * Waits until the workspace shows its projects. The app handles shortcuts from
 * its first render, before its state loads, but a key pressed right after
 * navigation can arrive before that render and be lost.
 */
export async function loaded(page: Page) {
  await expect(page.locator(".project-group").first()).toBeAttached();
}

export async function openLauncher(page: Page) {
  await loaded(page);
  await page.keyboard.press("Control+e");
}

/**
 * Scrolls to `top`, by default the bottom, and waits for the scroll event,
 * which the browser sends with the next frame. The app judges the reader's
 * position from that event, so an action in the same frame would be judged
 * against the layout after it.
 */
export async function scrollTo(scroller: Locator, top?: number) {
  await scroller.evaluate(
    (el, top) =>
      new Promise((done) => {
        el.addEventListener("scroll", done, { once: true });
        el.scrollTop = top ?? el.scrollHeight;
      }),
    top,
  );
}

/**
 * Waits for what the page has under way, before asserting that it asks for
 * nothing more. The page's own timer runs after any it set earlier for a
 * shorter time, such as the 70 ms in which the app gathers events, however
 * slow the machine is; and a request made after those the timers started is
 * answered after they were reported.
 */
export const quiet = (page: Page, ms = 100) =>
  page.evaluate(async (ms) => {
    await new Promise((done) => setTimeout(done, ms));
    await (await fetch("/api/health")).text();
  }, ms);
