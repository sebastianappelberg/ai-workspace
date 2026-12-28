import { test, expect } from "./fixtures.ts";
import type { APIRequestContext, Page, Route } from "@playwright/test";
import { loaded, quiet } from "./workbench-helpers.ts";
import {
  answered,
  delivered,
  runningTurn,
  watchStream,
} from "./workbench-live-sync-helpers.ts";

test("background progress preserves ordering, focus and the default panel", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  const created = await request.post("/api/sessions", {
    headers,
    data: {
      projectId: project.id,
      prompt: "Background results stay on Preview",
      mode: "build",
      requestId: "background-progress-panel",
    },
  });
  expect(created.ok()).toBe(true);
  const session = await created.json();
  const leased = await request.post("/api/test/lease", {
    headers,
    data: { sessionId: session.id },
  });
  expect(leased.ok()).toBe(true);
  const execution = await leased.json();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  const initial = await page.locator(".session-link").allTextContents();
  await page.getByLabel("Message", { exact: true }).focus();
  await request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: execution.leaseToken,
      progress: "Background test",
      reply: "Exploring the experiment",
    },
  });
  const evidence = await request.post(
    `/api/worker/executions/${execution.id}/evidence`,
    {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: execution.leaseToken,
        systemArtifact: {
          stream: "test",
          kind: "test",
          name: "Test evidence",
          content: "Exit code: 1\nA test failed",
          mime: "text/plain",
        },
      },
    },
  );
  expect(evidence.ok()).toBe(true);
  await request.post(`/api/worker/executions/${execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: execution.leaseToken,
      status: "succeeded",
      output: "Completed",
    },
  });
  const result = page
    .getByLabel("Published results")
    .getByRole("button", { name: "Test evidence", exact: true });
  await expect(result).toBeVisible();
  await expect(page.getByLabel("Message", { exact: true })).toBeFocused();
  await expect(
    page.getByRole("tab", { name: "Preview", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  expect(await page.locator(".session-link").allTextContents()).toEqual(
    initial,
  );
  await result.click();
  await expect(
    page.getByRole("tab", { name: "Artifacts", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".artifact-content")).toContainText(
    "A test failed",
  );
});

test("a running turn streams into its open session without reloading views, and other sessions' progress reloads nothing", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const start = async (prompt: string) => {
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
    return { session, reply };
  };
  const open = await start("Live streaming journey"),
    other = await start("Live streaming elsewhere");
  await open.reply("First words");
  await watchStream(page);
  await page.goto("/");
  await page
    .getByRole("button", { name: "Live streaming journey", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("First words")).toBeVisible();
  const loads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (/^\/api\/(state|sessions\/[^/]+(\/live)?)$/.test(path))
      loads.push(path);
  });
  await open.reply("First words, then more");
  await expect(conversation.getByText("First words, then more")).toBeVisible();
  await open.reply("First words, then more, and the end");
  await expect(
    conversation.getByText("First words, then more, and the end"),
  ).toBeVisible();
  // A replaced reply shows the new text, never the earlier one plus a tail.
  await open.reply("Checking files.");
  await expect(
    conversation.getByText("Checking files.", { exact: true }),
  ).toBeVisible();
  await open.reply("Inspecting files and the results.");
  await expect(
    conversation.getByText("Inspecting files and the results.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(conversation.getByText(/Checking files/)).toHaveCount(0);
  await other.reply("Progress the open session does not show");
  await delivered(page, request);
  await quiet(page);
  expect(loads.length).toBeGreaterThan(0);
  expect(loads).toEqual(
    loads.map(() => `/api/sessions/${open.session.id}/live`),
  );
});

test("progress whose read failed is read again before a long quiet tool call", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Progress read retried");
  await turn.reply("Starting");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Starting", { exact: true }),
  ).toBeVisible();
  let failures = 1;
  await page.route(`**/api/sessions/${turn.session.id}/live**`, (route) =>
    failures-- > 0
      ? route.fulfill({ status: 502, body: "" })
      : route.continue(),
  );
  // The last progress before the turn goes quiet.
  await turn.reply("Starting, then running the test suite");
  await expect(
    conversation.getByText("Starting, then running the test suite"),
  ).toBeVisible();
  expect(failures).toBe(-1);
});

test("a full view taken before streamed progress never replaces the newer reply", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Late full view");
  await turn.reply("Early text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Early text", { exact: true }),
  ).toBeVisible();
  // The next full view is read now but answers only after newer progress.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let taken!: () => void;
  const reading = new Promise<void>((done) => (taken = done));
  let hold = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !hold) return route.continue();
    hold = false;
    const response = await route.fetch();
    taken();
    await held;
    await route.fulfill({ response });
  });
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await reading;
  await turn.reply("Early text, and the newer part");
  await expect(
    conversation.getByText("Early text, and the newer part"),
  ).toBeVisible();
  const read = answered(page, `/api/sessions/${turn.session.id}`);
  release();
  await read;
  await quiet(page);
  await expect(
    conversation.getByText("Early text, and the newer part"),
  ).toBeVisible();
});

/** Opens a finished session in a fresh page, counting its view reads and answering them with `answer`. */
async function viewReads(
  page: Page,
  request: APIRequestContext,
  baseURL: string,
  prompt: string,
) {
  const turn = await runningTurn(request, baseURL, prompt);
  // A finished turn, so the session can be renamed.
  await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: turn.execution.leaseToken,
      status: "succeeded",
      output: `${prompt} shown`,
    },
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  const reads: number[] = [];
  let answer: (route: Route, read: number) => Promise<void> = (route) =>
    route.continue();
  await page.route(`**/api/sessions/${turn.session.id}`, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    reads.push(Date.now());
    return answer(route, reads.length);
  });
  await page.goto("/");
  await expect(
    page.locator(".conversation-scroll").getByText(`${prompt} shown`),
  ).toBeVisible();
  let renames = 0;
  return {
    path: `/api/sessions/${turn.session.id}`,
    reads,
    answer: (next: typeof answer) => (answer = next),
    // A change announced for the session, which its open view reads again.
    change: async () => {
      const response = await request.patch(`/api/sessions/${turn.session.id}`, {
        headers: { origin: baseURL },
        data: { title: `${prompt} ${++renames}` },
      });
      expect(response.status(), await response.text()).toBe(200);
    },
  };
}

const busy = (route: Route) =>
  route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ error: "View briefly unavailable" }),
  });

test("changes announced while a failed view waits for its retry read nothing until it is due", async ({
  baseURL,
  page,
  request,
}) => {
  await watchStream(page);
  await page.clock.install();
  const view = await viewReads(page, request, baseURL!, "Retry deadline");
  expect(view.reads.length).toBe(1);
  view.answer(busy);
  await view.change();
  await expect.poll(() => view.reads.length).toBe(2);
  const failed = view.reads[1];
  // Changes during the one-second backoff wait for the retry.
  for (let i = 0; i < 3; i++) {
    await view.change();
    await delivered(page, request);
    await quiet(page);
  }
  expect(view.reads.length).toBe(2);
  view.answer((route) => route.continue());
  await expect.poll(() => view.reads.length).toBe(3);
  expect(view.reads[2] - failed).toBeGreaterThanOrEqual(900);
  await expect(page.getByText("View briefly unavailable")).toHaveCount(0);
  // The retry covers every change announced while it waited.
  await page.clock.fastForward(1_500);
  await quiet(page);
  expect(view.reads.length).toBe(3);
});

test("a view whose catch-up read fails after missed events expired is read again", async ({
  baseURL,
  page,
  request,
}) => {
  const view = await viewReads(page, request, baseURL!, "Retention gap");
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  // Hidden, the app keeps no stream; meanwhile the session changes, and its
  // events expire before it comes back, so the reopened stream replays none.
  await visible(true);
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Sent while away", requestId: "retention-gap" },
  });
  expect(sent.status()).toBe(201);
  const { cursor } = await (await request.get("/api/state")).json();
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("after"))
      url.searchParams.set("after", String(cursor));
    return route.continue({ url: url.toString() });
  });
  // The catch-up read of the view fails once; the state read succeeds and
  // moves the replay position past the gap.
  const before = view.reads.length;
  view.answer((route, read) =>
    read === before + 1 ? busy(route) : route.continue(),
  );
  await visible(false);
  await expect(
    page.locator(".conversation-scroll").getByText("Sent while away"),
  ).toBeVisible({ timeout: 5_000 });
  expect(view.reads.length).toBe(before + 2);
});

test("a session read that timed out with 408 after an event is read again", async ({
  baseURL,
  page,
  request,
}) => {
  const view = await viewReads(page, request, baseURL!, "Timed out read");
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  let timedOut = false;
  view.answer((route) => {
    if (timedOut) return route.continue();
    timedOut = true;
    return route.fulfill({
      status: 408,
      contentType: "application/json",
      body: JSON.stringify({ error: "Request timed out" }),
    });
  });
  // One event and nothing after it: only the retry can show the change.
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Shown after the timeout", requestId: "timed-out" },
  });
  expect(sent.status()).toBe(201);
  await expect(
    page.locator(".conversation-scroll").getByText("Shown after the timeout"),
  ).toBeVisible({ timeout: 5_000 });
  expect(timedOut).toBe(true);
  await expect(page.getByText("Request timed out")).toHaveCount(0);
});

test("a first stream cancelled by hiding the app catches up once shown", async ({
  baseURL,
  page,
  request,
}) => {
  // The first stream never connects before the app is hidden.
  let connect = false,
    after: number | undefined;
  await page.route("**/api/events**", async (route) => {
    if (!connect) return; // left pending: the attempt is still connecting
    const url = new URL(route.request().url());
    if (after !== undefined && url.searchParams.has("after"))
      url.searchParams.set("after", String(after));
    await route.continue({ url: url.toString() });
  });
  await viewReads(page, request, baseURL!, "Hidden before streaming");
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Sent before the stream", requestId: "before-stream" },
  });
  expect(sent.status()).toBe(201);
  // Its events expire meanwhile: the stream that opens replays none.
  after = (await (await request.get("/api/state")).json()).cursor;
  connect = true;
  await visible(false);
  await expect(
    page.locator(".conversation-scroll").getByText("Sent before the stream"),
  ).toBeVisible({ timeout: 5_000 });
});

test("replayed progress of a finished turn never brings back a reply outside the view", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const before = (await (await request.get("/api/state")).json()).cursor;
  const turn = await runningTurn(request, baseURL!, "Old progress replayed");
  await turn.reply("Old reply text");
  await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: turn.execution.leaseToken,
      status: "succeeded",
      output: "Old reply text",
    },
  });
  // Newer messages push the reply out of the latest 100 the view holds.
  await request.post("/api/test/messages", {
    headers,
    data: { sessionId: turn.session.id, count: 101 },
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  // The stream replays from before the turn's progress, as a reconnect
  // whose catch-up snapshot already moved past it can.
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set("after", String(before));
    return route.continue({ url: url.toString() });
  });
  const lives: string[] = [];
  await page.route("**/api/sessions/*/live**", (route) => {
    lives.push(route.request().url());
    return route.continue();
  });
  await watchStream(page);
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("Note 101")).toBeVisible();
  await delivered(page, request);
  await quiet(page);
  await expect(conversation.getByText("Old reply text")).toHaveCount(0);
  expect(lives).toEqual([]);
});

test("a tab that starts hidden catches up when first shown", async ({
  baseURL,
  page,
  request,
}) => {
  // Hidden from the start: no transition to hidden ever happens.
  await page.addInitScript(() =>
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    }),
  );
  let after: number | undefined;
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    if (after !== undefined && url.searchParams.has("after"))
      url.searchParams.set("after", String(after));
    return route.continue({ url: url.toString() });
  });
  await viewReads(page, request, baseURL!, "Started hidden");
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Sent while never shown", requestId: "never-shown" },
  });
  expect(sent.status()).toBe(201);
  // Its events expire before the tab is first shown.
  after = (await (await request.get("/api/state")).json()).cursor;
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(
    page.locator(".conversation-scroll").getByText("Sent while never shown"),
  ).toBeVisible({ timeout: 5_000 });
});

test("a live answer for replayed progress never overlays a later snapshot that covers it", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const turn = await runningTurn(request, baseURL!, "Live before snapshot");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await watchStream(page);
  await page.goto("/");
  await loaded(page);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  // Away, the turn streams its reply and finishes, and newer messages push
  // that reply out of the latest 100.
  await turn.reply("Old reply text");
  await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: turn.execution.leaseToken,
      status: "succeeded",
      output: "Old reply text",
    },
  });
  await request.post("/api/test/messages", {
    headers,
    data: { sessionId: turn.session.id, count: 101 },
  });
  // Shown again: the catch-up snapshot is taken, then an unrelated event
  // moves the cursor, then the live read for the replayed progress answers,
  // and only then the snapshot.
  let liveGo!: () => void, liveDone!: () => void;
  const mayGo = new Promise<void>((done) => (liveGo = done)),
    answered = new Promise<void>((done) => (liveDone = done));
  let held = false;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || held) return route.continue();
    held = true;
    const response = await route.fetch();
    // After the replayed events' own refresh was asked for, so the event
    // reaches the app on its own and asks for the state alone.
    await delivered(page, request);
    await quiet(page);
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: turn.session.projectId,
        prompt: "Unrelated meanwhile",
        requestId: "unrelated-meanwhile",
      },
    });
    await delivered(page, request);
    liveGo();
    await Promise.race([
      answered,
      new Promise((done) => setTimeout(done, 3_000)),
    ]);
    await quiet(page);
    await route.fulfill({ response });
  });
  let lives = 0;
  await page.route("**/api/sessions/*/live**", async (route) => {
    lives++;
    await mayGo;
    const response = await route.fetch();
    await route.fulfill({ response });
    liveDone();
  });
  await visible(false);
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("Note 101")).toBeVisible();
  await quiet(page);
  expect(lives).toBe(1);
  await expect(conversation.getByText("Old reply text")).toHaveCount(0);
});

for (const order of ["newer fails first", "newer loads first"] as const)
  test(`overlapping view reads settle by what they cover: ${order}`, async ({
    baseURL,
    page,
    request,
  }) => {
    await page.clock.install();
    const view = await viewReads(page, request, baseURL!, `Overlap ${order}`);
    // A failed read, so the retry's read runs beside the stream's.
    view.answer(busy);
    await view.change();
    await expect.poll(() => view.reads.length).toBe(2);
    // The retry's read takes its snapshot now and answers late.
    let release!: () => void;
    const released = new Promise<void>((done) => (release = done));
    view.answer(async (route, read) => {
      if (read === 3) {
        const response = await route.fetch();
        await released;
        if (order === "newer loads first") return busy(route);
        return route.fulfill({ response });
      }
      if (read === 4 && order === "newer fails first") return busy(route);
      return route.continue();
    });
    await expect.poll(() => view.reads.length).toBe(3);
    // A change the held snapshot cannot show reads the view again.
    const newer = answered(page, view.path);
    await view.change();
    await expect.poll(() => view.reads.length).toBe(4);
    await newer;
    await quiet(page);
    const older = answered(page, view.path);
    release();
    await older;
    if (order === "newer fails first") {
      // The older success doesn't cover the newer failure: its retry reads.
      await expect.poll(() => view.reads.length, { timeout: 5_000 }).toBe(5);
      await expect(page.getByText("View briefly unavailable")).toHaveCount(0);
    } else {
      // The older failure, answered by the newer read, shows nothing and
      // retries nothing.
      await quiet(page);
      await page.clock.fastForward(2_500);
      await quiet(page);
      expect(view.reads.length).toBe(4);
      await expect(page.getByText("View briefly unavailable")).toHaveCount(0);
    }
  });

test("a reply merge that no longer fits reads the view only once the app is shown", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Merge fallback hidden");
  await turn.reply("Early text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Early text", { exact: true }),
  ).toBeVisible();
  // A live read is asked for and held; a full view with a longer reply
  // arrives meanwhile, so the live part no longer fits it.
  let liveAsked!: () => void;
  const asking = new Promise<void>((done) => (liveAsked = done));
  let releaseLive!: () => void;
  const liveHeld = new Promise<void>((done) => (releaseLive = done));
  let liveAnswered!: () => void;
  const liveRead = new Promise<void>((done) => (liveAnswered = done));
  let holdLive = true;
  await page.route(
    `**/api/sessions/${turn.session.id}/live**`,
    async (route) => {
      if (!holdLive) return route.continue();
      holdLive = false;
      liveAsked();
      await liveHeld;
      const response = await route.fetch();
      await route.fulfill({ response });
      liveAnswered();
    },
  );
  const views: number[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname === `/api/sessions/${turn.session.id}`
    )
      views.push(Date.now());
  });
  await turn.reply("Early text, and more");
  await asking;
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await expect(
    conversation.getByText("Early text, and more", { exact: true }),
  ).toBeVisible();
  expect(views.length).toBe(1);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await turn.reply("Early text, and more, and the hidden part");
  await visible(true);
  releaseLive();
  await liveRead;
  await quiet(page);
  expect(views.length).toBe(1);
  await visible(false);
  await expect(
    conversation.getByText("Early text, and more, and the hidden part"),
  ).toBeVisible();
  // Showing it reads the view (the reopened stream also catches up).
  expect(views.length).toBeGreaterThan(1);
});

test("a session read again for a change announced during its read waits while hidden", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Invalidated then hidden",
        requestId: "invalidated-then-hidden",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const worker = { Authorization: "Bearer browser-worker" };
  await watchStream(page);
  await page.goto("/");
  await loaded(page);
  const reads: number[] = [];
  let completed = false;
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    reads.push(Date.now());
    if (reads.length > 1) return route.continue();
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${execution.id}/complete`, {
      headers: worker,
      data: {
        leaseToken: execution.leaseToken,
        status: "succeeded",
        output: "Read in the foreground",
      },
    });
    completed = true;
    await released;
    await route.fulfill({ response });
  });
  const link = page.getByRole("button", {
    name: "Invalidated then hidden",
    exact: true,
  });
  await link.hover();
  await expect.poll(() => completed).toBe(true);
  expect(reads.length).toBe(1);
  await delivered(page, request);
  await quiet(page);
  await link.click();
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  const read = answered(page, `/api/sessions/${session.id}`);
  release();
  await read;
  await quiet(page);
  expect(reads.length).toBe(1);
  await visible(false);
  await expect(
    page.locator(".conversation-scroll").getByText("Read in the foreground"),
  ).toBeVisible();
});

test("a refresh of the session left behind never answers one due for the session opened", async ({
  baseURL,
  page,
  request,
}) => {
  const a = await runningTurn(request, baseURL!, "Left behind A");
  await a.reply("A text");
  const b = await runningTurn(request, baseURL!, "Opened B");
  await b.reply("B before");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    a.session.id,
  );
  await watchStream(page);
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("A text")).toBeVisible();
  // A refresh of A waits before it reaches the server.
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let held = 0;
  await page.route(`**/api/sessions/${a.session.id}`, async (route) => {
    if (route.request().method() === "GET" && held++ === 0) await released;
    await route.continue();
  });
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: a.session.id, type: "session.updated" },
  });
  await expect.poll(() => held).toBe(1);
  await page.getByRole("button", { name: "Opened B", exact: true }).click();
  await expect(conversation.getByText("B before")).toBeVisible();
  // B changes; A's snapshot, read after that, covers a later cursor.
  await request.post(`/api/worker/executions/${b.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: b.execution.leaseToken,
      status: "succeeded",
      output: "B after",
    },
  });
  await delivered(page, request);
  await quiet(page);
  release();
  await expect(
    conversation.getByText("B after", { exact: true }),
  ).toBeVisible();
});

test("a hover just before the app is hidden prefetches nothing", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Hovered then hidden");
  await page.goto("/");
  await loaded(page);
  const reads: string[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname === `/api/sessions/${turn.session.id}`
    )
      reads.push(r.url());
  });
  await page
    .getByRole("button", { name: "Hovered then hidden", exact: true })
    .hover();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  // Past the 120 ms a hover waits before it reads.
  await quiet(page, 200);
  expect(reads).toEqual([]);
});

test("progress announced while hidden mid-read waits for the foreground", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Hidden progress");
  await turn.reply("First");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await watchStream(page);
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("First", { exact: true })).toBeVisible();
  // One progress read is held; more progress queues behind it.
  const lives: string[] = [];
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  await page.route(
    `**/api/sessions/${turn.session.id}/live**`,
    async (route) => {
      lives.push(route.request().url());
      if (lives.length === 1) await released;
      await route.continue();
    },
  );
  await turn.reply("First, second");
  await expect.poll(() => lives.length).toBe(1);
  await turn.reply("First, second, third");
  await delivered(page, request);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  const read = answered(page, `/api/sessions/${turn.session.id}/live`);
  release();
  await read;
  await quiet(page);
  // The queued read waits while the app is hidden.
  expect(lives.length).toBe(1);
  await visible(false);
  await expect(
    conversation.getByText("First, second, third", { exact: true }),
  ).toBeVisible();
});

test("showing the app after one missed session update reads each snapshot once", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Foreground catch-up");
  await turn.reply("Before hiding");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await watchStream(page);
  await page.goto("/");
  await expect(
    page.locator(".conversation-scroll").getByText("Before hiding"),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  await quiet(page);
  const reads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (
      r.method() === "GET" &&
      (path === "/api/state" || path === `/api/sessions/${turn.session.id}`)
    )
      reads.push(path);
  });
  const state = answered(page, "/api/state"),
    view = answered(page, `/api/sessions/${turn.session.id}`);
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await visible(false);
  await Promise.all([state, view]);
  // The missed update, replayed, is one those snapshots cover.
  await delivered(page, request);
  await quiet(page);
  expect(reads.sort()).toEqual(
    ["/api/state", `/api/sessions/${turn.session.id}`].sort(),
  );
});

test("a session open in another tab shows it paused after its project is archived and restored", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Archived meanwhile" },
    })
  ).json();
  await request.post("/api/test/worker-status", {
    headers,
    data: { status: "draining" },
  });
  try {
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          prompt: "Queued while archived",
          requestId: "queued-while-archived",
        },
      })
    ).json();
    await page.addInitScript(
      (id) => localStorage.setItem("selected-session", id),
      session.id,
    );
    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "Stop", exact: true }),
    ).toBeVisible();
    // Another tab archives the project and restores it.
    await request.post(`/api/projects/${project.id}/archive`, { headers });
    await request.delete(`/api/projects/${project.id}/archive`, { headers });
    await expect(
      page.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
  } finally {
    await request.post("/api/test/worker-status", {
      headers,
      data: { status: null },
    });
  }
});

test("stalled reads are abandoned at their deadline and read again", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Stalled reads");
  await turn.reply("Before the stall");
  await page.clock.install();
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Before the stall", { exact: true }),
  ).toBeVisible();
  // The next progress read never answers.
  let stalled = 0;
  await page.route(`**/api/sessions/${turn.session.id}/live**`, (route) =>
    stalled++ === 0 ? new Promise(() => {}) : route.continue(),
  );
  await turn.reply("Before the stall, and after it");
  await expect.poll(() => stalled).toBe(1);
  await page.clock.fastForward("00:32");
  await expect(
    conversation.getByText("Before the stall, and after it"),
  ).toBeVisible();
  // A full view that never answers does not hold later refreshes.
  let views = 0;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) =>
    route.request().method() === "GET" && views++ === 0
      ? new Promise(() => {})
      : route.continue(),
  );
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await expect.poll(() => views).toBe(1);
  await page.clock.fastForward("00:32");
  await page.clock.fastForward("00:02");
  await expect.poll(() => views).toBeGreaterThan(1);
});

test("a refresh that failed just before the app was hidden waits for the foreground", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Hidden retries");
  await turn.reply("Visible text");
  await page.clock.install();
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  await expect(
    page.locator(".conversation-scroll").getByText("Visible text"),
  ).toBeVisible();
  const reads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (
      r.method() === "GET" &&
      path.startsWith("/api/") &&
      path !== "/api/events"
    )
      reads.push(path);
  });
  let failing = true;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) =>
    route.request().method() === "GET" && failing
      ? route.fulfill({ status: 502, body: "" })
      : route.continue(),
  );
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  const before = reads.length;
  await page.clock.fastForward("02:00");
  await quiet(page);
  // Only the wait's own request.
  expect(reads.slice(before)).toEqual(["/api/health"]);
  failing = false;
  await visible(false);
  await expect
    .poll(() => reads.slice(before))
    .toContain(`/api/sessions/${turn.session.id}`);
});

test("a late live answer never undoes the completed turn the view already shows", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! },
    worker = { Authorization: "Bearer browser-worker" };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Late live answer",
        requestId: "late-live-answer",
      },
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
      headers: worker,
      data: {
        leaseToken: execution.leaseToken,
        progress: "Writing",
        reply: text,
      },
    });
  await reply("Still streaming");
  await page.goto("/");
  await page
    .getByRole("button", { name: "Late live answer", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Still streaming", { exact: true }),
  ).toBeVisible();
  await expect(conversation.locator(".streaming-dot")).toHaveCount(1);
  // The next live answer is taken now but arrives only after the turn ends.
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let held!: () => void;
  const holding = new Promise<void>((done) => (held = done));
  await page.route(
    (url) => url.pathname === `/api/sessions/${session.id}/live`,
    async (route) => {
      const response = await route.fetch();
      held();
      await released;
      await route.fulfill({ response });
    },
  );
  // Progress without new text: the finished reply will equal what streamed,
  // so only the answer's age can tell it is out of date.
  await reply("Still streaming");
  await holding;
  await request.post(`/api/worker/executions/${execution.id}/complete`, {
    headers: worker,
    data: {
      leaseToken: execution.leaseToken,
      status: "succeeded",
      output: "Still streaming",
    },
  });
  await expect(conversation.locator(".streaming-dot")).toHaveCount(0);
  await expect(page.locator(".agent-progress")).toHaveCount(0);
  const late = answered(page, `/api/sessions/${session.id}/live`);
  release();
  await late;
  await quiet(page);
  await expect(
    conversation.getByText("Still streaming", { exact: true }),
  ).toBeVisible();
  await expect(conversation.locator(".streaming-dot")).toHaveCount(0);
  await expect(page.locator(".agent-progress")).toHaveCount(0);
});
