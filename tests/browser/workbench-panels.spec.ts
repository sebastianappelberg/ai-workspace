import { test, expect } from "./fixtures.ts";
import type { APIRequestContext, Page } from "@playwright/test";
import { quiet } from "./workbench-helpers.ts";

test("terminal keeps the bottom prompt visible and accepts pasted input after resizing", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Terminal sizing" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Check terminal sizing",
        mode: "build",
        requestId: "terminal-sizing",
      },
    })
  ).json();
  let rows = 0;
  const inputs: string[] = [];
  await page.routeWebSocket(
    `**/api/sessions/${session.id}/terminal`,
    (socket) => {
      socket.onMessage((data) => {
        const message = JSON.parse(String(data));
        if (message.rows) {
          rows = message.rows;
          socket.send(
            "\x1b[2J\x1b[H" +
              Array.from(
                { length: rows - 1 },
                (_, i) => `Output line ${i + 1}`,
              ).join("\r\n") +
              "\r\n$ ",
          );
        }
        if (message.input) {
          inputs.push(message.input);
          socket.send(message.input);
        }
      });
    },
  );
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await page
    .getByRole("button", { name: "Take manual control", exact: true })
    .click();
  const controlled = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(controlled.environment.status).toBe("ready");
  const screen = page.locator(".shell .xterm-screen");
  await expect(screen).toBeVisible();
  const visible = async () => {
    await expect.poll(() => rows).toBeGreaterThan(1);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const shell = document
            .querySelector(".shell")!
            .getBoundingClientRect();
          const screen = document
            .querySelector(".shell .xterm-screen")!
            .getBoundingClientRect();
          return (
            screen.bottom <= shell.bottom - 14 && screen.bottom <= innerHeight
          );
        }),
      )
      .toBe(true);
  };
  await visible();
  await page.setViewportSize({ width: 1100, height: 420 });
  await visible();
  await page.setViewportSize({ width: 390, height: 600 });
  await page
    .locator(".mobile-tabs")
    .getByRole("tab", { name: "Terminal", exact: true })
    .click();
  await visible();
  await screen.click();
  const paste = "echo terminal-paste-check";
  await page
    .locator(".shell .xterm-helper-textarea")
    .evaluate((element, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, paste);
  await expect.poll(() => inputs.join("")).toContain(paste);
  await visible();
  // An environment with a rebuild command has not been prepared yet. Owner
  // control must still be releasable after inspecting or repairing its shell.
  const current = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  const configured = {
    ...current.environment.definition,
    refresh: "npm run build",
  };
  const configuration = await request.patch(
    `/api/sessions/${session.id}/environment`,
    {
      headers,
      data: { definition: configured },
    },
  );
  expect(configuration.ok()).toBe(true);
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await page
    .getByRole("button", { name: "Release control", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Take manual control", exact: true }),
  ).toBeVisible();
  const released = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(released.session.writer).toBeNull();
  expect(released.environment.status).not.toBe("ready");
});

test("terminal shows why a shell is unavailable and retries only failures that can pass", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Terminal reasons" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Check terminal reasons",
        mode: "build",
        requestId: "terminal-reasons",
      },
    })
  ).json();
  let connections = 0;
  await page.routeWebSocket(
    `**/api/sessions/${session.id}/terminal`,
    (socket) => {
      connections++;
      if (connections === 1)
        socket.close({ code: 4500, reason: "The shell exited (code 1)" });
      else
        socket.close({
          code: 4403,
          reason: "Disable the read-only lock to use the terminal",
        });
    },
  );
  // Time runs normally until the test jumps it past any retry.
  await page.clock.install();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await page
    .getByRole("button", { name: "Take manual control", exact: true })
    .click();
  const rows = page.locator(".shell .xterm-rows");
  await expect(rows).toContainText(
    "The shell exited (code 1). Reconnecting to shell…",
  );
  await expect(rows).toContainText(
    "Shell unavailable: Disable the read-only lock to use the terminal.",
  );
  // Retries back off to at most 15 seconds; a scheduled one would fire now and
  // reach the route within moments.
  await page.clock.fastForward(30_000);
  await quiet(page);
  expect(connections).toBe(2);
});

test("separate-origin embedded preview supports interaction and authenticated WebSockets", async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Interactive preview session",
        mode: "build",
        requestId: "interactive-preview-session",
      },
    })
  ).json();
  await page.goto("/");
  await page
    .getByRole("button", {
      name: session.title,
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  await page
    .getByRole("button", { name: "Start environment", exact: true })
    .click();
  const frame = page.frameLocator("iframe");
  await expect(
    frame.getByRole("heading", { name: "Interactive preview" }),
  ).toBeVisible();
  await expect(frame.locator("#socket")).toHaveText(
    "Preview WebSocket connected",
  );
  await frame.getByRole("button", { name: "Add note" }).click();
  await expect(frame.locator("#notes")).toHaveText("1");
  const host = new URL(
    (await page.locator("iframe").getAttribute("src")) as string,
  ).origin;
  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  expect((await anonymousPage.goto(host))!.status()).toBe(403);
  await anonymous.close();
});

test("manual editor creates checkpoints and retains an unsaved file draft", async ({
  page,
  request,
  baseURL,
}) => {
  const state = await (await request.get("/api/state")).json();
  const session = state.sessions.find(
    (s: any) => s.title === "Explore a better garden planner",
  );
  const prepared = await request.post(
    `/api/sessions/${session.id}/environment/prepare`,
    { headers: { origin: baseURL! } },
  );
  expect(prepared.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Release", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Find a file", { exact: true }).fill("readme");
  await page.getByRole("option", { name: "README.md", exact: true }).click();
  await expect(page.getByLabel("Find a file", { exact: true })).toHaveValue(
    "README.md",
  );
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Garden");
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" An owner edit");
  await page.getByRole("button", { name: "Save file" }).click();
  await expect(page.getByText("Saved · README.md")).toBeVisible();
  await page.getByRole("button", { name: "Release", exact: true }).click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByText(/Code checkpoints/).click();
  await expect(page.getByText("Before manual editing")).toBeVisible();
  // The checkpoint after editing is named by the change it commits.
  await expect(page.getByText("Update README.md")).toBeVisible();
});

/**
 * Opens the garden session's README in the Files panel, in control of it,
 * and returns the session and its README's stored edit.
 */
async function openGardenReadme(
  page: Page,
  request: APIRequestContext,
  origin: string,
) {
  // Counts the answers the app has read, once everything that runs on reading
  // one, in the same task, has run.
  await page.addInitScript(() => {
    const read: Record<string, number> = ((window as any).answersRead = {}),
      send = window.fetch;
    window.fetch = async (input, init) => {
      const answer = await send(input, init),
        key = `${init?.method ?? "GET"} ${String(input)}`,
        text = answer.text.bind(answer);
      answer.text = () =>
        text().then((body) => {
          setTimeout(() => (read[key] = (read[key] ?? 0) + 1));
          return body;
        });
      return answer;
    };
  });
  const state = await (await request.get("/api/state")).json();
  const session = state.sessions.find(
    (s: any) => s.title === "Explore a better garden planner",
  );
  const prepared = await request.post(
    `/api/sessions/${session.id}/environment/prepare`,
    { headers: { origin } },
  );
  expect(prepared.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Release", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Find a file", { exact: true }).fill("readme");
  await page.getByRole("option", { name: "README.md", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Garden");
  const stored = () =>
    page.evaluate(
      (key) => localStorage.getItem(key),
      `file:${session.id}:README.md`,
    );
  return { session, stored };
}

/**
 * Holds the next `method` request to the session's file `path` until
 * released. `handled` resolves once the app has applied its answer and
 * rendered what followed.
 */
async function holdFile(
  page: Page,
  sessionId: string,
  method: "GET" | "PUT",
  path: string,
) {
  const url = `/api/sessions/${sessionId}${path}`,
    key = `${method} ${url}`;
  let release!: () => void,
    arrived!: () => void,
    held = true;
  const releasing = new Promise<void>((resolve) => (release = resolve)),
    arriving = new Promise<void>((resolve) => (arrived = resolve));
  // Only the held request waits: a reopened panel reads the file at once.
  await page.route(`**${url}`, async (route) => {
    if (route.request().method() !== method || !held) return route.fallback();
    held = false;
    arrived();
    await releasing;
    await route.fallback();
  });
  const read = () =>
    page.evaluate((key) => (window as any).answersRead[key] ?? 0, key);
  return {
    arrived: arriving,
    async handle() {
      const before = await read();
      release();
      await expect.poll(read).toBeGreaterThan(before);
      // The editor follows a new content in an effect after the next render.
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      await page.unrouteAll({ behavior: "wait" });
    },
  };
}

/** Types at the end of the open file. */
async function typeAtEnd(page: Page, text: string) {
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}

test("an edit typed during a file save stays stored and unsaved", async ({
  page,
  request,
  baseURL,
}) => {
  const { session, stored } = await openGardenReadme(page, request, baseURL!);
  await typeAtEnd(page, " Saved edit");
  const saving = await holdFile(page, session.id, "PUT", "/file");
  await page.getByRole("button", { name: "Save file" }).click();
  await saving.arrived;
  await typeAtEnd(page, " Later edit");
  await saving.handle();
  // The saved content is the server's; the later edit stays unsaved on top.
  await expect(page.locator(".cm-content")).toContainText(
    "Saved edit Later edit",
  );
  await expect(page.getByText("Unsaved draft · README.md")).toBeVisible();
  expect(await stored()).toMatch(/ Saved edit Later edit$/);
  const file = await (
    await request.get(`/api/sessions/${session.id}/file?path=README.md`)
  ).json();
  expect(file.content).toMatch(/ Saved edit$/);
  await page.reload();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText(
    "Saved edit Later edit",
  );
  await expect(page.getByText("Unsaved draft · README.md")).toBeVisible();
});

for (const closed of [false, true])
  test(`a late file reload keeps a newer edit typed ${closed ? "in a reopened" : "in the same"} Files panel`, async ({
    page,
    request,
    baseURL,
  }) => {
    const { session, stored } = await openGardenReadme(page, request, baseURL!);
    await typeAtEnd(page, " Shown edit");
    const reloading = await holdFile(
      page,
      session.id,
      "GET",
      "/file?path=README.md",
    );
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await reloading.arrived;
    if (closed) {
      await page.getByRole("tab", { name: "Changes", exact: true }).click();
      await page.getByRole("tab", { name: "Files", exact: true }).click();
      await expect(page.locator(".cm-content")).toContainText("Shown edit");
    }
    await typeAtEnd(page, " Newer edit");
    expect(await stored()).toMatch(/ Shown edit Newer edit$/);
    await reloading.handle();
    await expect(page.locator(".cm-content")).toContainText(
      "Shown edit Newer edit",
    );
    expect(await stored()).toMatch(/ Shown edit Newer edit$/);
    await page.reload();
    await page.getByRole("tab", { name: "Files", exact: true }).click();
    await expect(page.locator(".cm-content")).toContainText(
      "Shown edit Newer edit",
    );
  });

test("divider drags in the pointer direction and compact sidebar preferences survive reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const divider = page.getByRole("separator", {
    name: "Resize workbench panels",
  });
  const before = (await divider.boundingBox())!;
  await page.mouse.move(before.x + before.width / 2, before.y + 100);
  await page.mouse.down();
  await page.mouse.move(before.x + before.width / 2 + 100, before.y + 100, {
    steps: 10,
  });
  await page.mouse.up();
  const moved = (await divider.boundingBox())!;
  expect(moved.x - before.x).toBeGreaterThan(90);
  await divider.press("ArrowLeft");
  expect((await divider.boundingBox())!.x).toBeLessThan(moved.x);
  const savedWidth = await divider.getAttribute("aria-valuenow");
  // Wide screens keep the docked sidebar; the drawer menu is phone-only.
  await expect(
    page.getByRole("button", { name: "Open menu", exact: true }),
  ).toBeHidden();
  const initialSidebar = (await page.locator(".sidebar").boundingBox())!;
  await expect(
    page.getByRole("button", { name: "View subscription quota" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  const collapsed = (await page.locator(".sidebar").boundingBox())!;
  await expect(
    page.getByRole("button", { name: "View subscription quota" }),
  ).toBeHidden();
  expect(collapsed.width).toBeLessThan(initialSidebar.width / 2);
  await expect(
    page.getByRole("button", { name: "Search or start", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Expand sidebar" }),
  ).toBeVisible();
  await expect(divider).toHaveAttribute("aria-valuenow", savedWidth!);
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  expect((await page.locator(".sidebar").boundingBox())!.width).toBe(
    initialSidebar.width,
  );
});

test("navigation uses visible SVG icons with consistent sizing and a panel icon for collapse", async ({
  page,
}) => {
  await page.goto("/");
  for (const name of ["Search or start", "Settings", "Collapse sidebar"]) {
    const button = page.getByRole("button", { name, exact: true });
    const bounds = (await button.locator("svg").boundingBox())!;
    expect(bounds.width).toBeGreaterThanOrEqual(20);
    expect(bounds.height).toBeGreaterThanOrEqual(20);
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(32);
  }
  await expect(
    page.locator(".sidebar-toggle svg.lucide-panel-left-close"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(
    page.locator(".sidebar-toggle svg.lucide-panel-left-open"),
  ).toBeVisible();
});

test("file tools hide ignored build output, support searching, and release without an extra resume", async ({
  baseURL,
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const garden = state.sessions.find(
    (s: any) => s.title === "Explore a better garden planner",
  );
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  // A session's checkout exists once its environment was first prepared.
  if (
    (await (await request.get(`/api/sessions/${garden.id}`)).json()).environment
      .status === "new"
  ) {
    await expect(
      page.getByText("This session is not prepared yet."),
    ).toBeVisible();
    await request.post(`/api/sessions/${garden.id}/environment/prepare`, {
      headers: { origin: baseURL! },
    });
  }
  // The search opens its results on focus, with the ignored-files filter.
  const find = page.getByLabel("Find a file", { exact: true });
  const ignored = page.getByRole("option", {
    name: "tmp/build-cache.txt",
    exact: true,
  });
  await find.focus();
  await expect(
    page.getByRole("option", { name: "README.md", exact: true }),
  ).toBeVisible();
  await expect(ignored).toHaveCount(0);
  await page.getByLabel("Show ignored files", { exact: true }).check();
  await expect(ignored).toHaveCount(1);
  await find.fill("README");
  await expect(ignored).toHaveCount(0);
  await page.getByLabel("Show ignored files", { exact: true }).uncheck();
  // Arrow keys and Enter open a result; the field then shows its path.
  await find.press("ArrowDown");
  await find.press("ArrowUp");
  await find.press("Enter");
  await expect(find).toHaveValue("README.md");
  await expect(
    page.getByRole("listbox", { name: "Session files" }),
  ).toHaveCount(0);
  await expect(page.locator(".cm-content")).toBeVisible();
  await page.getByRole("button", { name: "Take control", exact: true }).click();
  await page.getByRole("button", { name: "Release", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Resume", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("preview rebuild refreshes the already open iframe and PR descriptions are editable without publishing code", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const response = await request.post("/api/sessions", {
    headers,
    data: {
      projectId: state.projects[0].id,
      prompt: "Preview and description browser journey",
      requestId: "preview-description",
    },
  });
  const session = await response.json();
  await request.post("/api/test/review-step", {
    headers,
    data: { sessionId: session.id },
  });
  const before = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  await request.patch(`/api/sessions/${session.id}/environment`, {
    headers,
    data: {
      definition: {
        ...before.environment.definition,
        refresh: "fixture rebuild",
      },
    },
  });
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await page.goto("/");
  await page.getByRole("button", { name: session.title, exact: true }).click();
  const frame = page.frameLocator('iframe[title="Live application preview"]');
  await expect(frame.locator("#revision")).toHaveText("Preview revision 0");
  await page
    .getByRole("button", { name: "Reload preview", exact: true })
    .click();
  await expect(frame.locator("#revision")).toHaveText("Preview revision 0");
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeHidden();
  // Preview toolbar controls match the session header's control height and type size.
  const chip = (selector: string) =>
    page.locator(selector).evaluateAll((elements) =>
      elements.map((element) => {
        const style = getComputedStyle(element);
        return `${element.getBoundingClientRect().height}px ${style.fontSize}`;
      }),
    );
  const [header] = await chip(".session-tools > button");
  const toolbar = await chip(
    ".preview-panel .panel-toolbar > :is(button, a), .preview-panel .panel-toolbar > .select > select, .preview-actions > summary",
  );
  expect(toolbar.length).toBeGreaterThanOrEqual(4);
  for (const control of toolbar) expect(control).toBe(header);
  const actions = page.getByLabel("Preview actions", { exact: true });
  await actions.click();
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeVisible();
  await actions.press("Escape");
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeHidden();
  await actions.click();
  await page
    .getByRole("button", { name: "Rebuild preview", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeHidden();
  await expect(frame.locator("#revision")).toHaveText("Preview revision 1");
  // An open session follows a definition whose preview port changed.
  const rebuilt = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  await request.patch(`/api/sessions/${session.id}/environment`, {
    headers,
    data: { definition: { ...rebuilt.environment.definition, ports: [3080] } },
  });
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await expect(page.getByLabel("Preview port", { exact: true })).toHaveValue(
    "3080",
  );
  await actions.click();
  await page
    .getByRole("button", { name: "Rebuild preview", exact: true })
    .click();
  await expect(frame.locator("#revision")).toHaveText("Preview revision 2");
  const requested = await request.post(`/api/sessions/${session.id}/delivery`, {
    headers,
  });
  const delivery = await requested.json();
  await request.post("/api/test/review-step", {
    headers,
    data: {
      sessionId: session.id,
      review: {
        passed: true,
        findings: [],
        items: [],
        summary: "Add an online event filter excluding hybrids.",
        validation: ["Targeted filter checks passed"],
      },
    },
  });
  const worker = { Authorization: "Bearer browser-worker" };
  const { leaseToken } = await (
    await request.post(`/api/worker/deliveries/${delivery.id}/claim`, {
      headers: worker,
    })
  ).json();
  await request.post(`/api/worker/deliveries/${delivery.id}`, {
    headers: worker,
    data: {
      leaseToken,
      status: "draft",
      revision: "a".repeat(40),
      prNumber: 3,
      prUrl: "https://github.com/owner/app/pull/3",
    },
  });
  const bar = page.locator(".delivery-bar");
  await bar.locator("summary").click();
  const summary = bar.getByRole("textbox", { name: "PR summary", exact: true });
  await expect(summary).toHaveValue(
    "Add an online event filter excluding hybrids.",
  );
  await summary.fill("Self-contained summary with the resulting behavior.");
  await bar
    .getByRole("button", { name: "Update PR summary", exact: true })
    .click();
  await expect(
    bar.getByRole("button", { name: "Updating summary…", exact: true }),
  ).toBeDisabled();
  const pending = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(pending.delivery.summary).toBe(
    "Self-contained summary with the resulting behavior.",
  );
  expect(pending.delivery.descriptionUpdateRequested).toBe(true);
  expect(pending.delivery.status).toBe("draft");
});

test("activity panel streams the harness's full processing and opens from the progress line", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const created = await request.post("/api/sessions", {
    headers,
    data: {
      projectId: state.projects[0].id,
      prompt: "Activity browser journey",
      requestId: "activity-browser-session",
    },
  });
  const session = await created.json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const heartbeat = (data: object) =>
    request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: { leaseToken: execution.leaseToken, ...data },
    });
  await heartbeat({
    progress: "Using Bash",
    activity: [
      {
        kind: "thinking",
        title: "Check the tests",
        detail: "Check the tests\nfirst",
      },
      {
        kind: "tool",
        title: "Bash · npm test",
        detail: '{\n  "command": "npm test"\n}',
      },
    ],
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Activity browser journey", exact: true })
    .click();
  await page
    .getByRole("status")
    .getByRole("button", { name: "Show activity", exact: true })
    .click();
  await expect(
    page.getByRole("tab", { name: "Activity", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  const panel = page.locator(".activity-panel");
  await expect(panel.getByText("Bash · npm test")).toBeVisible();
  await expect(panel.getByText('"command": "npm test"')).not.toBeVisible();
  await panel.getByText("Bash · npm test").click();
  await expect(panel.getByText('"command": "npm test"')).toBeVisible();
  await heartbeat({
    activity: [
      { kind: "error", title: "1 failing", detail: "1 failing\nexpected 2" },
    ],
  });
  await expect(panel.getByText("1 failing", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(panel.getByText("expected 2", { exact: false })).toBeVisible();
  // Finished turns show the tokens they used, here and in the session's context.
  const usage = (peakContext: number, opening: number) => ({
    input: 1200,
    cacheRead: 45_000,
    cacheWrite: 2000,
    output: 3100,
    reasoning: 400,
    calls: 12,
    peakContext,
    opening: { prompt: opening, cacheRead: Math.round(opening * 0.93) },
  });
  const complete = (leased: { id: string; leaseToken: string }, data: object) =>
    request.post(`/api/worker/executions/${leased.id}/complete`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: leased.leaseToken,
        status: "succeeded",
        output: "Done",
        ...data,
      },
    });
  const turnOne = [
    { name: "Workbench instructions", tokens: 1000, items: 1 },
    { name: "Bash results", tokens: 10_000, items: 9 },
    { name: "Context files results", tokens: 3000, items: 1 },
  ];
  const completed = await complete(execution, {
    usage: usage(49_000, 30_000),
    context: {
      bytes: 12_000,
      promptBytes: 4000,
      resumed: false,
      messages: 2,
      artifacts: 1,
      sections: [
        { name: "artifacts", bytes: 8000 },
        { name: "diagnostics", bytes: 3000 },
      ],
      largest: [{ name: "artifacts: test “npm test”", bytes: 6000 }],
      conversation: {
        system: 5000,
        parts: turnOne.map((p) => ({ ...p, when: "current" })),
        largest: [{ name: "Bash · npm test", when: "current", tokens: 6000 }],
      },
    },
  });
  expect(completed.ok()).toBe(true);
  await expect(
    panel.getByText(
      "48k in · 93% cached · 3.1k out · 12 calls · peak 49k · start Fresh · 93%",
    ),
  ).toBeVisible();
  // A follow-up resumes the same native conversation, whose log now holds both turns.
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Now the docs", requestId: "activity-follow-up" },
  });
  expect(sent.ok()).toBe(true);
  const followUp = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const resumed = await complete(followUp, {
    usage: usage(80_000, 60_000),
    context: {
      bytes: 6000,
      promptBytes: 4000,
      resumed: true,
      messages: 1,
      artifacts: 0,
      sections: [{ name: "messages", bytes: 3000 }],
      conversation: {
        system: 5000,
        parts: [
          ...turnOne.map((p) => ({ ...p, when: "earlier" })),
          {
            name: "Workbench instructions",
            when: "current",
            tokens: 1000,
            items: 1,
          },
          { name: "Read results", when: "current", tokens: 5000, items: 2 },
          { name: "Agent tool calls", when: "current", tokens: 2000, items: 3 },
        ],
        largest: [
          { name: "Bash · npm test", when: "earlier", tokens: 6000 },
          { name: "Read · /repo/a.ts", when: "current", tokens: 4000 },
        ],
      },
    },
  });
  expect(resumed.ok()).toBe(true);
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByText("Token usage", { exact: true }).click();
  const rows = page.locator(".usage-table tbody tr");
  await expect(rows).toHaveCount(2);
  for (const cell of ["1. turn", "Fresh · 93%", "48k", "93%", "12 KB"])
    await expect(
      rows.first().getByRole("cell", { name: cell, exact: true }),
    ).toBeVisible();
  const breakdown = page.locator(".context-breakdown");
  await expect(
    breakdown.getByText("Largest request: 80k tokens."),
  ).toBeVisible();
  const part = (list: string, name: string) =>
    breakdown
      .getByRole("list", { name: list, exact: true })
      .getByRole("listitem")
      .filter({ hasText: name });
  await expect(
    part("Sent with every request", "Harness system prompt"),
  ).toContainText("≈5k");
  const earlier = "Earlier in this conversation: 1 turn";
  await expect(part(earlier, "Bash results (×9)")).toContainText("≈10k");
  await expect(part(earlier, "Workbench instructions (×1)")).toBeVisible();
  await expect(part("This turn", "Read results (×2)")).toContainText("≈5k");
  await expect(part("This turn", "Agent tool calls")).toContainText("≈2k");
  // The log has no tool definitions; they stay with the estimates' error.
  await expect(
    part("Not in the conversation log", "Tool definitions and estimate error"),
  ).toContainText("≈53k");
  await expect(
    part("Largest items in the conversation", "Read · /repo/a.ts · this turn"),
  ).toContainText("≈4k");
  await expect(
    breakdown.getByText(
      "context.json: ≈1.5k tokens if read in full; this turn did not read it.",
    ),
  ).toBeVisible();
  // Earlier turns can be chosen too.
  await breakdown
    .getByRole("combobox", { name: "Breakdown turn" })
    .selectOption({ label: "1. turn" });
  await expect(
    breakdown.getByText("Largest request: 49k tokens."),
  ).toBeVisible();
  await expect(part("This turn", "Bash results (×9)")).toContainText("≈10k");
  await expect(
    part("Largest items", "artifacts: test “npm test”"),
  ).toBeVisible();
  await expect(
    breakdown.getByText("context.json: ≈3k tokens if read in full."),
  ).toBeVisible();
});

test("artifacts group deliverables and evidence, follow new versions and link from replies", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Plan project" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Plan an online filter",
        requestId: "plan-session",
      },
    })
  ).json();
  const step = async (data: object) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id, ...data },
    });
    expect(response.ok()).toBe(true);
  };
  const plan = (content: string) => ({
    kind: "plan",
    name: "Plan",
    content,
    mime: "text/markdown",
  });
  await step({
    output: "Here is the plan.",
    artifacts: [
      plan("## Online filter\n\nFirst plan"),
      {
        kind: "test",
        name: "npm test",
        content: "Exit code: 0\nok",
        mime: "text/plain",
      },
    ],
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Artifacts", exact: true }).click();
  const panel = page.locator(".artifacts-panel");
  await expect(
    panel.getByRole("group", { name: "Deliverables" }).getByRole("button"),
  ).toHaveText(/Plan/);
  await expect(
    panel.getByRole("group", { name: "Evidence" }).getByRole("button"),
  ).toContainText("Passed");
  await panel
    .getByRole("group", { name: "Deliverables" })
    .getByRole("button")
    .click();
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  const before = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  const firstPlan = before.artifacts.find((a: any) => a.kind === "plan");
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Add a sort order too", mode: "plan", requestId: "more" },
  });
  expect(sent.ok()).toBe(true);
  await step({
    output: "Updated the plan.",
    artifacts: [
      {
        ...plan("## Online filter\n\nSecond plan"),
        artifactId: firstPlan.artifactId,
        name: "Filtering plan",
      },
    ],
  });
  await expect(panel.locator(".artifact-content")).toContainText("Second plan");
  const version = panel.getByRole("combobox", { name: "Version" });
  await expect(version.locator("option")).toHaveCount(2);
  // Newest first: the second option is v1.
  await version.selectOption({ index: 1 });
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  // Each reply links the version its turn published.
  const links = page.getByLabel("Published results");
  await expect(links).toHaveCount(2);
  await links.last().getByRole("button", { name: "Filtering plan v2" }).click();
  await expect(panel.locator(".artifact-content")).toContainText("Second plan");
  await expect(
    panel.getByRole("heading", { name: "Filtering plan", exact: true }),
  ).toBeVisible();
  await links
    .first()
    .getByRole("button", { name: "Plan", exact: true })
    .click();
  await expect(
    panel.getByRole("heading", { name: "Plan", exact: true }),
  ).toBeVisible();
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  // A chosen historical version remains selected when its artifact is revised.
  await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: {
      content: "Extend the existing plan",
      mode: "plan",
      requestId: "third",
    },
  });
  await step({
    output: "Extended again.",
    artifacts: [
      {
        ...plan("Third plan"),
        artifactId: firstPlan.artifactId,
        name: "Filtering plan",
      },
    ],
  });
  await expect(version.locator("option")).toHaveCount(3);
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  await version.selectOption({ index: 0 });
  await expect(panel.locator(".artifact-content")).toContainText("Third plan");
  // Explicit creation may deliberately reuse the same title without grouping.
  await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: {
      content: "Create a separate rollout plan",
      mode: "plan",
      requestId: "separate",
    },
  });
  await step({
    output: "Separate plan.",
    artifacts: [{ ...plan("Independent rollout"), name: "Filtering plan" }],
  });
  const sameTitle = panel
    .getByRole("group", { name: "Deliverables" })
    .getByRole("button", { name: /Filtering plan/ });
  await expect(sameTitle).toHaveCount(2);
  await sameTitle.first().click();
  await expect(panel.locator(".artifact-content")).toContainText(
    "Independent rollout",
  );
  await sameTitle.last().click();
  await expect(panel.locator(".artifact-content")).toContainText("Third plan");
});

test("screenshots and long results load when shown, not with the session view", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Screenshot project" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Review the screens",
        requestId: "screenshot-session",
      },
    })
  ).json();
  // A 1×1 PNG, padded past a megabyte as a real screenshot would be.
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const screenshot = Buffer.concat([pixel, Buffer.alloc(1_000_000)]);
  const step = await request.post("/api/test/review-step", {
    headers,
    data: {
      sessionId: session.id,
      output: "Here are the screens.",
      artifacts: [
        {
          kind: "screenshot",
          name: "Overview screen",
          content: screenshot.toString("base64"),
          mime: "image/png",
        },
        {
          kind: "document",
          name: "Long review",
          content:
            "# Review\n\n" + "A detail.\n".repeat(3000) + "\nClosing note",
          mime: "text/markdown",
        },
      ],
    },
  });
  expect(step.ok()).toBe(true);
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  const shot = view.artifacts.find((a: any) => a.kind === "screenshot");
  expect(
    view.artifacts
      .filter((a: any) => a.kind !== "review")
      .map((a: any) => [a.name, a.content === undefined]),
  ).toEqual([
    ["Overview screen", true],
    ["Long review", true],
  ]);
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Artifacts", exact: true }).click();
  const panel = page.locator(".artifacts-panel");
  const deliverables = panel.getByRole("group", { name: "Deliverables" });
  await deliverables.getByRole("button", { name: "Long review" }).click();
  await expect(panel.locator(".artifact-content")).toContainText(
    "Closing note",
  );
  await deliverables.getByRole("button", { name: "Overview screen" }).click();
  const image = panel.getByRole("img", { name: "Overview screen" });
  await expect(image).toHaveAttribute(
    "src",
    `/api/artifacts/${shot.id}/content`,
  );
  await expect
    .poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBe(1);
});

test("Changes groups the live diff by file and highlights wrapped edits", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Diff grouping session",
        mode: "build",
        requestId: "diff-grouping-session",
      },
    })
  ).json();
  const longLine = "veryLongSettingName".repeat(10);
  let content = [
    "diff --git a/src/settings.ts b/src/settings.ts",
    "--- a/src/settings.ts",
    "+++ b/src/settings.ts",
    "@@ -1,2 +1,2 @@",
    " const settings = {",
    `-  ${longLine}: 30,`,
    `+  ${longLine}: 60,`,
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1 +1,3 @@",
    " start();",
    "+watch();",
    "+report();",
    "diff --git a/old notes.md b/new notes.md",
    "similarity index 100%",
    "rename from old notes.md",
    "rename to new notes.md",
    "New file: docs/example.md",
  ].join("\n");
  await page.route("**/api/sessions/*/diff", (route) =>
    route.fulfill({ json: { content } }),
  );
  await page.goto("/");
  await page
    .getByRole("button", {
      name: session.title,
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const panel = page.locator(".changes-panel");
  await expect(panel.getByText("4 changed files")).toBeVisible();
  const totals = panel.getByLabel("3 lines added, 1 removed in total");
  await expect(totals).toHaveText("+3−1");
  const settings = panel
    .locator("details")
    .filter({ has: page.getByText("src/settings.ts", { exact: true }) });
  await expect(settings.locator("summary")).toContainText("+1−1");
  const right = async (locator: typeof totals) =>
    (await locator.evaluate((el) => el.getBoundingClientRect().right)) | 0;
  expect(await right(totals)).toBe(
    await right(settings.locator(".diff-counts")),
  );
  const added = settings.locator(".diff-row.added");
  const removed = settings.locator(".diff-row.removed");
  await expect(added).toContainText(`+  ${longLine}: 60,`);
  await expect(removed).toContainText(`−  ${longLine}: 30,`);
  const context = settings.locator(".diff-row.context");
  expect(await added.evaluate((el) => el.clientHeight)).toBeGreaterThan(
    await context.evaluate((el) => el.clientHeight),
  );
  expect(
    await added.evaluate((el) => getComputedStyle(el).backgroundColor),
  ).not.toBe(
    await removed.evaluate((el) => getComputedStyle(el).backgroundColor),
  );
  await expect(panel.getByText("docs/example.md").locator("..")).toHaveText(
    "docs/example.mdNew file",
  );
  const rename = panel.locator("summary").filter({ hasText: "new notes.md" });
  await expect(panel.getByText("rename from old notes.md")).toBeHidden();
  await rename.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByText("rename from old notes.md")).toBeVisible();
  content += "\nNew file: README.md";
  await panel.getByRole("button", { name: "Refresh" }).click();
  await expect(panel.getByText("5 changed files")).toBeVisible();
  await expect(panel.getByText("rename from old notes.md")).toBeVisible();
});

test("Changes shows the running change summary and notes when code moved past it", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Summary project" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Add an online filter",
        requestId: "summary-session",
      },
    })
  ).json();
  const step = async (data: object) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id, ...data },
    });
    expect(response.ok()).toBe(true);
  };
  await step({
    checkpoints: [{ revision: "a".repeat(40), label: "Add online filter" }],
    artifacts: [
      {
        kind: "summary",
        name: "Session summary",
        content: "## Online filter\n\n- Adds an **Online** toggle to the list",
        mime: "text/markdown",
        revision: "a".repeat(40),
      },
    ],
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const summary = page.getByRole("region", { name: "Change summary" });
  await expect(
    summary.getByRole("heading", { name: "Online filter" }),
  ).toBeVisible();
  await expect(summary).toContainText("Updated after “Add online filter”");
  await expect(summary).toContainText("v1");
  await expect(summary).not.toContainText("out of date");
  // The diff is read live from the session, not from a stored artifact.
  await expect(page.locator(".changes-panel .diff")).toHaveText(
    "+ A garden change",
  );
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Rename the toggle", mode: "build", requestId: "rename" },
  });
  expect(sent.ok()).toBe(true);
  await step({
    checkpoints: [{ revision: "b".repeat(40), label: "Rename toggle" }],
    revision: "b".repeat(40),
  });
  await expect(summary).toContainText(
    "Summary may be out of date — code changed since it was written.",
  );
});

test("a starting or failed preview keeps the session usable and opens when readiness arrives", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Independent preview readiness",
        requestId: "preview-readiness",
      },
    })
  ).json();
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  // Preparing runs in the background; the view is taken once it is ready.
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .environment.status,
    )
    .toBe("ready");
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  let preview = {
    status: "starting",
    attempt: "browser-preview",
    error: undefined as string | undefined,
  };
  await page.route(`**/api/sessions/${session.id}`, (route) =>
    route.fulfill({
      json: {
        ...view,
        environment: {
          ...view.environment,
          preview,
          startup: {
            startedAt: new Date().toISOString(),
            workspaceMs: 10,
            steps: [{ name: "Running setup", elapsedMs: 2 }],
          },
        },
      },
    }),
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  await expect(
    page.getByText("Your preview is starting.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("You can keep working while the application starts."),
  ).toBeVisible();
  await expect(
    page.locator('iframe[title="Live application preview"]'),
  ).toHaveCount(0);
  const input = page.getByLabel("Message", { exact: true });
  await input.fill("Continue implementing while the preview starts");
  preview = { ...preview, status: "ready" };
  await request.post("/api/test/lease", {
    headers,
    data: { sessionId: session.id },
  });
  await expect(
    page.locator('iframe[title="Live application preview"]'),
  ).toBeVisible();
  await expect(input).toHaveValue(
    "Continue implementing while the preview starts",
  );
  preview = {
    ...preview,
    status: "failed",
    error: "Preview process exited before port 5173 opened.",
  };
  // The worker's preview report announces the change for the session.
  await request.post("/api/test/session-event", {
    headers,
    data: { sessionId: session.id, type: "environment.preview.updated" },
  });
  await expect(page.getByText(preview.error!, { exact: true })).toBeVisible();
  await expect(
    page.locator('iframe[title="Live application preview"]'),
  ).toHaveCount(0);
  await expect(input).toHaveValue(
    "Continue implementing while the preview starts",
  );
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByText("Startup timings", { exact: true }).click();
  await expect(
    page.getByRole("cell", { name: "Running setup", exact: true }),
  ).toBeVisible();
});

test("a phone loads a ready preview only while its Preview tab shows", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Phone preview on demand",
        requestId: "phone-preview",
      },
    })
  ).json();
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .environment.status,
    )
    .toBe("ready");
  let addresses = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/${session.id}/preview`))
      addresses++;
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  const tabs = page.locator(".mobile-tabs"),
    frame = page.locator('iframe[title="Live application preview"]'),
    message = page.getByLabel("Message", { exact: true });
  // Portrait and landscape phones both show the session as tabs.
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 812, height: 375 },
  ]) {
    addresses = 0;
    await page.setViewportSize(viewport);
    await page.goto("/");
    await expect(message).toBeVisible();
    await tabs.getByRole("tab", { name: "Preview", exact: true }).click();
    await expect(frame).toBeVisible();
    expect(addresses).toBe(1);
    // Back on the conversation, the remembered Preview panel stops loading.
    await tabs.getByRole("tab", { name: "Conversation" }).click();
    await expect(frame).toHaveCount(0);
    await page.reload();
    await expect(message).toBeVisible();
    await expect(frame).toHaveCount(0);
    expect(addresses).toBe(1);
    await tabs.getByRole("tab", { name: "Preview", exact: true }).click();
    await expect(frame).toBeVisible();
    expect(addresses).toBe(2);
    await tabs.getByRole("tab", { name: "Conversation" }).click();
  }
  // An address that arrives after the owner went back to the conversation
  // shows nothing there.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let delayed = true;
  await page.route(`**/api/sessions/${session.id}/preview`, async (route) => {
    if (!delayed) return route.continue();
    delayed = false;
    await held;
    await route.continue();
  });
  await tabs.getByRole("tab", { name: "Preview", exact: true }).click();
  await expect.poll(() => addresses).toBe(3);
  await tabs.getByRole("tab", { name: "Conversation" }).click();
  const address = page.waitForResponse(`**/api/sessions/${session.id}/preview`);
  release();
  await (await address).finished();
  await quiet(page);
  await expect(frame).toHaveCount(0);
});

test("a failed preview reload keeps the page shown and says why", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Preview reload fails",
        requestId: "preview-reload-fails",
      },
    })
  ).json();
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .environment.status,
    )
    .toBe("ready");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  const frame = page.locator('iframe[title="Live application preview"]');
  await expect(frame).toBeVisible();
  const shown = await frame.getAttribute("src");
  // The page keeps what it holds, here a mark set inside it.
  const handle = await frame.elementHandle();
  await handle!.evaluate((node: HTMLIFrameElement) =>
    node.setAttribute("data-kept", "yes"),
  );
  let fail = true;
  await page.route(`**/api/sessions/${session.id}/preview`, (route) => {
    if (!fail) return route.continue();
    fail = false;
    return route.fulfill({ status: 502, body: "" });
  });
  await page.getByRole("button", { name: "Reload preview" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not reload the preview",
  );
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute("src", shown!);
  await expect(frame).toHaveAttribute("data-kept", "yes");
  // Reloading again replaces it and clears the error.
  await page.getByRole("button", { name: "Reload preview" }).click();
  await expect(frame).not.toHaveAttribute("src", shown!);
  await expect(page.getByText("Could not reload the preview")).toHaveCount(0);
});

/** A session whose environment is ready and whose preview is stopped. */
async function stoppedPreview(
  request: APIRequestContext,
  origin: string,
  requestId: string,
  error?: string,
) {
  const headers = { origin };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Preview on demand",
        requestId,
      },
    })
  ).json();
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .environment.status,
    )
    .toBe("ready");
  // Its own address opens a moment after the environment is ready.
  const { environment } = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  const door = new URL(environment.services[0].url).port;
  await expect
    .poll(() =>
      request.get(`http://127.0.0.1:${door}/`).then(
        () => true,
        () => false,
      ),
    )
    .toBe(true);
  const stop = (error?: string) =>
    request.post("/api/test/stop-preview", {
      headers,
      data: { sessionId: session.id, error },
    });
  await stop(error);
  const starts = async () =>
    (await request.get(`/api/test/preview-starts/${session.id}`)).json();
  return { session, stop, starts };
}

/** The panel's own texts and button for a preview that is stopped. */
async function showsStopped(page: Page) {
  await expect(
    page.getByRole("button", { name: "Start preview", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Preview stopped", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Your preview is stopped.", { exact: true }),
  ).toBeVisible();
}

test("viewing a stopped preview starts nothing; Start preview does and shows it once it answers", async ({
  page,
  request,
  baseURL,
}) => {
  const { session, stop, starts } = await stoppedPreview(
    request,
    baseURL!,
    "preview-opens",
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  const frame = page.frameLocator('iframe[title="Live application preview"]');
  const start = page.getByRole("button", {
    name: "Start preview",
    exact: true,
  });
  await showsStopped(page);
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  await showsStopped(page);
  await quiet(page);
  expect(await starts()).toBe(0);
  // The first answers say that tests run: it asks again without a click,
  // also while another panel is open.
  let waits = 0;
  await page.route(`**/api/sessions/${session.id}/preview/use`, (route) =>
    route.request().postDataJSON().start && waits++ < 2
      ? route.fulfill({ json: { waiting: true } })
      : route.continue(),
  );
  await start.click();
  await expect(
    page.getByText(
      "It starts once the tests or other work running in this session finish.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByText("Preview starting", { exact: true }),
  ).toBeVisible();
  await expect(start).toHaveCount(0);
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await expect.poll(starts, { timeout: 15_000 }).toBe(1);
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  await expect(
    frame.getByRole("heading", { name: "Interactive preview" }),
  ).toBeVisible();
  expect(await starts()).toBe(1);
  // One that stops under the open panel stays stopped.
  await stop();
  await showsStopped(page);
  await page.waitForTimeout(3500);
  expect(await starts()).toBe(0);
});

test("waking the environment from the panel starts its preview, waking it otherwise does not", async ({
  page,
  request,
  baseURL,
}) => {
  const { session, starts } = await stoppedPreview(
    request,
    baseURL!,
    "preview-wakes",
  );
  const environment = (action: string) =>
    request.post(`/api/sessions/${session.id}/environment/${action}`, {
      headers: { origin: baseURL! },
    });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await environment("sleep");
  await page.goto("/");
  const wake = page.getByRole("button", {
    name: "Start environment",
    exact: true,
  });
  await expect(wake).toBeVisible();
  await environment("prepare");
  await showsStopped(page);
  await quiet(page);
  expect(await starts()).toBe(0);
  // A wake that never reached the server doesn't make a later one start it.
  await environment("sleep");
  await expect(wake).toBeVisible();
  const prepare = `**/api/sessions/${session.id}/environment/prepare*`;
  await page.route(prepare, (route) => route.abort());
  await wake.click();
  await expect(page.getByRole("alert").first()).toBeVisible();
  await environment("prepare");
  await showsStopped(page);
  await quiet(page);
  expect(await starts()).toBe(0);
  // One whose answer is lost still leads to the preview.
  await environment("sleep");
  await expect(wake).toBeVisible();
  await page.unroute(prepare);
  await page.route(prepare, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await wake.click();
  await expect(
    page
      .frameLocator('iframe[title="Live application preview"]')
      .getByRole("heading", { name: "Interactive preview" }),
  ).toBeVisible();
  expect(await starts()).toBe(1);
});

test("a preview that fails to start says why and starts again only when asked", async ({
  page,
  request,
  baseURL,
}) => {
  const error = "Preview process exited before port 5173 opened.";
  const { session, starts } = await stoppedPreview(
    request,
    baseURL!,
    "preview-start-fails",
    error,
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  await page
    .getByRole("button", { name: "Start preview", exact: true })
    .click();
  await expect(page.getByText(error, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(error, { exact: true })).toBeVisible();
  expect(await starts()).toBe(1);
  await page.getByRole("button", { name: "Start again", exact: true }).click();
  await expect(
    page.getByText("Your preview is starting.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(error, { exact: true })).toBeVisible();
  expect(await starts()).toBe(2);
});

test("a share link starts a stopped preview for its visitor, a bad link does not", async ({
  request,
  browser,
  baseURL,
}) => {
  const { session, starts } = await stoppedPreview(
    request,
    baseURL!,
    "preview-share-starts",
  );
  const { url } = await (
    await request.post(`/api/sessions/${session.id}/preview/share`, {
      headers: { origin: baseURL! },
      data: { port: 5173 },
    })
  ).json();
  const visitor = await browser.newContext();
  const page = await visitor.newPage();
  const forged = new URL(url);
  forged.searchParams.set("token", "0".repeat(64));
  expect((await page.goto(forged.href))!.status()).toBe(403);
  expect(await starts()).toBe(0);
  await page.goto(url);
  await expect(
    page.getByRole("heading", { name: "This preview is starting…" }),
  ).toBeVisible();
  // The page refreshes by itself until the application answers.
  await expect(
    page.getByRole("heading", { name: "Interactive preview" }),
  ).toBeVisible();
  expect(await starts()).toBe(1);
  await visitor.close();
});
