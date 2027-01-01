import { test, expect } from "./fixtures.ts";
import type { Page } from "@playwright/test";
import {
  LAUNCHER,
  loaded,
  openLauncher,
  scrollTo,
} from "./workbench-helpers.ts";

/**
 * Drags one finger from `from` to `to` in eight steps, as a phone sends it,
 * and lifts it unless told to hold.
 */
async function touchSwipe(
  page: Page,
  from: [number, number],
  to: [number, number],
  release = true,
) {
  const cdp = await page.context().newCDPSession(page);
  const point = ([x, y]: [number, number]) => [{ x, y }];
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: point(from),
  });
  for (let i = 1; i <= 8; i++)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: point([
        from[0] + ((to[0] - from[0]) * i) / 8,
        from[1] + ((to[1] - from[1]) * i) / 8,
      ]),
    });
  if (release)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  return cdp;
}

/**
 * Lands a second finger at `at` while the first, held after `touchSwipe`,
 * stays at `held`, then lifts both.
 */
async function secondFinger(
  cdp: Awaited<ReturnType<typeof touchSwipe>>,
  held: [number, number],
  at: [number, number],
) {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      { x: held[0], y: held[1], id: 0 },
      { x: at[0], y: at[1], id: 1 },
    ],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

test("narrow screen tabs and keyboard switcher keep both workbench panels usable", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  await request.post("/api/sessions", {
    headers,
    data: {
      projectId: project.id,
      prompt: "Garden mobile session",
      mode: "build",
      requestId: "garden-mobile-session",
    },
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await openLauncher(page);
  await page.getByLabel(LAUNCHER, { exact: true }).fill("garden mobile");
  await page.getByLabel(LAUNCHER, { exact: true }).press("Enter");
  await expect(
    page.getByRole("button", { name: /pin supporting panel/i }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  await page
    .locator(".mobile-tabs")
    .getByRole("tab", { name: "Artifacts", exact: true })
    .click();
  await expect(
    page.getByLabel("Supporting panel", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Merge to main", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Session actions", { exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Review this", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .locator(".mobile-tabs")
    .getByRole("tab", { name: "Conversation" })
    .click();
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  // The sidebar is a drawer on narrow screens, opened from the header.
  const nav = page.getByRole("navigation", { name: "Projects and sessions" });
  await expect(nav).toBeHidden();
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await expect(nav).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(nav).toBeHidden();
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await nav
    .getByRole("button", { name: "Think through a writing tool", exact: true })
    .click();
  await expect(nav).toBeHidden();
  await expect(
    page.getByRole("heading", { name: "Think through a writing tool" }),
  ).toBeVisible();
  // Workbench at the top of the drawer goes home and closes the drawer, even
  // from the home page itself.
  const home = page.getByRole("heading", { name: "Workbench", level: 1 });
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await page.getByRole("button", { name: "Workbench", exact: true }).click();
    await expect(nav).toBeHidden();
    await expect(home).toBeVisible();
  }
});

test.describe("touch input", () => {
  test.use({ hasTouch: true });

  for (const width of [390, 1024]) {
    test(`Return inserts newlines and buttons submit at ${width}px`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/");
      await openLauncher(page);
      const dialog = page.getByRole("dialog");
      const prompt = dialog.getByRole("combobox", { name: LAUNCHER });
      await expect(prompt).toHaveCSS("font-size", "16px");
      await expect(dialog.getByLabel("Project", { exact: true })).toHaveCSS(
        "font-size",
        "16px",
      );
      await prompt.fill(`Touch prompt ${width}`);
      await prompt.press("Enter");
      await page.keyboard.type("Second line");
      await expect(prompt).toHaveValue(`Touch prompt ${width}\nSecond line`);
      await expect(dialog).toBeVisible();
      await dialog.getByRole("option", { name: /Start in Workspace:/ }).click();
      await expect(dialog).not.toBeVisible();
      const state = await (await request.get("/api/state")).json();
      const session = state.sessions.find((s: { title: string }) =>
        s.title.includes(`Touch prompt ${width}`),
      );
      expect(session).toBeTruthy();
      const details = () =>
        request.get(`/api/sessions/${session.id}`).then((r) => r.json());
      const before = await details();
      expect(before.messages.at(-1).content).toBe(
        `Touch prompt ${width}\nSecond line`,
      );
      const message = page.getByLabel("Message", { exact: true });
      await expect(message).toHaveCSS("font-size", "16px");
      await message.fill("First line");
      await message.press("Enter");
      await page.keyboard.type("Second line");
      await expect(message).toHaveValue("First line\nSecond line");
      expect((await details()).messages.length).toBe(before.messages.length);
      await page
        .locator(".composer")
        .getByRole("button", { name: /^(Send|Queue)$/ })
        .click();
      await expect(message).toHaveValue("");
      // A phone hands focus to the conversation so the composer collapses and
      // the keyboard closes; wider screens keep typing.
      if (width <= 600)
        await expect(page.locator(".conversation-scroll")).toBeFocused();
      else await expect(message).toBeFocused();
      const after = await details();
      expect(after.messages.length).toBe(before.messages.length + 1);
      expect(after.messages.at(-1).content).toBe("First line\nSecond line");
    });
  }
});

test.describe("phone composer", () => {
  test.use({ hasTouch: true });

  async function mockKeyboard(page: Page) {
    // Stands in for Safari's keyboard: only the test decides what is reported.
    await page.addInitScript(() => {
      const scale = window.visualViewport!.scale,
        viewport = new EventTarget();
      let keyboard = 0;
      Object.defineProperties(viewport, {
        height: { get: () => window.innerHeight - keyboard },
        offsetTop: { get: () => 0 },
        scale: { get: () => scale },
      });
      Object.defineProperty(window, "visualViewport", {
        get: () => viewport,
      });
      Object.assign(window, {
        keyboard(height: number, report: boolean) {
          keyboard = height;
          if (report) viewport.dispatchEvent(new Event("resize"));
        },
      });
    });
    return (height: number, report = true) =>
      page.evaluate(
        ([height, report]) =>
          (
            window as unknown as {
              keyboard: (height: number, report: boolean) => void;
            }
          ).keyboard(height as number, report as boolean),
        [height, report] as const,
      );
  }

  test("opening the keyboard follows the latest message only from the bottom", async ({
    page,
  }) => {
    const setKeyboard = await mockKeyboard(page);
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    const message = page.getByLabel("Message", { exact: true });
    const conversation = page.locator(".conversation-scroll");
    const jump = page.getByRole("button", { name: "Jump to latest" });
    await message.blur();
    await conversation.evaluate((el) => {
      el.prepend(
        Object.assign(document.createElement("div"), {
          style: "height: 2000px",
        }),
      );
    });
    await scrollTo(conversation);
    await message.tap();
    await setKeyboard(140);
    const gap = () =>
      conversation.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
    await expect.poll(gap).toBeLessThan(2);
    // A small scroll adjustment can arrive before the next resize observer.
    await conversation.evaluate((el) => {
      (window as any).keyboard(300, true);
      el.scrollTop -= 1;
      el.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(gap).toBeLessThan(2);
    await expect(jump).toBeHidden();

    await message.blur();
    await setKeyboard(0);
    await expect(page.locator(".composer")).toHaveClass(/collapsed/);
    await scrollTo(conversation, 250);
    await expect(jump).toBeVisible();
    await expect(jump).toHaveText("");
    await message.tap();
    await setKeyboard(300);
    await expect(jump).toBeVisible();
    expect(await conversation.evaluate((el) => el.scrollTop)).toBe(250);
  });

  test("closing leaves the composer at the bottom when Safari's keyboard reports go missing", async ({
    page,
  }) => {
    const setKeyboard = await mockKeyboard(page);
    await page.setViewportSize({ width: 390, height: 700 });
    await page.clock.install();
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    const composer = page.locator(".composer");
    const message = page.getByLabel("Message", { exact: true });
    const conversation = page.locator(".conversation-scroll");
    const below = async () =>
      700 -
      (await composer.boundingBox())!.y -
      (await composer.boundingBox())!.height;
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    const resting = await below();

    // The closing keyboard reports a part-way size and never the final one.
    await message.tap();
    await setKeyboard(300);
    await expect.poll(below).toBeGreaterThan(300);
    await conversation.evaluate((el: HTMLElement) => el.focus());
    await expect(composer).toHaveClass(/collapsed/);
    await setKeyboard(120);
    await setKeyboard(0, false);
    await expect.poll(below).toBe(resting);

    // While the message is in use, sliding the page is Safari's to do, even
    // before it reports the keyboard.
    await page.addStyleTag({ content: "html { min-height: 200vh }" });
    await message.tap();
    await page.evaluate(() => window.scrollTo(0, 200));
    await message.evaluate((el) => {
      el.blur();
      el.focus();
    });
    // Past the last look a closing keyboard is given.
    await page.clock.fastForward(700);
    expect(await page.evaluate(() => window.scrollY)).toBe(200);

    // The page is left slid up after the keyboard went, and returns by itself.
    await setKeyboard(300);
    await conversation.evaluate((el: HTMLElement) => el.focus());
    await setKeyboard(0);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect.poll(below).toBe(resting);
  });

  test("collapses to one line away from the message and keeps its main button", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    const composer = page.locator(".composer");
    const message = page.getByLabel("Message", { exact: true });
    const mode = composer.getByRole("button", { name: /^Turn mode:/ });
    const send = composer.getByRole("button", { name: /^(Send|Queue)$/ });
    const height = async () => (await composer.boundingBox())!.height;
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    await expect(mode).toBeHidden();
    await expect(send).toBeHidden();
    expect(await height()).toBeLessThan(60);
    const preview = composer.locator(".composer-preview");
    await expect(preview).toHaveText("Discuss an idea or ask for a change…");
    await expect(preview).toHaveCSS("text-overflow", "ellipsis");
    // It sits on the bar's one line, not below it.
    expect((await preview.boundingBox())!.height).toBeLessThan(40);

    // Opening the composer keeps a long conversation on its newest message.
    const conversation = page.locator(".conversation-scroll");
    await conversation.evaluate((el) =>
      el.prepend(
        Object.assign(document.createElement("div"), {
          style: "height: 2000px",
        }),
      ),
    );
    await scrollTo(conversation);
    await message.tap();
    await expect(composer).not.toHaveClass(/collapsed/);
    await expect(message).toBeFocused();
    const expanded = await height();
    expect(expanded).toBeGreaterThan(80);
    await expect
      .poll(() =>
        conversation.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2,
        ),
      )
      .toBe(true);
    await expect(preview).toHaveCount(0);
    // On a narrower phone the placeholder wraps; typing must not shrink the box.
    await page.setViewportSize({ width: 300, height: 700 });
    const messageHeight = async () => (await message.boundingBox())!.height;
    await expect.poll(messageHeight).toBeGreaterThan(50);
    const empty = await messageHeight();
    await message.fill("a");
    expect(await messageHeight()).toBe(empty);
    await message.fill("");
    expect(await messageHeight()).toBe(empty);
    await page.setViewportSize({ width: 390, height: 700 });
    await expect.poll(messageHeight).toBeLessThan(empty);
    // Switching the mode before typing keeps the composer open for the draft.
    const before = await mode.getAttribute("aria-label");
    await mode.tap();
    await expect(mode).not.toHaveAttribute("aria-label", before!);
    await expect(message).toBeFocused();
    await expect(composer).not.toHaveClass(/collapsed/);

    await message.fill("One\nTwo\nThree\nFour\nFive\nSix");
    await expect.poll(messageHeight).toBe(70);

    // A draft collapses too, beside the button that sends it.
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    await expect(send).toBeVisible();
    await expect(mode).toBeHidden();
    expect(await height()).toBeLessThan(60);
    // One line of it, ending in an ellipsis because there is more.
    await expect(preview).toHaveText("One Two Three Four Five Six");
    expect(
      await preview.evaluate((el) => el.scrollWidth > el.clientWidth),
    ).toBe(true);
    // Opening it again puts the caret after the draft, wherever the tap lands.
    await message.tap({ position: { x: 8, y: 8 } });
    await expect(composer).not.toHaveClass(/collapsed/);
    await expect(message).toBeFocused();
    expect(
      await message.evaluate((el: HTMLTextAreaElement) => [
        el.selectionStart,
        el.selectionEnd,
        el.value.length,
      ]),
    ).toEqual([27, 27, 27]);
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    const state = await (await request.get("/api/state")).json();
    const session = state.sessions.find(
      (s: { title: string }) => s.title === "Explore a better garden planner",
    );
    const messages = async () =>
      (await (await request.get(`/api/sessions/${session.id}`)).json())
        .messages;
    const count = (await messages()).length;
    await send.tap();
    await expect(message).toHaveValue("");
    await expect(composer).toHaveClass(/collapsed/);
    expect((await messages()).length).toBe(count + 1);
    expect((await messages()).at(-1).content).toBe(
      "One\nTwo\nThree\nFour\nFive\nSix",
    );
    // Sending from the open composer hands focus to the conversation, which
    // collapses the composer and closes the touch keyboard.
    await message.tap();
    await message.fill("A follow-up");
    await expect(composer).not.toHaveClass(/collapsed/);
    await send.tap();
    await expect(message).toHaveValue("");
    await expect(conversation).toBeFocused();
    await expect(composer).toHaveClass(/collapsed/);
    expect((await messages()).at(-1).content).toBe("A follow-up");
    // A send that fails keeps the draft and the keyboard to retry.
    const failing = `**/api/sessions/${session.id}/messages`;
    await page.route(failing, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 503, json: { error: "Try again" } })
        : route.fallback(),
    );
    await message.tap();
    await message.fill("Not sent");
    await send.tap();
    await expect(page.getByText("Try again", { exact: true })).toBeVisible();
    await expect(message).toBeFocused();
    await expect(message).toHaveValue("Not sent");
    await expect(composer).not.toHaveClass(/collapsed/);
    await page.unroute(failing);
    await message.fill("");
    await message.evaluate((el) => el.blur());
    // The queued turn can be stopped without opening the composer.
    await composer.getByRole("button", { name: "Stop", exact: true }).tap();
    await expect(
      composer.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
    await expect(composer).toHaveClass(/collapsed/);
  });
});

test.describe("phone new session", () => {
  test.use({ hasTouch: true });

  test("starts new work in an empty conversation that keeps its draft and goes back", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    const heading = page.getByRole("heading", {
      name: "Explore a better garden planner",
    });
    await expect(heading).toBeVisible();
    // On a phone the drawer lists sessions; a project's + starts new work there.
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    const startIn = async (name: string) => {
      await page.getByRole("button", { name: "Open menu", exact: true }).tap();
      await expect(
        nav.getByRole("button", { name: "Search or start", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "New session", exact: true }),
      ).toHaveCount(0);
      await nav
        .getByRole("button", { name: `New session in ${name}`, exact: true })
        .tap();
      await expect(nav).toBeHidden();
    };
    await startIn("Workspace");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const draft = page.getByRole("region", { name: "New session" });
    const message = draft.getByLabel("Message", { exact: true });
    const start = draft.getByRole("button", { name: "Start", exact: true });
    const header = page.locator(".new-session .session-header");
    await expect(message).toBeFocused();
    await expect(start).toBeDisabled();
    // The header names where the work starts; there is no project picker.
    await expect(header).toContainText("Workspace");
    await expect(header.getByRole("heading")).toHaveText("New session");
    await expect(page.getByLabel("Project", { exact: true })).toHaveCount(0);
    await expect(draft).toContainText(
      "Workspace sees every project and the session you were viewing.",
    );
    await expect(
      draft.getByRole("button", { name: /^Turn mode: Build/ }),
    ).toBeVisible();
    await startIn("Garden");
    await expect(header).toContainText("Garden");
    await expect(draft).not.toContainText("Workspace sees every project");
    await expect(
      draft.getByRole("button", { name: /^Turn mode: Plan/ }),
    ).toBeVisible();
    // Return adds a line on a touch keyboard; Start sends.
    await message.fill("Plan a herb spiral");
    await message.press("Enter");
    await page.keyboard.type("with a pond");
    await expect(message).toHaveValue("Plan a herb spiral\nwith a pond");
    await expect(
      page.getByRole("region", { name: "New session" }),
    ).toBeVisible();
    // Looking at another project's page keeps the draft for later.
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await nav.getByRole("button", { name: "Notebook", exact: true }).tap();
    await expect(
      page.getByRole("heading", { name: "Notebook", level: 1 }),
    ).toBeVisible();
    await expect(draft).toHaveCount(0);
    await startIn("Garden");
    await expect(header).toContainText("Garden");
    await expect(message).toHaveValue("Plan a herb spiral\nwith a pond");
    // Closing goes back to where the owner was, and the draft waits for
    // next time.
    await page
      .getByRole("button", { name: "Close new session", exact: true })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Notebook", level: 1 }),
    ).toBeVisible();
    await page.goBack();
    await expect(heading).toBeVisible();
    await page.reload();
    await startIn("Garden");
    await expect(message).toHaveValue("Plan a herb spiral\nwith a pond");
    await expect(header).toContainText("Garden");
    // The view fits the phone, with Start above the fold.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    const bounds = (await start.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
    await start.tap();
    await expect(
      page.getByRole("heading", { name: /Plan a herb spiral/ }),
    ).toBeVisible();
    await expect(draft).toHaveCount(0);
    const state = await (await request.get("/api/state")).json();
    const session = state.sessions.find((s: { title: string }) =>
      s.title.startsWith("Plan a herb spiral"),
    );
    const details = await (
      await request.get(`/api/sessions/${session.id}`)
    ).json();
    expect(details.messages.at(-1).content).toBe(
      "Plan a herb spiral\nwith a pond",
    );
    expect(details.messages.at(-1).mode).toBe("plan");
    expect(session.projectId).toBe(
      state.projects.find((p: { name: string }) => p.name === "Garden").id,
    );
    // A started session leaves no draft behind.
    await startIn("Garden");
    await expect(message).toHaveValue("");
    // Widening the window hands new work to the launcher.
    await message.fill("Keep this in hand");
    await page.setViewportSize({ width: 1280, height: 844 });
    await expect(
      page
        .getByRole("dialog")
        .getByRole("combobox", { name: LAUNCHER, exact: true }),
    ).toHaveValue("Keep this in hand");
  });

  test("while the keyboard is up the workspace fills the visible area and keeps its header", async ({
    page,
  }) => {
    // Safari reports the keyboard through the visual viewport only.
    await page.addInitScript(() => {
      const visible = Object.assign(new EventTarget(), {
        height: innerHeight,
        width: innerWidth,
        offsetTop: 0,
        offsetLeft: 0,
        pageTop: 0,
        pageLeft: 0,
        scale: 1,
      });
      Object.defineProperty(window, "visualViewport", { value: visible });
      (window as any).keyboard = (height: number, offsetTop: number) => {
        Object.assign(visible, { height, offsetTop });
        visible.dispatchEvent(new Event("resize"));
      };
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await page
      .getByRole("button", { name: "New session in Garden", exact: true })
      .tap();
    const workspace = page.locator(".workspace");
    const header = page.locator(".new-session .session-header");
    const message = page.getByLabel("Message", { exact: true });
    await expect(message).toBeFocused();
    await page.evaluate(() => (window as any).keyboard(480, 300));
    await expect(page.locator("html")).toHaveClass(/keyboard-open/);
    await expect
      .poll(async () => await workspace.boundingBox())
      .toMatchObject({ y: 300, height: 480 });
    const top = (await header.boundingBox())!;
    expect(top.y).toBe(300);
    const box = (await message.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(780);
    // A long draft scrolls inside its box and keeps Start above the keyboard.
    await message.fill(
      Array.from({ length: 40 }, (_, i) => `Line ${i}`).join("\n"),
    );
    await page.evaluate(() => (window as any).keyboard(400, 0));
    await expect
      .poll(async () => await workspace.boundingBox())
      .toMatchObject({ y: 0, height: 400 });
    const start = page.getByRole("button", { name: "Start", exact: true });
    const bounds = (await start.boundingBox())!;
    expect(bounds.y).toBeGreaterThanOrEqual(
      (await header.boundingBox())!.height,
    );
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(400);
    const field = (await message.boundingBox())!;
    expect(field.height).toBeGreaterThanOrEqual(25);
    expect(field.y + field.height).toBeLessThanOrEqual(bounds.y);
    expect(
      await message.evaluate((el) => el.scrollHeight > el.clientHeight),
    ).toBe(true);
    await message.fill("");
    // Zooming in shrinks the visible area too, but is not the keyboard.
    await page.evaluate(() => {
      const visible = window.visualViewport as any;
      visible.scale = 2;
      (window as any).keyboard(422, 0);
    });
    await expect(page.locator("html")).not.toHaveClass(/keyboard-open/);
    await page.evaluate(() => {
      (window.visualViewport as any).scale = 1;
      (window as any).keyboard(844, 0);
    });
    await expect(page.locator("html")).not.toHaveClass(/keyboard-open/);
    await expect
      .poll(async () => (await workspace.boundingBox())?.height)
      .toBe(844);
  });

  test("a form's first field shows above the keyboard it raises, even low on a page", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const visible = Object.assign(new EventTarget(), {
        height: innerHeight,
        width: innerWidth,
        offsetTop: 0,
        offsetLeft: 0,
        pageTop: 0,
        pageLeft: 0,
        scale: 1,
      });
      Object.defineProperty(window, "visualViewport", { value: visible });
      (window as any).keyboard = (height: number, offsetTop: number) => {
        Object.assign(visible, { height, offsetTop });
        visible.dispatchEvent(new Event("resize"));
      };
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page
      .locator(".project-card", { hasText: "Garden" })
      .getByRole("button", { name: "Open Garden" })
      .tap();
    await page.getByRole("tab", { name: "Operations", exact: true }).tap();
    const panel = page.getByRole("tabpanel");
    await panel.getByRole("button", { name: "New automation" }).tap();
    const name = panel
      .getByRole("form", { name: "New automation" })
      .getByLabel("Name");
    await expect(name).toBeFocused();
    // Safari slides the page up by the keyboard's height; the workspace is
    // pinned to what stays visible, so the field must come into it.
    await page.evaluate(() => (window as any).keyboard(400, 300));
    await expect(page.locator("html")).toHaveClass(/keyboard-open/);
    await expect
      .poll(async () => {
        const box = (await name.boundingBox())!;
        return box.y >= 300 && box.y + box.height <= 700;
      })
      .toBe(true);
  });

  test("a sideways swipe opens and closes the drawer, unless something under it scrolls sideways", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Explore a better garden planner" }),
    ).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const swipe = async (
      from: [number, number],
      to: [number, number],
      release = true,
    ) => {
      const point = ([x, y]: [number, number]) => [{ x, y }];
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: point(from),
      });
      for (let i = 1; i <= 8; i++)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: point([
            from[0] + ((to[0] - from[0]) * i) / 8,
            from[1] + ((to[1] - from[1]) * i) / 8,
          ]),
        });
      if (release)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
    };
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    const dimming = () =>
      page
        .locator(".nav-backdrop")
        .evaluate((el) => Number(getComputedStyle(el).opacity));
    await expect(nav).toBeHidden();
    // Mostly upward is a scroll, not a swipe.
    await swipe([100, 500], [160, 300]);
    await expect(nav).toBeHidden();
    // A swipe right from the middle of the conversation opens it, dimming
    // the page as far as the drawer follows the finger. Focus moves into the
    // drawer without ringing a button, even from a focused field.
    await page.locator(".composer textarea").focus();
    await swipe([100, 400], [250, 400], false);
    expect(await dimming()).toBeCloseTo(0.5, 1);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(nav).toBeVisible();
    await expect(page.locator(".sidebar")).toBeFocused();
    expect(
      await page.evaluate(
        () => getComputedStyle(document.activeElement!).outlineStyle,
      ),
    ).toBe("none");
    await expect(page.locator(".sidebar")).not.toHaveClass(/dragging/);
    await expect.poll(dimming).toBe(1);
    // A swipe left on the drawer closes it.
    await swipe([250, 400], [20, 400]);
    await expect(nav).toBeHidden();
    await expect.poll(dimming).toBe(0);
    // Content that scrolls sideways keeps the swipe for itself.
    await page.locator(".conversation-scroll").evaluate((el) => {
      const pre = document.createElement("pre");
      pre.className = "wide-fixture";
      pre.style.cssText =
        "overflow-x: auto; white-space: pre; height: 200px; margin: 0";
      pre.textContent = "x".repeat(400);
      el.prepend(pre);
      el.scrollTop = 0;
    });
    const wide = (await page.locator(".wide-fixture").boundingBox())!;
    await swipe([wide.x + 40, wide.y + 100], [wide.x + 300, wide.y + 100]);
    await expect(nav).toBeHidden();
  });

  /** Opens the garden session on a phone, returning how many history
   *  entries there were before. */
  async function openGarden(page: Page) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    const before = await page.evaluate(() => history.length);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Explore a better garden planner" }),
    ).toBeVisible();
    return before;
  }

  test("a swipe from the screen's edge is left to the system's Back", async ({
    page,
  }) => {
    // In a browser, Safari and Android go back from the edges.
    const before = await openGarden(page);
    await expect
      .poll(() => page.evaluate(() => history.length))
      .toBeGreaterThan(before);
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    await touchSwipe(page, [5, 400], [250, 400]);
    await expect(nav).toBeHidden();
    await touchSwipe(page, [385, 400], [150, 400]);
    await expect(nav).toBeHidden();
    // A second finger interrupts a swipe, which goes back where it was.
    const cdp = await touchSwipe(page, [60, 400], [200, 400], false);
    await expect(page.locator(".sidebar")).toHaveClass(/dragging/);
    await secondFinger(cdp, [200, 400], [300, 600]);
    await expect(page.locator(".sidebar")).not.toHaveClass(/dragging/);
    await expect(nav).toBeHidden();
    await touchSwipe(page, [60, 400], [250, 400]);
    await expect(nav).toBeVisible();
  });

  test("the iPhone app keeps no history, so a swipe from the edge opens the drawer", async ({
    page,
  }) => {
    // With no entry to go back to, iOS offers no Back swipe in the app.
    await page.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, "standalone", {
        get: () => true,
      }),
    );
    const before = await openGarden(page);
    const artifacts = page.getByRole("tab", { name: "Artifacts", exact: true });
    await artifacts.tap();
    await expect(artifacts).toHaveAttribute("aria-selected", "true");
    expect(await page.evaluate(() => history.length)).toBe(before);
    expect(
      await page.evaluate(() => history.state?.place?.session),
    ).toBeTruthy();
    await touchSwipe(page, [5, 400], [250, 400]);
    await expect(
      page.getByRole("navigation", { name: "Projects and sessions" }),
    ).toBeVisible();
  });

  test("on a phone a swipe right in Settings goes back to its categories and then out of it", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await loaded(page);
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await page.getByRole("button", { name: "Settings", exact: true }).tap();
    const dialog = page.getByRole("dialog");
    const list = dialog.getByRole("tablist", { name: "Settings categories" });
    const back = dialog.getByRole("button", { name: "Settings", exact: true });
    const openAccounts = async () => {
      await dialog.getByRole("tab", { name: "Accounts" }).tap();
      await expect(list).toBeHidden();
      await expect(back).toBeVisible();
    };
    // Swipes start on the category's text, clear of its fields.
    const text = async () => {
      const box = (await dialog
        .locator(".settings-panel h3:visible")
        .first()
        .boundingBox())!;
      return [box.x + 20, box.y + box.height / 2] as [number, number];
    };
    const settingsTitle = page.locator(".settings-dialog > header h2");
    const titleBox = (await settingsTitle.boundingBox())!;
    await openAccounts();
    // A category is a page of its own, whose header hides Settings' own. Its
    // way back reads as that title, in the same place, with a chevron.
    await expect(settingsTitle).toBeHidden();
    const backBox = (await back.boundingBox())!;
    expect(backBox.x + backBox.width).toBeCloseTo(
      titleBox.x + titleBox.width,
      0,
    );
    expect(backBox.y + backBox.height / 2).toBeCloseTo(
      titleBox.y + titleBox.height / 2,
      0,
    );
    // The category, header and all, follows the finger over the list
    // beneath, which comes in from the left, dimmed; and let go slowly
    // short of the way, it springs back.
    let [x, y] = await text();
    const cdp = await touchSwipe(page, [x, y], [x + 100, y], false);
    await expect(list).toBeVisible();
    await expect(settingsTitle).toBeVisible();
    expect((await back.boundingBox())!.x - backBox.x).toBeCloseTo(100, 0);
    expect(await list.evaluate((el) => el.style.transform)).toMatch(
      /^translateX\(-\d/,
    );
    const dim = Number(
      await dialog.locator(".settings-dim").evaluate((el) => el.style.opacity),
    );
    expect(dim).toBeGreaterThan(0);
    expect(dim).toBeLessThan(1);
    // The finger's speed counts from its landing: 100px in over 200 ms is slow.
    await page.waitForTimeout(250);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(list).toBeHidden();
    await expect(back).toBeVisible();
    await expect(settingsTitle).toBeHidden();
    // A second finger interrupts it, and it slides back into place.
    const held = await touchSwipe(page, [x, y], [x + 120, y], false);
    await expect(list).toBeVisible();
    await secondFinger(held, [x + 120, y], [x, y + 200]);
    await expect(list).toBeHidden();
    await expect
      .poll(() =>
        dialog.locator(".settings-panel").evaluate((el) => el.style.transform),
      )
      .toBe("");
    expect(
      await dialog
        .locator(".settings-nav")
        .evaluate((el) => el.style.transform),
    ).toBe("");
    await expect(dialog.locator(".settings-form")).not.toHaveClass(
      /swiping-back/,
    );
    // Farther, it goes back to the list.
    await touchSwipe(page, [x, y], [x + 250, y]);
    await expect(back).toBeHidden();
    await expect(list).toBeVisible();
    // Android's Back, which cancels the dialog, steps back before closing.
    await openAccounts();
    const androidBack = () =>
      dialog.evaluate((el) =>
        el.dispatchEvent(new Event("cancel", { cancelable: true })),
      );
    await androidBack();
    await expect(list).toBeVisible();
    await expect(dialog).toBeVisible();
    await androidBack();
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await page.getByRole("button", { name: "Settings", exact: true }).tap();
    await expect(list).toBeVisible();
    // On the list, a swipe takes Settings away.
    await touchSwipe(page, [100, 300], [350, 300]);
    await expect(dialog).toBeHidden();
  });

  test("dragging in the open drawer scrolls its list, never the page behind it", async ({
    page,
  }) => {
    // Short enough that the session list overflows the drawer.
    await page.setViewportSize({ width: 390, height: 420 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Explore a better garden planner" }),
    ).toBeVisible();
    const conversation = page.locator(".conversation-scroll");
    // Long enough to scroll, and scrolled partway so it could go either way.
    const reading = await conversation.evaluate((el) => {
      const tall = document.createElement("div");
      tall.style.height = "3000px";
      el.append(tall);
      el.scrollTop = 1000;
      return el.scrollTop;
    });
    expect(reading).toBe(1000);
    await page.getByRole("button", { name: "Open menu" }).tap();
    const list = page.getByRole("navigation", {
      name: "Projects and sessions",
    });
    await expect(list).toBeVisible();
    await expect(page.locator(".nav-backdrop")).toHaveClass(/open/);
    // Behind the open drawer the page takes no focus, and nothing in it scrolls.
    await expect(page.locator("main")).toHaveAttribute("inert");
    await expect(conversation).toHaveCSS("overflow-y", "hidden");
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
      true,
    );
    // The drawer itself never scrolls: its list is the one scroll area.
    expect(
      await page
        .locator(".sidebar")
        .evaluate((el) => el.scrollHeight <= el.clientHeight),
    ).toBe(true);
    const cdp = await page.context().newCDPSession(page);
    // Whether the page cancelled a drag's moves, so the browser scrolled nothing.
    await page.evaluate(() =>
      addEventListener("touchmove", (e) => {
        if (e.defaultPrevented) document.body.dataset.held = "";
      }),
    );
    // A finger drag straight up or down, left to settle any fling. It tells
    // whether the page held the drag still.
    const drag = async (x: number, y: number, distance: number) => {
      await page.evaluate(() => delete document.body.dataset.held);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y }],
      });
      for (let i = 1; i <= 10; i++)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: y + (distance * i) / 10 }],
        });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      // Settled once nothing has scrolled for 100 ms.
      return page.evaluate(async () => {
        let scrolled = true;
        const note = () => (scrolled = true);
        addEventListener("scroll", note, true);
        while (scrolled) {
          scrolled = false;
          await new Promise((done) => setTimeout(done, 100));
        }
        removeEventListener("scroll", note, true);
        return "held" in document.body.dataset;
      });
    };
    // Measure once the drawer has slid fully in.
    await expect
      .poll(async () => (await page.locator(".sidebar").boundingBox())?.x)
      .toBe(0);
    const box = (await list.boundingBox())!;
    // At its top the list can't follow a drag down, so that is held still.
    expect(await drag(box.x + 60, box.y + 20, 200)).toBe(true);
    // Up on the list scrolls the list to its end, and on past the end the
    // drag is held instead of moving the page behind.
    const end = (el: Element) =>
      el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    expect(await drag(box.x + 60, box.y + box.height - 20, -200)).toBe(false);
    expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await list.evaluate(end)).toBe(true);
    expect(await drag(box.x + 60, box.y + box.height - 20, -200)).toBe(true);
    expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
    // Down on the list scrolls it back.
    expect(await drag(box.x + 60, box.y + 20, 200)).toBe(false);
    expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
    // Anywhere else, on the drawer's heading and footer or on the dimmed page
    // beside it, the drag is held still.
    const heading = (await page.locator(".sidebar-heading").boundingBox())!;
    const footer = (await page.locator(".sidebar footer").boundingBox())!;
    const elsewhere = async () => {
      expect(
        await drag(heading.x + 60, heading.y + heading.height / 2, 150),
      ).toBe(true);
      expect(await drag(footer.x + 60, footer.y + 10, -100)).toBe(true);
      expect(await drag(370, 300, -150)).toBe(true);
      expect(await drag(370, 100, 150)).toBe(true);
    };
    await elsewhere();
    expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
    await expect(list).toBeVisible();
    // Closed, the page is usable again and scrolls on from where it was.
    await page.locator(".nav-backdrop").tap({ position: { x: 370, y: 200 } });
    await expect(list).toBeHidden();
    await expect(page.locator("main")).not.toHaveAttribute("inert");
    await expect(conversation).toHaveCSS("overflow-y", "auto");
    expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
    expect(await drag(200, 300, -150)).toBe(false);
    expect(await conversation.evaluate((el) => el.scrollTop)).toBeGreaterThan(
      reading,
    );
    // The home page, which scrolls as a whole, holds still behind the drawer
    // the same way.
    await page.getByRole("button", { name: "Open menu" }).tap();
    await page.getByRole("button", { name: "Workbench", exact: true }).tap();
    await expect(
      page.getByRole("heading", { name: "Workbench", level: 1 }),
    ).toBeVisible();
    const main = page.locator("main");
    expect(await main.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
      true,
    );
    await page.getByRole("button", { name: "Open menu" }).tap();
    await expect
      .poll(async () => (await page.locator(".sidebar").boundingBox())?.x)
      .toBe(0);
    await expect(main).toHaveCSS("overflow-y", "hidden");
    await elsewhere();
    expect(await main.evaluate((el) => el.scrollTop)).toBe(0);
    // On a taller screen the list fits without scrolling, so a drag on it
    // either way is held too.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await list.evaluate((el) => el.scrollHeight <= el.clientHeight),
    ).toBe(true);
    const fits = (await list.boundingBox())!;
    expect(await drag(fits.x + 60, fits.y + fits.height / 2, -150)).toBe(true);
    expect(await drag(fits.x + 60, fits.y + fits.height / 2, 150)).toBe(true);
    expect(await main.evaluate((el) => el.scrollTop)).toBe(0);
  });
});

test.describe("compact screens", () => {
  test.use({ hasTouch: true });

  test("a phone continues an archived session by sending from its message box", async ({
    baseURL,
    page,
    request,
  }) => {
    const headers = { origin: baseURL! };
    const project = await (
      await request.post("/api/projects", {
        headers,
        data: { name: "Archived on a phone" },
      })
    ).json();
    const created = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          prompt: "Finished work to continue",
          requestId: `archived-phone-${Date.now()}`,
          mode: "plan",
        },
      })
    ).json();
    // Archiving a running or queued turn is refused, so stop it first.
    await request.post(`/api/sessions/${created.id}/interrupt`, { headers });
    expect(
      (
        await request.post(`/api/sessions/${created.id}/archive`, { headers })
      ).ok(),
    ).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    // What the merge notice links to.
    await page.goto(`/?session=${created.id}`);
    await expect(
      page.getByText("This session is archived.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Sending a message restores it."),
    ).toBeVisible();
    // Resume needs a restored session, so the message box doesn't offer it.
    await expect(
      page.locator(".composer").getByRole("button", { name: "Resume" }),
    ).toHaveCount(0);
    const message = page.getByLabel("Message", { exact: true });
    await message.tap();
    await message.fill("Go ahead with the next part");
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await expect(
      page.getByText("This session is archived.", { exact: true }),
    ).toHaveCount(0);
    const view = await (
      await request.get(`/api/sessions/${created.id}`)
    ).json();
    expect(view.session.archivedAt).toBeUndefined();
    expect(
      view.messages.some(
        (m: { content: string }) => m.content === "Go ahead with the next part",
      ),
    ).toBe(true);
  });

  test("phones keep the session header to one row and switch views from one tab row", async ({
    page,
    request,
    baseURL,
  }) => {
    const headers = { origin: baseURL! };
    const state = await (await request.get("/api/state")).json();
    const project = state.projects.find((p: any) => p.name === "Garden");
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Garden header build session",
        mode: "build",
        requestId: "garden-header-build-session",
      },
    });
    // Like Safari, pressing a button does not focus it: focus leaves for the
    // page, so menus must not close on that blur before the click lands.
    await page.addInitScript(() =>
      document.addEventListener(
        "mousedown",
        (event) => {
          if ((event.target as Element).closest?.("button"))
            (document.activeElement as HTMLElement | null)?.blur();
        },
        true,
      ),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden header");
    await page
      .getByRole("option", { name: /Garden header build session/ })
      .tap();
    // Upright, then on its side.
    for (const [width, height] of [
      [390, 844],
      [844, 390],
    ]) {
      await page.setViewportSize({ width, height });
      await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
      // Merge and Archive stay beside the title; the rest moves to the menu.
      const title = page.locator(".session-header h1");
      const menu = page.getByLabel("Session actions", { exact: true });
      const kept = [
        page.getByRole("button", { name: "Merge to main", exact: true }),
        page.getByRole("button", { name: "Archive session", exact: true }),
        menu,
      ];
      const line = (await title.boundingBox())!;
      for (const control of kept) {
        await expect(control).toBeVisible();
        const box = (await control.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(32);
        expect(box.y).toBeLessThan(line.y + line.height);
        expect(box.y + box.height).toBeGreaterThan(line.y);
      }
      expect(
        (await page.locator(".session-header").boundingBox())!.height,
      ).toBeLessThan(56);
      await expect(page.locator(".heading-status .status-dot")).toBeVisible();
      await expect(
        page.getByLabel("Review actions", { exact: true }),
      ).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Project settings" }),
      ).toBeHidden();
      await menu.click();
      for (const name of [
        "Review this",
        "Review and fix",
        "Open a draft PR",
        "Project settings",
      ])
        await expect(
          page.getByRole("button", { name, exact: true }),
        ).toBeVisible();
      await expect(
        page.getByRole("button", { name: /^Model: / }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("button", { name: "Review this", exact: true }),
      ).toBeHidden();
      // Its choices act, then close the menu.
      const model = page.getByRole("button", { name: /^Model: / });
      await menu.click();
      await model.click();
      await expect(page.locator(".session-model")).toBeVisible();
      await expect(model).toBeHidden();
      await menu.click();
      await model.click();
      await expect(page.locator(".session-model")).toBeHidden();
      await menu.click();
      await page
        .getByRole("button", { name: "Project settings", exact: true })
        .click();
      // It opens the project's page on its settings; Back returns here.
      await expect(
        page.getByRole("tab", { name: "Settings", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await page.goBack();
      await expect(menu).toBeVisible();
      // A press outside the menu closes it.
      await menu.click();
      await expect(model).toBeVisible();
      await title.click();
      await expect(model).toBeHidden();
      // One row of views: the panel tabs scroll beside Conversation.
      const tabs = page.locator(".mobile-tabs");
      const context = tabs.getByRole("tab", { name: "Context", exact: true });
      await context.click();
      await expect(context).toHaveAttribute("aria-selected", "true");
      await expect(context).toBeInViewport({ ratio: 1 });
      await expect(
        page.getByLabel("Supporting panel", { exact: true }),
      ).toBeVisible();
      await expect(page.locator(".panel-tabs")).toBeHidden();
      const conversation = tabs.getByRole("tab", { name: "Conversation" });
      await expect(conversation).toBeInViewport({ ratio: 1 });
      await conversation.click();
      await expect(conversation).toHaveAttribute("aria-selected", "true");
      await expect(context).toHaveAttribute("aria-selected", "false");
      await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
  });
});

for (const [device, viewport] of [
  ["phone", { width: 390, height: 800 }],
  ["tablet", { width: 1024, height: 1366 }],
] as const) {
  test.describe(`${device} dialog focus`, () => {
    test.use({ viewport, hasTouch: true });
    test("Settings opens focused on the dialog without opening a picker", async ({
      page,
    }) => {
      await page.goto("/");
      if (device === "phone")
        await page
          .getByRole("button", { name: "Open menu", exact: true })
          .click();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect(settings).toBeVisible();
      await expect(settings).toBeFocused();
      // No field takes focus, so no keyboard or picker opens by itself.
      await expect(
        settings.locator("input:focus, select:focus, textarea:focus"),
      ).toHaveCount(0);
    });
  });
}
