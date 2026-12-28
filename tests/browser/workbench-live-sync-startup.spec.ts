import { test, expect } from "./fixtures.ts";
import { loaded, quiet } from "./workbench-helpers.ts";
import {
  answered,
  delivered,
  runningTurn,
  streaming,
  watchStream,
} from "./workbench-live-sync-helpers.ts";

test("returning to a session shows it while its view reloads", async ({
  page,
}) => {
  await page.goto("/");
  const garden = page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first();
  const writing = page
    .getByRole("button", { name: "Think through a writing tool", exact: true })
    .first();
  const heading = page.locator(".session-header h1");
  // Pausing on a session loads its view before the click.
  const sessionView = /\/api\/sessions\/[^/?]+$/;
  const prefetched = page.waitForResponse((r) => sessionView.test(r.url()));
  await garden.hover();
  await prefetched;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(sessionView, async (route) => {
    await held;
    await route.continue();
  });
  await garden.click();
  await expect(heading).toHaveText("Explore a better garden planner");
  await writing.click();
  await expect(page.getByText("Opening session…")).toBeVisible();
  await garden.click();
  await expect(heading).toHaveText("Explore a better garden planner");
  release();
  await writing.click();
  await expect(heading).toHaveText("Think through a writing tool");
});

test("a missing remembered session returns to the overview and clears the stale selection", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(() => {
    localStorage.setItem("selected-session", "missing-session");
    localStorage.setItem(
      "recent-sessions",
      JSON.stringify(["missing-session", "another-session"]),
    );
    localStorage.setItem(
      "session:missing-session",
      JSON.stringify({ draft: "Keep this draft" }),
    );
  });
  const missingRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/sessions/missing-session"))
      missingRequests.push(request.url());
  });
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Workbench", level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("Opening session…")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem("selected-session")),
  ).toBeNull();
  expect(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem("recent-sessions")!),
    ),
  ).toEqual(["another-session"]);
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem("session:missing-session")!).draft,
    ),
  ).toBe("Keep this draft");
  const previousRequests = missingRequests.length;
  expect(previousRequests).toBeGreaterThan(0);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Workbench", level: 1 }),
  ).toBeVisible();
  expect(missingRequests).toHaveLength(previousRequests);
});

test("a late missing-session response does not close a newly selected session", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("selected-session", "missing-session"),
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/sessions/missing-session", async (route) => {
    await held;
    await route.fulfill({ status: 404, json: { error: "Session not found" } });
  });
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const heading = page.locator(".session-header h1");
  await expect(heading).toHaveText("Explore a better garden planner");
  const missing = page.waitForResponse((response) =>
    response.url().endsWith("/api/sessions/missing-session"),
  );
  release();
  await missing;
  await expect(heading).toHaveText("Explore a better garden planner");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a temporary restored-session failure preserves its selection and draft", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const garden = state.sessions.find(
    (session: { title: string }) =>
      session.title === "Explore a better garden planner",
  );
  await page.addInitScript((id) => {
    localStorage.setItem("selected-session", id);
    localStorage.setItem(
      `session:${id}`,
      JSON.stringify({ draft: "Continue after reconnecting" }),
    );
  }, garden.id);
  await page.route(`**/api/sessions/${garden.id}`, (route) =>
    route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("alert")).toHaveText("Temporarily unavailable");
  expect(
    await page.evaluate(() => localStorage.getItem("selected-session")),
  ).toBe(garden.id);
  await page.unroute(`**/api/sessions/${garden.id}`);
  await page.reload();
  await expect(page.locator(".session-header h1")).toHaveText(
    "Explore a better garden planner",
  );
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
    "Continue after reconnecting",
  );
});

test("a restored session waits for the workspace state before opening", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const garden = state.sessions.find(
    (s: { title: string }) => s.title === "Explore a better garden planner",
  );
  await page.addInitScript((id) => {
    localStorage.setItem("selected-session", id);
  }, garden.id);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/state", async (route) => {
    await held;
    await route.continue();
  });
  const viewed = page.waitForResponse((r) =>
    r.url().endsWith(`/api/sessions/${garden.id}`),
  );
  await page.goto("/");
  await viewed;
  await expect(page.getByText("Opening session…")).toBeVisible();
  release();
  await expect(page.locator(".session-header h1")).toHaveText(
    "Explore a better garden planner",
  );
  expect(errors).toEqual([]);
});

test("a failed load at startup or after an event is retried until it succeeds", async ({
  page,
  request,
  baseURL,
}) => {
  const state = await (await request.get("/api/state")).json();
  const session = state.sessions[0];
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  // The first state the workbench answers with is a restarting proxy's.
  let failState = true;
  await page.route("**/api/state", (route) => {
    if (!failState) return route.continue();
    failState = false;
    return route.fulfill({ status: 502, body: "" });
  });
  await page.goto("/");
  await loaded(page);
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  // The banner the failed read put up goes once its retry succeeds.
  await expect(page.locator(".error-banner")).toHaveCount(0);
  // An event for the open session asks for its view, which fails once.
  const views: number[] = [];
  let failView = true;
  await page.route(`**/api/sessions/${session.id}`, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    views.push(failView ? 502 : 200);
    if (!failView) return route.continue();
    failView = false;
    return route.fulfill({ status: 502, body: "" });
  });
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: session.id, type: "session.updated" },
  });
  await expect.poll(() => views).toEqual([502, 200]);
});

test("an open session reloads nothing while its event stream stays quiet", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    state.sessions[0].id,
  );
  await page.clock.install();
  await page.goto("/");
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const reloads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (
      r.method() === "GET" &&
      (path === "/api/state" || /^\/api\/sessions\/[^/]+$/.test(path))
    )
      reloads.push(path);
  });
  // The old fallback reloaded the state and the open view every 20 seconds.
  await page.clock.fastForward("00:40");
  await quiet(page);
  expect(reloads).toEqual([]);
});

test("progress saved between the opening view and state reaches the conversation", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Startup interleaving");
  await turn.reply("Opening words");
  // The views are read first; the reply grows before the state is read.
  let changed!: () => void;
  const saved = new Promise<void>((done) => (changed = done));
  let early = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !early) return route.continue();
    const response = await route.fetch();
    if (early) {
      early = false;
      await turn.reply("Opening words, and what followed");
      changed();
    }
    await route.fulfill({ response });
  });
  await page.route("**/api/state", async (route) => {
    await saved;
    await route.continue();
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Opening words, and what followed"),
  ).toBeVisible();
});

test("while the event stream cannot connect, the open conversation still catches up", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Stream outage");
  await turn.reply("Before the outage");
  await page.route("**/api/events**", (route) =>
    route.fulfill({ status: 503, body: "" }),
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Before the outage", { exact: true }),
  ).toBeVisible();
  await turn.reply("Before the outage, and during it");
  await expect(
    conversation.getByText("Before the outage, and during it"),
  ).toBeVisible({ timeout: 15_000 });
});

test("opening a session whose first read fails retries it, and shows progress saved while it loaded", async ({
  baseURL,
  page,
  request,
}) => {
  const failing = await runningTurn(request, baseURL!, "First read fails");
  await failing.reply("Shown after a retry");
  const later = await runningTurn(request, baseURL!, "Progress while opening");
  await later.reply("Opening text");
  await watchStream(page);
  await page.goto("/");
  await loaded(page);
  const conversation = page.locator(".conversation-scroll");
  let failures = 1;
  await page.route(`**/api/sessions/${failing.session.id}`, (route) =>
    route.request().method() === "GET" && failures-- > 0
      ? route.fulfill({ status: 502, body: "" })
      : route.continue(),
  );
  await page
    .getByRole("button", { name: "First read fails", exact: true })
    .click();
  await expect(conversation.getByText("Shown after a retry")).toBeVisible();
  // The view is read, then the reply grows and its event arrives before the
  // view does.
  let early = true;
  await page.route(`**/api/sessions/${later.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !early) return route.continue();
    early = false;
    const response = await route.fetch();
    await later.reply("Opening text, and progress meanwhile");
    await delivered(page, request);
    await route.fulfill({ response });
  });
  await page
    .getByRole("button", { name: "Progress while opening", exact: true })
    .click();
  await expect(
    conversation.getByText("Opening text, and progress meanwhile"),
  ).toBeVisible();
});

test("opening a session whose first read is a server error retries it", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Server error opening");
  await turn.reply("Shown after the error");
  await page.goto("/");
  await loaded(page);
  let failures = 1;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) =>
    route.request().method() === "GET" && failures-- > 0
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Database is busy" }),
        })
      : route.continue(),
  );
  await page
    .getByRole("button", { name: "Server error opening", exact: true })
    .click();
  // No navigation and no event: the retry alone opens it, and the error
  // shown meanwhile goes.
  await expect(
    page.locator(".conversation-scroll").getByText("Shown after the error"),
  ).toBeVisible();
  await expect(page.getByText("Database is busy")).toHaveCount(0);
});

test("opening a session whose first reads are unreadable or empty 200 answers retries them", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Gateway page opening");
  await turn.reply("Shown after the gateway page");
  await page.goto("/");
  await loaded(page);
  // A gateway's page, then an empty body, both answered with 200.
  const answers = [
    { contentType: "text/html", body: "<html>Gateway</html>" },
    { contentType: "application/json", body: "" },
  ];
  let reads = 0;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const answer = answers[reads++];
    return answer
      ? route.fulfill({ status: 200, ...answer })
      : route.continue();
  });
  await page
    .getByRole("button", { name: "Gateway page opening", exact: true })
    .click();
  // The stream stays healthy and says nothing of this session: the retry
  // alone opens it, and the error shown meanwhile goes.
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Shown after the gateway page"),
  ).toBeVisible({ timeout: 10_000 });
  expect(reads).toBe(3);
  await expect(page.getByText(/unreadable answer/)).toHaveCount(0);
});

test("a turn completing while a hover prefetch loads still shows its final reply when opened", async ({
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
        prompt: "Completes during prefetch",
        requestId: "completes-during-prefetch",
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
  await request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
    headers: worker,
    data: {
      leaseToken: execution.leaseToken,
      progress: "Writing",
      reply: "Still writing",
    },
  });
  await watchStream(page);
  await page.goto("/");
  await loaded(page);
  // The prefetch's snapshot is taken, then the turn completes before it
  // arrives and before the owner opens the session.
  let held = true,
    completed = false;
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !held) return route.continue();
    held = false;
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${execution.id}/complete`, {
      headers: worker,
      data: {
        leaseToken: execution.leaseToken,
        status: "succeeded",
        output: "The final reply",
      },
    });
    completed = true;
    await released;
    await route.fulfill({ response });
  });
  const link = page.getByRole("button", {
    name: "Completes during prefetch",
    exact: true,
  });
  await link.hover();
  await expect.poll(() => completed).toBe(true);
  // The completion's event reaches the page while the prefetch still waits.
  await delivered(page, request);
  await quiet(page);
  await link.click();
  release();
  await expect(
    page.locator(".conversation-scroll").getByText("The final reply"),
  ).toBeVisible();
});

test("progress saved before the first stream opens reaches the conversation after a failed startup state", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Startup partial failure");
  await turn.reply("Opening text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  // The view's snapshot is taken; then progress is saved, and the state
  // answers with a restarting proxy's 502 before the stream opens.
  let viewTaken!: () => void;
  const taken = new Promise<void>((done) => (viewTaken = done));
  let firstView = true,
    firstState = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !firstView)
      return route.continue();
    firstView = false;
    const response = await route.fetch();
    viewTaken();
    await route.fulfill({ response });
  });
  await page.route("**/api/state", async (route) => {
    if (!firstState) return route.continue();
    firstState = false;
    await taken;
    await turn.reply("Opening text, and progress before the stream");
    await route.fulfill({ status: 502, body: "" });
  });
  await page.goto("/");
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Opening text, and progress before the stream"),
  ).toBeVisible();
});

test("progress saved after a session opened during the startup read reaches its conversation", async ({
  baseURL,
  page,
  request,
}) => {
  const first = await runningTurn(request, baseURL!, "Startup first session");
  await first.reply("First text");
  const second = await runningTurn(request, baseURL!, "Startup second session");
  await second.reply("Second text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    first.session.id,
  );
  // The first session's startup view answers only after the owner opened
  // the second, whose progress is saved after its view's snapshot and
  // before the first event stream opens.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let holdFirst = true,
    holdSecond = true;
  await page.route(`**/api/sessions/${first.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdFirst)
      return route.continue();
    holdFirst = false;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.route(`**/api/sessions/${second.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdSecond)
      return route.continue();
    holdSecond = false;
    const response = await route.fetch();
    await second.reply("Second text, and progress before the stream");
    await route.fulfill({ response });
  });
  let streams = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/events") streams++;
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Startup second session", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Second text", { exact: true }),
  ).toBeVisible();
  expect(streams).toBe(0);
  release();
  await expect(
    conversation.getByText("Second text, and progress before the stream"),
  ).toBeVisible();
});

test("a session reached with Back from the overview during the startup read shows its completed turn", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Back during startup");
  await turn.reply("Before completion");
  await page.goto("/");
  await loaded(page);
  // History: the session, then the overview, which the reload opens on.
  await page.evaluate((id) => {
    history.replaceState({ place: { session: id } }, "");
    history.pushState({ place: {} }, "");
  }, turn.session.id);
  // The session's view is taken before its turn completes; the startup
  // state, held until then, is taken after.
  let viewed!: () => void;
  const answered = new Promise<void>((done) => (viewed = done));
  let holdState = true,
    holdView = true;
  await page.route("**/api/state", async (route) => {
    if (!holdState) return route.continue();
    holdState = false;
    await answered;
    await route.continue();
  });
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdView)
      return route.continue();
    holdView = false;
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: turn.execution.leaseToken,
        status: "succeeded",
        output: "Completed while the state loaded",
      },
    });
    await route.fulfill({ response });
    viewed();
  });
  await page.reload();
  await page.waitForFunction(() => history.state?.place);
  await page.goBack();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Completed while the state loaded"),
  ).toBeVisible();
});

test("a session opened again while the first stream waits for another's read shows its completed turn", async ({
  baseURL,
  page,
  request,
}) => {
  const start = await runningTurn(request, baseURL!, "Moves first");
  const middle = await runningTurn(request, baseURL!, "Moves middle");
  const last = await runningTurn(request, baseURL!, "Moves last");
  await last.reply("Before completion");
  await page.goto("/");
  await loaded(page);
  // History: last, middle, then the session the reload opens.
  await page.evaluate(
    (ids) => {
      history.replaceState({ place: { session: ids[0] } }, "");
      history.pushState({ place: { session: ids[1] } }, "");
      history.pushState({ place: { session: ids[2] } }, "");
      localStorage.setItem("selected-session", ids[2]);
    },
    [last.session.id, middle.session.id, start.session.id],
  );
  const signal = () => {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => (done = resolve));
    return { promise, done };
  };
  const state = signal(),
    middleAsked = signal(),
    middleHeld = signal(),
    lastTaken = signal(),
    lastHeld = signal();
  let holdState = true,
    holdMiddle = true,
    holdLast = true;
  await page.route("**/api/state", async (route) => {
    if (!holdState) return route.continue();
    holdState = false;
    await state.promise;
    await route.continue();
  });
  await page.route(`**/api/sessions/${middle.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdMiddle)
      return route.continue();
    holdMiddle = false;
    middleAsked.done();
    await middleHeld.promise;
    await route.continue();
  });
  // The last session's read is taken before its turn completes and answers
  // only after the first stream would have opened.
  await page.route(`**/api/sessions/${last.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdLast)
      return route.continue();
    holdLast = false;
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${last.execution.id}/complete`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: last.execution.leaseToken,
        status: "succeeded",
        output: "Completed between the snapshots",
      },
    });
    lastTaken.done();
    await lastHeld.promise;
    await route.fulfill({ response });
  });
  await page.reload();
  await page.waitForFunction(() => history.state?.place);
  await page.goBack();
  await middleAsked.promise;
  await page.goBack();
  await lastTaken.promise;
  // Back on the middle session, whose read the stream's start waits for.
  await page.goForward();
  state.done();
  await loaded(page);
  await quiet(page);
  // Then on the last again, sharing its older read still in flight.
  await page.goBack();
  const middleRead = answered(page, `/api/sessions/${middle.session.id}`);
  middleHeld.done();
  await middleRead;
  await quiet(page);
  lastHeld.done();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Completed between the snapshots"),
  ).toBeVisible();
});

test("a first stream from a restarted application reads the state again, and only then", async ({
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
        prompt: "Current title",
        requestId: "restart-between-state-and-stream",
      },
    })
  ).json();
  let reads = 0;
  // The first state comes from the process before a restart, which showed
  // something since changed with no event to replay.
  await page.route("**/api/state", async (route) => {
    if (reads++) return route.continue();
    const response = await route.fetch(),
      body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: "previous-process",
        sessions: body.sessions.map((s: { id: string }) =>
          s.id === session.id ? { ...s, title: "Stale title" } : s,
        ),
      },
    });
  });
  await watchStream(page);
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Current title", exact: true }),
  ).toBeVisible();
  expect(reads).toBe(2);
  // A stream from the same process as the state reads nothing more.
  reads = 1;
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Current title", exact: true }),
  ).toBeVisible();
  await streaming(page);
  await quiet(page);
  expect(reads).toBe(2);
});

test("a session opened from a prefetch while the first stream failed shows progress saved meanwhile", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Prefetch while failing");
  await turn.reply("Old reply");
  const signal = () => {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => (done = resolve));
    return { promise, done };
  };
  const streamAsked = signal(),
    streamFails = signal(),
    prefetched = signal(),
    prefetchHeld = signal();
  let streams = 0;
  await page.route("**/api/events**", async (route) => {
    if (streams++) return route.continue();
    streamAsked.done();
    await streamFails.promise;
    await route.fulfill({ status: 502, body: "" });
  });
  let holdView = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdView)
      return route.continue();
    holdView = false;
    const response = await route.fetch();
    prefetched.done();
    await prefetchHeld.promise;
    await route.fulfill({ response });
  });
  await page.goto("/");
  await loaded(page);
  await streamAsked.promise;
  const link = page.getByRole("button", {
    name: "Prefetch while failing",
    exact: true,
  });
  // The prefetch's snapshot predates the progress; the failed first
  // connection's own read of the state comes after it.
  await link.hover();
  await prefetched.promise;
  await turn.reply("Old reply, and progress saved meanwhile");
  const stateRead = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/state",
  );
  streamFails.done();
  await stateRead;
  await link.click();
  prefetchHeld.done();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Old reply", { exact: true }),
  ).toBeVisible();
  // Opening it reads it again, or the next connection catches up.
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Old reply, and progress saved meanwhile"),
  ).toBeVisible({ timeout: 10_000 });
});

test("a session opened from a prefetch after the first stream recovered shows progress saved meanwhile", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Prefetch after recovery");
  await turn.reply("Old reply");
  const signal = () => {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => (done = resolve));
    return { promise, done };
  };
  const streamAsked = signal(),
    streamFails = signal(),
    reopened = signal(),
    prefetched = signal(),
    prefetchHeld = signal();
  let streams = 0;
  await page.route("**/api/events**", async (route) => {
    const n = streams++;
    if (n === 0) {
      streamAsked.done();
      await streamFails.promise;
      return route.fulfill({ status: 502, body: "" });
    }
    if (n === 1) reopened.done();
    return route.continue();
  });
  let holdView = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdView)
      return route.continue();
    holdView = false;
    const response = await route.fetch();
    prefetched.done();
    await prefetchHeld.promise;
    await route.fulfill({ response });
  });
  await page.goto("/");
  await loaded(page);
  await streamAsked.promise;
  const link = page.getByRole("button", {
    name: "Prefetch after recovery",
    exact: true,
  });
  await link.hover();
  await prefetched.promise;
  await page.mouse.move(0, 0);
  await turn.reply("Old reply, and progress saved meanwhile");
  streamFails.done();
  // The next connection opens and catches up while the overview shows.
  await reopened.promise;
  await answered(page, "/api/state");
  await quiet(page);
  // Opening the session reuses the prefetch still under way.
  await link.click();
  prefetchHeld.done();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Old reply, and progress saved meanwhile"),
  ).toBeVisible();
});

test("a remembered session reads its view once at startup, and once per retry after an outage", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "One view loader");
  await turn.reply("Shown once loaded");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  const views: number[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname === `/api/sessions/${turn.session.id}`
    )
      views.push(Date.now());
  });
  const conversation = page.locator(".conversation-scroll");
  // Healthy: startup and opening the session share one read.
  await watchStream(page);
  await page.clock.install();
  await page.goto("/");
  await expect(conversation.getByText("Shown once loaded")).toBeVisible();
  await streaming(page);
  await page.clock.fastForward(1_500);
  await quiet(page);
  expect(views.length).toBe(1);
  // A short outage: the first state and view reads both fail.
  views.length = 0;
  let outage = true;
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (
      outage &&
      (path === "/api/state" || path === `/api/sessions/${turn.session.id}`)
    )
      return route.fulfill({ status: 502, body: "" });
    return route.continue();
  });
  await page.reload();
  await expect.poll(() => views.length).toBe(1);
  outage = false;
  await expect(conversation.getByText("Shown once loaded")).toBeVisible();
  await streaming(page);
  await page.clock.fastForward(2_500);
  await quiet(page);
  // One read that failed, and one retry: not one per loop.
  expect(views.length).toBe(2);
});

test("a view read under way before a stream gap never answers the catch-up", async ({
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
        prompt: "Read across a gap",
        requestId: "read-across-gap",
      },
    })
  ).json();
  await page.goto("/");
  await loaded(page);
  // A hover prefetch takes its snapshot now and answers only later.
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let reads = 0;
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    if (++reads > 1) return route.continue();
    const response = await route.fetch();
    await released;
    await route.fulfill({ response });
  });
  const link = page.getByRole("button", {
    name: "Read across a gap",
    exact: true,
  });
  await link.hover();
  await expect.poll(() => reads).toBe(1);
  await link.click();
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  // Hidden, the app keeps no stream; the session changes meanwhile, and its
  // events expire before it comes back, so the reopened stream replays none.
  await visible(true);
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Sent across the gap", requestId: "across-gap" },
  });
  expect(sent.status()).toBe(201);
  const { cursor } = await (await request.get("/api/state")).json();
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("after"))
      url.searchParams.set("after", String(cursor));
    return route.continue({ url: url.toString() });
  });
  await visible(false);
  // The catch-up reads the view again rather than waiting for the older read.
  await expect.poll(() => reads).toBe(2);
  release();
  await expect(
    page.locator(".conversation-scroll").getByText("Sent across the gap"),
  ).toBeVisible({ timeout: 5_000 });
});
