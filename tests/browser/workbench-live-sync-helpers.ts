import type { APIRequestContext, BrowserContext, Page } from "@playwright/test";
import { expect } from "./fixtures.ts";

type Stream = { cursor: number; hellos: number };

/** Notes what the event stream brings each page loaded from now on. */
export const watchStream = (pages: Page | BrowserContext) =>
  pages.addInitScript(() => {
    const stream: Stream = { cursor: 0, hellos: 0 };
    (window as any).stream = stream;
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        // Noted in a later task, once the app has handled the event.
        this.addEventListener("hello", () => setTimeout(() => stream.hellos++));
        this.addEventListener("update", (e) => {
          const { cursor } = JSON.parse(e.data);
          setTimeout(() => (stream.cursor = Math.max(stream.cursor, cursor)));
        });
      }
    };
  });
const stream = (page: Page): Promise<Stream> =>
  page.evaluate(() => (window as any).stream);

/** Waits until the loaded page's event stream has opened. */
export const streaming = (page: Page) =>
  expect.poll(async () => (await stream(page)).hellos).toBeGreaterThan(0);

/** Waits until the app has handled every event sent so far. */
export async function delivered(page: Page, request: APIRequestContext) {
  const { cursor } = await (await request.get("/api/state")).json();
  await expect
    .poll(async () => (await stream(page)).cursor)
    .toBeGreaterThanOrEqual(cursor);
}

/** The answer to the page's next read of `path`, once it has arrived whole. */
export async function answered(page: Page, path: string) {
  const response = await page.waitForResponse(
    (r) => r.request().method() === "GET" && new URL(r.url()).pathname === path,
  );
  await response.finished();
}

/** Starts a running turn in a new session; `reply` streams its text as the worker does. */
export async function runningTurn(
  request: APIRequestContext,
  baseURL: string,
  prompt: string,
) {
  const headers = { origin: baseURL };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: { projectId: state.projects[0].id, prompt, requestId: prompt },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const reply = (text: string) =>
    request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: execution.leaseToken,
        progress: "Writing",
        reply: text,
      },
    });
  return { session, execution, reply };
}
