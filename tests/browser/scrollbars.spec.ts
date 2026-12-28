import { test, expect } from "./fixtures.ts";

// Headless Chromium hides scrollbars, so nothing here would ever move with
// them hidden; these journeys see the scrollbars of a desktop browser.
test.use({
  launchOptions: {
    args: ["--disable-dev-shm-usage"],
    ignoreDefaultArgs: ["--hide-scrollbars"],
  },
});

test("a project page keeps its place when its content starts to scroll", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 2000 });
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Garden" })
    .getByRole("button", { name: "Open Garden" })
    .click();
  const main = page.locator("main.main");
  const tabs = page.locator(".project-tabs");
  await expect(tabs.getByRole("tab", { name: "Operations" })).toBeVisible();
  const scrolls = () =>
    main.evaluate((el) => el.scrollHeight > el.clientHeight);
  const place = async () => {
    const box = (await tabs.boundingBox())!;
    return [box.x, box.width];
  };
  expect(await scrolls()).toBe(false);
  const tall = await place();
  // A window shorter than the page brings the scrollbar, as a tab whose
  // content grows past the window does.
  await page.setViewportSize({ width: 1440, height: 300 });
  await expect.poll(scrolls).toBe(true);
  expect(await place()).toEqual(tall);
});

test("wide conversation content stays inside the conversation without horizontal scroll", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  const longToken = "superlongunbrokentoken_".repeat(4) + "end";
  const createSession = async (prompt: string, requestId: string) => {
    const res = await request.post("/api/sessions", {
      headers,
      data: { projectId: project.id, prompt, mode: "plan", requestId },
    });
    expect(res.ok(), await res.text()).toBe(true);
    return await res.json();
  };
  const referenced = await createSession(longToken, "scroll-referenced");
  const session = await createSession(
    "Wide content conversation",
    "scroll-main",
  );

  const wideSvgUrl = "/test-wide-image.svg";
  await page.route("**/test-wide-image.svg", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="80"><rect width="1200" height="80" fill="#888"/></svg>',
    }),
  );
  const wideTable = [
    "| ColumnOneHeader | ColumnTwoHeader | ColumnThreeHeader | ColumnFourHeader | ColumnFiveHeader | ColumnSixHeader | ColumnSevenHeader |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| alpha-value | beta-value | gamma-value | delta-value | epsilon-value | zeta-value | eta-value |",
  ].join("\n");
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 60_000).toISOString();
  const middle = new Date(Date.now() - 30_000).toISOString();

  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    const response = await route.fetch();
    const view = await response.json();
    const execDone = "exec-done-scroll";
    const execLive = "exec-live-scroll";
    const attachmentId = "att-long-name";
    view.session.activeExecutionId = execLive;
    view.session.status = "working";
    view.artifacts = [
      ...view.artifacts,
      {
        id: attachmentId,
        artifactId: attachmentId,
        projectId: project.id,
        sessionId: session.id,
        kind: "attachment",
        name: `${longToken}.png`,
        mime: "image/png",
        version: 1,
        createdAt: earlier,
        updatedAt: earlier,
      },
    ];
    view.artifactIndex = [
      ...view.artifactIndex,
      {
        id: "art-wide-1",
        artifactId: "art-wide",
        kind: "document",
        name: `published_${longToken}.md`,
        mime: "text/markdown",
        version: 1,
        executionId: execDone,
        createdAt: now,
      },
    ];
    view.executions = [
      {
        id: execDone,
        projectId: project.id,
        sessionId: session.id,
        kind: "turn",
        status: "succeeded",
        harness: "codex",
        model: "gpt-5",
        actualModel: "gpt-5-codex",
        attempt: 1,
        createdAt: earlier,
        updatedAt: middle,
      },
      {
        id: execLive,
        projectId: project.id,
        sessionId: session.id,
        kind: "turn",
        status: "running",
        harness: "codex",
        model: "gpt-5",
        attempt: 1,
        progress: `Running curl -fsSL https://example.com/${longToken}/download`,
        createdAt: now,
        updatedAt: now,
      },
    ];
    view.checkpoints = [
      ...view.checkpoints,
      {
        id: "cp-main-update",
        projectId: project.id,
        sessionId: session.id,
        label: `Updated to main/${longToken}`,
        revision: "abcdef1234567",
        update: {
          kind: "after",
          branch: `main/${longToken}`,
          from: "0000000",
          to: "abcdef1234567",
          commits: 2,
        },
        createdAt: middle,
        updatedAt: middle,
      },
    ];
    view.messages = [
      {
        id: "msg-user-wide",
        projectId: project.id,
        sessionId: session.id,
        role: "user",
        content: `Check https://example.com/${longToken}`,
        attachments: [attachmentId],
        origin: { kind: "workspace", sessionId: referenced.id },
        focus: { sessionId: referenced.id },
        untrusted: [
          {
            label: `log_${longToken}.txt`,
            text: `stderr: ${longToken}`,
          },
        ],
        state: "complete",
        intent: "discuss",
        createdAt: earlier,
        updatedAt: earlier,
      },
      {
        id: "msg-report-wide",
        projectId: project.id,
        sessionId: session.id,
        role: "user",
        content: "Sub-session report",
        attachments: [],
        report: true,
        reports: [
          {
            sessionId: referenced.id,
            title: longToken,
            outcome: "finished",
            gist: `Finished ${longToken}`,
            detail: "Done",
          },
        ],
        state: "complete",
        intent: "discuss",
        createdAt: middle,
        updatedAt: middle,
      },
      {
        id: "msg-assistant-wide",
        projectId: project.id,
        sessionId: session.id,
        role: "assistant",
        executionId: execDone,
        content: [
          wideTable,
          "",
          `![Wide diagram](${wideSvgUrl})`,
          "",
          "```",
          `${longToken}                                        `,
          "```",
          "",
          "> > > > > Deeply nested quote with " + longToken,
        ].join("\n"),
        attachments: [],
        state: "complete",
        intent: "discuss",
        createdAt: now,
        updatedAt: now,
      },
    ];
    view.actions = [
      {
        id: "act-wide-1",
        projectId: project.id,
        sessionId: session.id,
        executionId: execDone,
        action: "session.start",
        title: `Started session ${longToken}`,
        target: { sessionId: referenced.id },
        createdAt: now,
        updatedAt: now,
      },
    ];
    await route.fulfill({ response, json: view });
  });

  await page.goto(`/?session=${session.id}`);
  const scroll = page.locator(".conversation-scroll");
  const tableWrap = scroll.locator(".markdown-table");
  const img = scroll.locator(".message-content img");
  await expect(tableWrap).toBeVisible();
  await expect(scroll.locator(".agent-progress")).toContainText("Running curl");
  await expect(img).toBeVisible();
  await expect
    .poll(() =>
      img.evaluate((el) => {
        const image = el as HTMLImageElement;
        return image.complete && image.naturalWidth === 1200;
      }),
    )
    .toBe(true);

  for (const [width, height] of [
    [1280, 800],
    [920, 800],
    [680, 800],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(scroll).toBeVisible();
    const metrics = await scroll.evaluate((el) => {
      const wrap = el.querySelector(".markdown-table")!;
      const image = el.querySelector(".message-content img")!;
      const content = el.querySelector(".message-content")!;
      return {
        conversationOverflow: el.scrollWidth - el.clientWidth,
        tableScrollable: wrap.scrollWidth > wrap.clientWidth,
        imageFits:
          image.getBoundingClientRect().width > 100 &&
          image.getBoundingClientRect().width <=
            content.getBoundingClientRect().width + 1,
      };
    });
    expect(
      metrics.conversationOverflow,
      `conversation overflow at ${width}x${height}`,
    ).toBeLessThanOrEqual(0);
    expect(metrics.tableScrollable, `table scroll at ${width}x${height}`).toBe(
      true,
    );
    expect(metrics.imageFits, `image fit at ${width}x${height}`).toBe(true);
  }
});

test("a session header stays within the page at tablet widths", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  const res = await request.post("/api/sessions", {
    headers,
    data: {
      projectId: project.id,
      prompt: "Tablet header check with a long session title",
      mode: "build",
      requestId: "scroll-tablet-header",
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  const session = await res.json();

  await page.goto(`/?session=${session.id}`);
  await expect(page.locator(".session-header h1")).toBeVisible();

  for (const width of [620, 680, 760, 850]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - window.innerWidth,
      main:
        document.querySelector(".main")!.scrollWidth -
        document.querySelector(".main")!.clientWidth,
    }));
    expect(overflow.page, `page overflow at ${width}px`).toBeLessThanOrEqual(0);
    expect(overflow.main, `main overflow at ${width}px`).toBeLessThanOrEqual(0);
    const menu = page.getByLabel("Session actions", { exact: true });
    await expect(menu).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Merge to main", exact: true }),
    ).toBeVisible();
  }
});

test("the session list scrollbar keeps clear of the rows' trailing buttons", async ({
  page,
}) => {
  await page.goto("/");
  const sidebar = page.locator("aside.sidebar");
  const nav = sidebar.locator("nav");
  const add = nav.getByRole("button", { name: "New session in Garden" });
  const toggle = sidebar.getByRole("button", { name: "Collapse sidebar" });
  await expect(add).toBeVisible();
  const right = async (l: typeof add) => {
    const box = (await l.boundingBox())!;
    return Math.round(box.x + box.width);
  };
  const scrolls = () => nav.evaluate((el) => el.scrollHeight > el.clientHeight);
  // Both sidebar paddings: the wide one and the narrower one below 1100px.
  for (const width of [1440, 1000]) {
    // Unscrolled, the + lines up with the collapse button above it.
    await page.setViewportSize({ width, height: 2000 });
    await expect.poll(scrolls).toBe(false);
    expect(await right(add)).toBe(await right(toggle));
    // A window shorter than the list makes it scroll.
    await page.setViewportSize({ width, height: 320 });
    await expect.poll(scrolls).toBe(true);
    const clearance = await nav.evaluate((el) => {
      const scrollport =
        el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
      const trailing = Math.max(
        ...[...el.querySelectorAll("button")].map(
          (b) => b.getBoundingClientRect().right,
        ),
      );
      return scrollport - trailing;
    });
    // An overlay scrollbar (macOS) draws inside the scrollport's edge, so the
    // rows leave room for one there; a classic one sits outside it.
    expect(clearance).toBeGreaterThanOrEqual(8);
    expect(
      await sidebar.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(0);
  }
});

test("settings dialog scrollbars keep clear of controls without horizontal overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.locator("dialog.settings-dialog");
  await expect(dialog).toBeVisible();
  const nav = dialog.locator(".settings-nav");
  const panel = dialog.locator(".settings-panel");
  const tabs = nav.locator('[role="tab"]');

  const minClearance = (root: HTMLElement, selector: string) => {
    const edge =
      root.getBoundingClientRect().left + root.clientLeft + root.clientWidth;
    const rects = [...root.querySelectorAll<HTMLElement>(selector)]
      .filter((el) => el.getClientRects().length)
      .map((el) => el.getBoundingClientRect().right);
    return rects.length ? edge - Math.max(...rects) : Infinity;
  };

  let scrolledPanels = 0;
  const count = await tabs.count();
  for (let i = 0; i < count; i++) {
    await tabs.nth(i).click();
    const overflows = await panel.evaluate(
      (el) => el.scrollHeight > el.clientHeight,
    );
    if (overflows) {
      scrolledPanels++;
      const clearance = await panel.evaluate(
        minClearance,
        "button, select, input, textarea, a[href], summary",
      );
      expect(clearance).toBeGreaterThanOrEqual(12);
    }
    expect(
      await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(0);
  }
  expect(scrolledPanels).toBeGreaterThan(0);

  // A short window makes the category list scroll as well.
  await page.setViewportSize({ width: 1280, height: 320 });
  await expect
    .poll(() => nav.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);
  const navClearance = await nav.evaluate(minClearance, '[role="tab"]');
  expect(navClearance).toBeGreaterThanOrEqual(10);
  const gapToPanel = await dialog.evaluate((el) => {
    const panelLeft = el
      .querySelector(".settings-panel")!
      .getBoundingClientRect().left;
    const maxTabRight = Math.max(
      ...[
        ...el.querySelectorAll<HTMLElement>('.settings-nav [role="tab"]'),
      ].map((b) => b.getBoundingClientRect().right),
    );
    return panelLeft - maxTabRight;
  });
  expect(gapToPanel).toBeGreaterThan(0);
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(0);
});

test("launcher results scrollbar keeps clear of rows without horizontal overflow", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  for (let i = 0; i < 8; i++) {
    const res = await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: `Launcher scroll item ${i}`,
        mode: "plan",
        requestId: `launcher-scroll-${i}`,
      },
    });
    expect(res.ok(), await res.text()).toBe(true);
  }

  await page.setViewportSize({ width: 1280, height: 420 });
  await page.goto("/");
  await page.getByRole("button", { name: "Search or start" }).click();
  const dialog = page.locator("dialog[open]");
  const results = dialog.locator(".switch-results");
  await expect(results).toBeVisible();
  await expect
    .poll(() => results.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);

  const clearance = await results.evaluate((el) => {
    const edge =
      el.getBoundingClientRect().left + el.clientLeft + el.clientWidth;
    const trailing = Math.max(
      ...[...el.querySelectorAll<HTMLElement>("button, kbd")]
        .filter((node) => node.getClientRects().length)
        .map((node) => node.getBoundingClientRect().right),
    );
    return edge - trailing;
  });
  expect(clearance).toBeGreaterThanOrEqual(12);
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(0);
});
