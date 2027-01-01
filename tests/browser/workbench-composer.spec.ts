import { test, expect } from "./fixtures.ts";
import type { Page } from "@playwright/test";
import {
  LAUNCHER,
  loaded,
  openLauncher,
  scrollTo,
} from "./workbench-helpers.ts";

test("Enter sends chat while Shift+Enter and Ctrl+Enter insert newlines and composition does not send", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const state = await (await request.get("/api/state")).json();
  const session = state.sessions.find(
    (s: { title: string }) => s.title === "Explore a better garden planner",
  );
  const before = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("First line");
  await message.press("Shift+Enter");
  await page.keyboard.type("Second line");
  await message.press("Control+Enter");
  await expect(message).toHaveValue("First line\nSecond line\n");
  await page.keyboard.type("Third line");
  await message.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(message).toHaveValue("First line\nSecond line\nThird line");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await message.press("Enter");
  await expect(message).toHaveValue("");
  const after = await (await request.get(`/api/sessions/${session.id}`)).json();
  expect(after.messages.length).toBe(before.messages.length + 1);
  expect(after.messages.at(-1).content).toBe(
    "First line\nSecond line\nThird line",
  );
});

test("the composer grows with the draft up to its cap and keeps the newest message in view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const message = page.getByLabel("Message", { exact: true });
  const height = async () => (await message.boundingBox())!.height;
  const conversation = page.locator(".conversation-scroll");
  const atBottom = () =>
    conversation.evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2,
    );
  const oneLine = await height();
  expect(oneLine).toBeLessThan(30);
  await expect(message).toHaveCSS("resize", "none");
  // A long conversation, so following the newest message means scrolling.
  await conversation.evaluate((el) =>
    el.prepend(
      Object.assign(document.createElement("div"), {
        style: "height: 2000px",
      }),
    ),
  );
  await scrollTo(conversation);
  await message.fill("One\nTwo\nThree");
  await expect.poll(height).toBeGreaterThan(oneLine * 2.5);
  await expect.poll(atBottom).toBe(true);
  await message.fill(
    Array.from({ length: 30 }, (_, i) => `Line ${i}`).join("\n"),
  );
  await expect.poll(height).toBe(230);
  expect(
    await message.evaluate((el) => el.scrollHeight > el.clientHeight),
  ).toBe(true);
  await expect.poll(atBottom).toBe(true);
  await message.fill("");
  await expect.poll(height).toBe(oneLine);
});

test("typing in a grown composer stays at the newest message and sending returns to it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const message = page.getByLabel("Message", { exact: true });
  const conversation = page.locator(".conversation-scroll");
  const atBottom = () =>
    conversation.evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2,
    );
  // Without scroll anchoring, as in Safari, nothing hides a clamped scroll.
  await page.addStyleTag({
    content: ".conversation-scroll { overflow-anchor: none }",
  });
  await conversation.evaluate((el) =>
    el.prepend(
      Object.assign(document.createElement("div"), {
        style: "height: 2000px",
      }),
    ),
  );
  await scrollTo(conversation);
  // The reply to the send can be slower than the event that shows the message.
  let answered = () => {};
  await page.route("**/api/sessions/*/messages", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    await new Promise<void>((done) => (answered = done));
    await route.fulfill({ response });
  });
  await message.fill(
    Array.from({ length: 6 }, (_, i) => `Line ${i}`).join("\n"),
  );
  await expect.poll(atBottom).toBe(true);
  const top = await conversation.evaluate((el) => el.scrollTop);
  await message.pressSequentially("typed");
  await expect.poll(atBottom).toBe(true);
  expect(await conversation.evaluate((el) => el.scrollTop)).toBe(top);

  await message.press("Enter");
  await expect(
    conversation.locator("article.message", { hasText: "Line 5typed" }),
  ).toBeVisible();
  await expect.poll(atBottom).toBe(true);
  answered();
  await expect(message).toHaveValue("");
  await expect.poll(atBottom).toBe(true);

  // Sending also returns a reader who had scrolled up to read.
  await scrollTo(
    conversation,
    await conversation.evaluate((el) => el.scrollTop - 500),
  );
  await message.fill("Sent while reading above");
  await page.unroute("**/api/sessions/*/messages");
  await message.press("Enter");
  await expect(
    conversation.locator("article.message", {
      hasText: "Sent while reading above",
    }),
  ).toBeVisible();
  await expect.poll(atBottom).toBe(true);
});

test("the launcher shortcut focuses its box, keeps drafts, goes back to the previous session, toggles closed, and leaves the shell its keys", async ({
  page,
}) => {
  await page.goto("/");
  await loaded(page);
  const dialog = page.getByRole("dialog");
  // Browser tests run on Linux, where the shortcut is Ctrl+E, not ⌘E.
  await page.keyboard.press("Meta+e");
  await expect(dialog).not.toBeVisible();
  await page.keyboard.press("Control+e");
  await expect(
    dialog.getByRole("heading", { name: "Search or start" }),
  ).toBeVisible();
  const search = page.getByRole("combobox", { name: LAUNCHER, exact: true });
  await expect(search).toBeFocused();
  await page.keyboard.type("Draft that survives closing");
  await expect(
    dialog.getByRole("option", { name: /Start in Workspace: Draft/ }),
  ).toBeVisible();
  const target = dialog.getByLabel("Project", { exact: true });
  await target.selectOption({ label: "Notebook" });
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await page.keyboard.press("Control+e");
  await expect(search).toHaveValue("Draft that survives closing");
  // The draft keeps the project it was written for.
  await expect(target.locator("option:checked")).toHaveText("Notebook");
  await search.fill("");
  const options = dialog
    .getByRole("listbox", { name: "Sessions and new work" })
    .getByRole("option");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await search.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await search.press("ArrowUp");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await search.press("ArrowUp");
  await expect(options.last()).toHaveAttribute("aria-selected", "true");
  const title = (await options.last().locator("span").nth(1).innerText()).split(
    "\n",
  )[0];
  await search.press("Enter");
  await expect(
    page.getByRole("heading", { name: title, exact: true }),
  ).toBeVisible();
  // The launcher works from the message box and leaves out the open session.
  await page.getByLabel("Message", { exact: true }).fill("Half a thought");
  await page.getByLabel("Message", { exact: true }).press("Control+e");
  await expect(dialog).toBeVisible();
  await expect(options.filter({ hasText: title })).toHaveCount(0);
  const other = (
    await options.first().locator("span").nth(1).innerText()
  ).split("\n")[0];
  await search.press("Enter");
  await expect(
    page.getByRole("heading", { name: other, exact: true }),
  ).toBeVisible();
  // ↵ right away goes back to the session viewed before.
  await page.keyboard.press("Control+e");
  await expect(options.first()).toContainText(title);
  await search.press("Enter");
  await expect(
    page.getByRole("heading", { name: title, exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
    "Half a thought",
  );
  await page.keyboard.press("Control+e");
  await page.keyboard.press("Control+e");
  await expect(dialog).not.toBeVisible();
  await page.keyboard.press("Control+e");
  const prevented = await page.evaluate(() => {
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    document.activeElement!.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(true);
  await expect(dialog).not.toBeVisible();
  // A shell keeps Ctrl+E for the end of the line.
  const shell = await page.evaluate(() => {
    const node = document.createElement("div");
    node.className = "xterm";
    node.tabIndex = 0;
    document.body.append(node);
    const event = new KeyboardEvent("keydown", {
      key: "e",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    node.dispatchEvent(event);
    node.remove();
    return event.defaultPrevented;
  });
  expect(shell).toBe(false);
  await expect(dialog).not.toBeVisible();
});

// Scrolling that follows new content happens as it renders or when its size is
// observed, by the end of the next frame.
const frames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(done)),
      ),
  );

test("conversation updates keep the reader's scroll position and follow only at the bottom", async ({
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
      prompt: "Scroll browser journey",
      requestId: "scroll-browser-session",
    },
  });
  const session = await created.json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const paragraphs = (count: number) =>
    Array.from({ length: count }, (_, i) => `Paragraph ${i + 1}`).join("\n\n");
  const reply = (count: number, progress = `Writing ${count}`) =>
    request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: execution.leaseToken,
        progress,
        reply: paragraphs(count),
      },
    });
  // Older clients saved a pixel offset that can be far behind the live reply.
  await page.addInitScript((id) => {
    localStorage.setItem(`session:${id}`, JSON.stringify({ scroll: 100 }));
  }, session.id);
  await reply(60);
  await page.goto("/");
  await page
    .getByRole("button", { name: "Scroll browser journey", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Paragraph 60", { exact: true }),
  ).toBeVisible();
  const jump = page.getByRole("button", { name: "Jump to latest" });
  const gap = () =>
    conversation.evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
    );
  await expect.poll(gap).toBeLessThan(2);
  await expect(jump).toBeHidden();
  // Read slightly above the bottom, where updates used to snap the view down.
  const reading = await conversation.evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight - 150;
    return el.scrollTop;
  });
  await reply(60, "Checking the tests");
  await expect(page.getByText("Checking the tests")).toBeAttached();
  await reply(70);
  await expect(
    conversation.getByText("Paragraph 70", { exact: true }),
  ).toBeAttached();
  await frames(page);
  expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
  // At the bottom, new content keeps the latest reply in view.
  await jump.click();
  await expect(jump).toBeHidden();
  await reply(80);
  await expect(
    conversation.getByText("Paragraph 80", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      conversation.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      ),
    )
    .toBeLessThan(40);
  // A reader who scrolls away and back to the very same bottom follows again.
  const bottom = await conversation.evaluate((el) => el.scrollTop);
  await scrollTo(conversation, bottom - 500);
  await scrollTo(conversation, bottom);
  await reply(90);
  await expect(
    conversation.getByText("Paragraph 90", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      conversation.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      ),
    )
    .toBeLessThan(40);
  // On narrow screens, updates while another panel is shown keep the reading
  // position for when the reader returns to the conversation.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileReading = await conversation.evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight - 500;
    return el.scrollTop;
  });
  const tabs = page.locator(".mobile-tabs");
  await tabs.getByRole("tab", { name: "Artifacts", exact: true }).click();
  await expect(conversation).toBeHidden();
  await reply(90, "Working in the background");
  await expect(
    page.getByText("Working in the background", { exact: true }),
  ).toBeAttached();
  await tabs.getByRole("tab", { name: "Conversation" }).click();
  await expect(conversation).toBeVisible();
  await reply(90, "Back in view");
  await expect(page.getByText("Back in view", { exact: true })).toBeVisible();
  await frames(page);
  expect(await conversation.evaluate((el) => el.scrollTop)).toBe(mobileReading);
  await jump.click();
  await expect.poll(gap).toBeLessThan(2);
  await expect(jump).toBeHidden();

  // The keyboard shortens the viewport while reading. Scroll past the old
  // bottom but stay above the new one, then let a live reply arrive.
  const oldBottom = await conversation.evaluate((el) => el.scrollTop);
  await scrollTo(conversation, oldBottom - 200);
  await page.getByLabel("Message", { exact: true }).focus();
  await page.setViewportSize({ width: 390, height: 544 });
  await frames(page);
  const position = oldBottom + 150;
  await scrollTo(conversation, position);
  expect(await gap()).toBeGreaterThan(100);
  await reply(100);
  await expect(
    conversation.getByText("Paragraph 100", { exact: true }),
  ).toBeAttached();
  await frames(page);
  expect(await conversation.evaluate((el) => el.scrollTop)).toBe(position);
  await expect(jump).toBeVisible();
});

test("typing stays responsive with a long Markdown conversation and preserves drafts during updates", async ({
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
        prompt: "Long conversation typing",
        requestId: "long-conversation-typing",
      },
    })
  ).json();
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  const markdown = Array.from(
    { length: 8 },
    (_, i) =>
      `## Step ${i + 1}\n\nKeep **persistent sessions** and preserve the \`requestId\`.\n\n` +
      "- Inspect the current project.\n- Validate the behavior in the browser.\n\n" +
      '```ts\nconst next = { ...session, status: "ready" };\nawait save(next);\n```\n',
  ).join("\n");
  let messages: typeof view.messages = [];
  await page.route(`**/api/sessions/${session.id}`, (route) =>
    route.fulfill({ json: { ...view, messages, messageOffset: 0 } }),
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const scriptTime = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find((metric) => metric.name === "ScriptDuration")!.value;
  };
  const draft = "abcdefghijklmnopqrstuvwxyzabcd";
  const costs: number[] = [];
  for (const count of [2, 100]) {
    messages = Array.from({ length: count }, (_, i) => ({
      ...view.messages[0],
      id: `typing-message-${i}`,
      role: i % 2 ? "assistant" : "user",
      state: "complete",
      content: i % 2 ? markdown : `Inspect step ${i}`,
      attachments: [],
    }));
    await page.goto("/");
    await expect(page.locator(".message")).toHaveCount(count);
    const input = page.getByLabel("Message", { exact: true });
    await input.fill("");
    await input.pressSequentially("warmup");
    await input.fill("");
    const before = await scriptTime();
    await input.pressSequentially(draft);
    costs.push((await scriptTime()) - before);
    await expect(input).toHaveValue(draft);
  }
  // Compare CPU work on the same browser, rather than asserting wall-clock
  // keystroke latency. The allowance tolerates CI noise but catches reparsing
  // the entire history for each character (seconds of work at this size).
  expect(costs[1]).toBeLessThan(costs[0] * 5 + 0.15);

  await page.getByRole("tab", { name: "Context", exact: true }).click();
  messages = messages.map((message: { id: string }) =>
    message.id === "typing-message-99"
      ? { ...message, content: "Updated **response** while typing" }
      : message,
  );
  const input = page.getByLabel("Message", { exact: true });
  await input.focus();
  // A worker event refreshes unchanged history alongside the changed response.
  await request.post("/api/test/lease", {
    headers,
    data: { sessionId: session.id },
  });
  await expect(page.locator(".message").last()).toContainText(
    "Updated response while typing",
  );
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(draft);
  await page.reload();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(draft);
  await expect(
    page.getByRole("tab", { name: "Context", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".message").last()).toContainText(
    "Updated response while typing",
  );
});

test("an attached photo uploads as its bytes and comes back without them", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const id = state.sessions[0].id;
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    id,
  );
  await page.goto("/");
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  const photo = Buffer.alloc(200_000, 7);
  const uploaded = page.waitForResponse((r) =>
    r.url().includes(`/api/sessions/${id}/attachments`),
  );
  await page.locator('.composer input[type="file"]').setInputFiles({
    name: "beach.jpg",
    mimeType: "image/jpeg",
    buffer: photo,
  });
  const response = await uploaded;
  expect(response.request().headers()["content-type"]).toBe("image/jpeg");
  expect((await response.json()).content).toBeUndefined();
  await expect(
    page.locator(".attachment-list").getByRole("button", { name: "beach.jpg" }),
  ).toBeVisible();
  const artifact = (await response.json()).id;
  expect(
    Buffer.from(
      await (await request.get(`/api/artifacts/${artifact}/content`)).body(),
    ).equals(photo),
  ).toBe(true);
});

test("desktop dialogs focus text entry but leave Settings pickers closed", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeFocused();
  await settings.getByRole("button", { name: "Close dialog" }).click();
  await openLauncher(page);
  await expect(
    page.getByRole("dialog").getByRole("combobox", { name: LAUNCHER }),
  ).toBeFocused();
});

test.describe("keyboard", () => {
  test("opening a session focuses its message, Escape returns there, and dialogs give focus back", async ({
    page,
  }) => {
    await page.goto("/");
    const message = page.getByLabel("Message", { exact: true });
    await page
      .getByRole("button", { name: "Explore a better garden planner" })
      .first()
      .click();
    await expect(message).toBeFocused();
    await page.keyboard.type("Garden draft");
    await page.keyboard.press("Control+e");
    await page.keyboard.type("writing");
    await page.keyboard.press("Enter");
    await expect(page.locator(".session-header h1")).toHaveText(
      "Think through a writing tool",
    );
    await expect(message).toBeFocused();
    // Closing a dialog returns to the message it was opened from.
    await page.keyboard.press("Control+e");
    await expect(message).not.toBeFocused();
    await page.keyboard.press("Escape");
    await expect(message).toBeFocused();
    // Escape anywhere else in the session goes back to the message.
    const context = page.getByRole("tab", { name: "Context", exact: true });
    await context.click();
    await expect(context).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(message).toBeFocused();
    // The panel tabs are one Tab stop that the arrow keys move along.
    const tabs = page.getByRole("tablist", { name: "Supporting tools" });
    await expect(tabs.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
    await context.focus();
    await page.keyboard.press("ArrowRight");
    const artifacts = page.getByRole("tab", { name: "Artifacts", exact: true });
    await expect(artifacts).toBeFocused();
    await expect(artifacts).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("End");
    await expect(context).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowLeft");
    const activity = page.getByRole("tab", { name: "Activity", exact: true });
    await expect(activity).toBeFocused();
    await expect(activity).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tabpanel")).toHaveAttribute(
      "aria-labelledby",
      (await activity.getAttribute("id"))!,
    );
    // The sidebar is one Tab stop too, after Search and Approvals: the open
    // session, then the arrows.
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    await page.getByRole("button", { name: "Search or start" }).focus();
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: "Approvals", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      nav.getByRole("button", { name: "Think through a writing tool" }),
    ).toBeFocused();
    await page.keyboard.press("Home");
    await expect(nav.locator("button").first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(nav.locator("button").nth(1)).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(nav.locator(":focus")).toHaveCount(0);
  });

  test("Escape twice in the message stops the waiting turn and keeps the draft", async ({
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
          prompt: "Stop me from the keyboard",
          requestId: "escape-stop",
        },
      })
    ).json();
    await request.post("/api/test/worker-status", {
      headers,
      data: { status: "draining" },
    });
    try {
      await page.goto("/");
      await page
        .getByRole("button", { name: session.title, exact: true })
        .first()
        .click();
      const message = page.getByLabel("Message", { exact: true });
      await expect(message).toBeFocused();
      await page.keyboard.type("Next idea");
      const hint = page.getByText("again to stop");
      // Holding Escape repeats the key; that is one press, not two.
      await page.keyboard.down("Escape");
      await page.keyboard.down("Escape");
      await page.keyboard.up("Escape");
      await expect(hint).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Stop", exact: true }),
      ).toBeVisible();
      await expect(hint).toBeHidden({ timeout: 4000 });
      await page.keyboard.press("Escape");
      await expect(hint).toBeVisible();
      // A lone Escape lapses without stopping anything.
      await expect(hint).toBeHidden({ timeout: 4000 });
      await page.keyboard.press("Escape");
      await expect(hint).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("button", { name: "Resume", exact: true }),
      ).toBeVisible();
      await expect(message).toHaveValue("Next idea");
    } finally {
      await request.post("/api/test/worker-status", {
        headers,
        data: { status: null },
      });
    }
  });

  test("the archive key moves on to the next session, and Back and Undo return", async ({
    baseURL,
    page,
    request,
  }) => {
    const headers = { origin: baseURL! };
    const project = await (
      await request.post("/api/projects", {
        headers,
        data: { name: "Archive keys" },
      })
    ).json();
    for (const prompt of ["First to archive", "Second to keep"])
      await request.post("/api/sessions", {
        headers,
        data: { projectId: project.id, prompt, requestId: prompt },
      });
    await page.goto("/");
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    await nav.getByRole("button", { name: "First to archive" }).click();
    const heading = page.locator(".session-header h1");
    await expect(heading).toHaveText("First to archive");
    const titles = await nav
      .locator(".session-link")
      .evaluateAll((links) =>
        links.map((link) => link.getAttribute("aria-label")),
      );
    const at = titles.indexOf("First to archive");
    const next = titles[at + 1] || titles[at - 1];
    await expect(
      page.getByRole("button", { name: "Archive session" }),
    ).toHaveAttribute("title", /Ctrl Alt ⌫/);
    await page.keyboard.press("Control+Alt+Backspace");
    await expect(heading).toHaveText(next!);
    await expect(page.getByRole("status").getByText("Archived")).toBeVisible();
    await expect(
      nav.getByRole("button", { name: "First to archive" }),
    ).toHaveCount(0);
    await page.goBack();
    await expect(heading).toHaveText("First to archive");
    await expect(page.getByText("This session is archived.")).toBeVisible();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(page.getByText("This session is archived.")).toHaveCount(0);
    await expect(
      nav.getByRole("button", { name: "First to archive" }),
    ).toBeVisible();
  });

  test("the merge key merges from the message box without adding a line", async ({
    baseURL,
    page,
    request,
  }) => {
    const headers = { origin: baseURL! };
    const project = await (
      await request.post("/api/projects", {
        headers,
        data: { name: "Merge keys" },
      })
    ).json();
    await request.patch(`/api/projects/${project.id}`, {
      headers,
      data: {
        sources: [
          {
            id: "repo",
            name: "fixture/app",
            profile: "git_source",
            remote: "https://github.com/fixture/app",
          },
        ],
      },
    });
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          sourceId: "repo",
          prompt: "Merge from the keyboard",
          requestId: "merge-key",
        },
      })
    ).json();
    const step = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id },
    });
    expect(step.ok()).toBe(true);
    await page.goto("/");
    await page
      .getByRole("button", { name: session.title, exact: true })
      .first()
      .click();
    const merge = page.getByRole("button", {
      name: "Merge to main",
      exact: true,
    });
    await expect(merge).toBeEnabled();
    await expect(merge).toHaveAttribute("title", /Ctrl ⇧ ↵/);
    const message = page.getByLabel("Message", { exact: true });
    await expect(message).toBeFocused();
    await page.keyboard.type("Unsent");
    await page.keyboard.press("Control+Shift+Enter");
    await expect(page.locator(".delivery-bar")).toContainText("integrating");
    await expect(merge).toBeDisabled();
    await expect(message).toHaveValue("Unsent");
    // While it runs, the key says why it cannot merge again.
    await page.keyboard.press("Control+Shift+Enter");
    await expect(page.locator(".toast")).toContainText(/merge is/);
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(page.locator(".toast")).toHaveCount(0);
    // Escape dismisses it too, without moving focus out of the message.
    await page.keyboard.press("Control+Shift+Enter");
    await expect(page.locator(".toast")).toBeVisible();
    await message.focus();
    await page.keyboard.press("Escape");
    await expect(page.locator(".toast")).toHaveCount(0);
    await expect(message).toBeFocused();
  });

  test("Back and Forward step through panels and sessions without changing the address", async ({
    page,
  }) => {
    await page.clock.install();
    await page.goto("/");
    const address = page.url();
    const heading = page.locator(".session-header h1");
    const tab = (name: string) => page.getByRole("tab", { name, exact: true });
    await page
      .getByRole("button", { name: "Explore a better garden planner" })
      .first()
      .click();
    await expect(page).toHaveTitle(
      "Explore a better garden planner · Workbench",
    );
    const first = await page
      .getByRole("tab", { selected: true })
      .first()
      .innerText();
    // Moves a moment apart are separate steps.
    await tab("Files").click();
    await page.clock.fastForward(1100);
    await tab("Context").click();
    await page
      .getByRole("button", { name: "Think through a writing tool" })
      .first()
      .click();
    await expect(heading).toHaveText("Think through a writing tool");
    await page.goBack();
    await expect(heading).toHaveText("Explore a better garden planner");
    await expect(tab("Context")).toHaveAttribute("aria-selected", "true");
    await page.goBack();
    await expect(tab("Files")).toHaveAttribute("aria-selected", "true");
    await page.goBack();
    await expect(tab(first)).toHaveAttribute("aria-selected", "true");
    await page.goForward();
    await page.goForward();
    await expect(tab("Context")).toHaveAttribute("aria-selected", "true");
    await page.goForward();
    await expect(heading).toHaveText("Think through a writing tool");
    // Arrowing across the tabs is one step back.
    await tab("Activity").click();
    await page.clock.fastForward(1100);
    await tab("Activity").focus();
    for (const _ of [1, 2, 3]) await page.keyboard.press("ArrowLeft");
    await expect(tab("Files")).toHaveAttribute("aria-selected", "false");
    await page.goBack();
    await expect(tab("Activity")).toHaveAttribute("aria-selected", "true");
    // The overview is a place too.
    await page.getByRole("button", { name: "Workbench" }).first().click();
    await expect(
      page.getByRole("heading", { name: "Workbench", level: 1 }),
    ).toBeVisible();
    await page.goBack();
    await expect(heading).toHaveText("Think through a writing tool");
    expect(page.url()).toBe(address);
  });

  test("Back from an opened file shows no file again", async ({
    baseURL,
    page,
    request,
  }) => {
    const state = await (await request.get("/api/state")).json();
    const garden = state.sessions.find(
      (s: any) => s.title === "Explore a better garden planner",
    );
    if (
      (await (await request.get(`/api/sessions/${garden.id}`)).json())
        .environment.status === "new"
    )
      await request.post(`/api/sessions/${garden.id}/environment/prepare`, {
        headers: { origin: baseURL! },
      });
    await page.clock.install();
    await page.goto("/");
    await page
      .getByRole("button", { name: "Explore a better garden planner" })
      .first()
      .click();
    await page.getByRole("tab", { name: "Files", exact: true }).click();
    const empty = page.getByText("Find a file above to inspect it.");
    await expect(empty).toBeVisible();
    // A moment later, opening a file is its own step.
    await page.clock.fastForward(1100);
    await page.getByLabel("Find a file", { exact: true }).focus();
    await page.getByRole("option", { name: "README.md", exact: true }).click();
    await expect(page.locator(".cm-content")).toBeVisible();
    await page.goBack();
    await expect(page.locator(".cm-content")).toHaveCount(0);
    await expect(empty).toBeVisible();
    await expect(
      page.getByRole("tab", { name: "Files", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  });

  test("a phone's Back returns from a panel to the conversation", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.keyboard.press("Control+e");
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .click();
    const views = page.getByRole("tablist", { name: "Session views" });
    const conversation = views.getByRole("tab", { name: "Conversation" });
    await expect(conversation).toHaveAttribute("aria-selected", "true");
    await views.getByRole("tab", { name: "Context" }).click();
    await expect(conversation).toHaveAttribute("aria-selected", "false");
    await page.goBack();
    await expect(conversation).toHaveAttribute("aria-selected", "true");
  });
});

test("a snippet set up in Settings completes after {{ and is filled in when the message is sent", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  // Settings shows one category at a time; Save is only where fields wait for it.
  await expect(dialog.getByRole("tab", { name: "Accounts" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(
    dialog.getByRole("button", { name: "Save settings" }),
  ).toHaveCount(0);
  // The way back to the list of categories is for phones only.
  await expect(
    dialog.getByRole("button", { name: "Settings", exact: true }),
  ).toBeHidden();
  await dialog.getByRole("tab", { name: "Snippets" }).click();
  const snippets = dialog.getByRole("region", { name: "Snippets" });
  await expect(snippets).toContainText("No snippets yet.");
  await snippets.getByRole("button", { name: "New snippet" }).click();
  await snippets.getByLabel("Name").fill("Tone");
  await snippets.getByLabel("Text").fill("Answer in one short paragraph.");
  await snippets.getByRole("button", { name: "Add snippet" }).click();
  const row = snippets.getByRole("listitem").filter({ hasText: "Tone" });
  await expect(row).toContainText("Answer in one short paragraph.");
  await expect(row).toContainText("Not used yet");
  // A name taken already is refused, and says so.
  await snippets.getByRole("button", { name: "New snippet" }).click();
  await snippets.getByLabel("Name").fill("tone");
  await snippets.getByLabel("Text").fill("Other");
  await snippets.getByRole("button", { name: "Add snippet" }).click();
  await expect(snippets.getByRole("alert")).toContainText(
    "There is already a snippet named “tone”",
  );
  await snippets.getByRole("button", { name: "Cancel" }).click();
  // On a phone, Settings opens on its categories and each one has a way back.
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await dialog.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(dialog.getByRole("tab", { name: "Appearance" })).toBeVisible();
  await expect(snippets).toBeHidden();
  await dialog.getByRole("tab", { name: "Snippets" }).click();
  await expect(snippets).toBeVisible();
  // There it fills the screen, as a page of its own.
  await expect
    .poll(() => dialog.boundingBox())
    .toEqual({ x: 0, y: 0, width: 390, height: 844 });
  await page.setViewportSize(viewport);
  // Back on a desktop, it is a dialog over the page again.
  await expect
    .poll(async () => (await dialog.boundingBox())!.width)
    .toBeLessThan(viewport.width);
  await dialog.getByRole("button", { name: "Close dialog" }).click();

  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("Explain the planner. ");
  await message.press("End");
  await message.pressSequentially("{{to");
  const list = page.getByRole("listbox", { name: "Snippets" });
  await expect(list.getByRole("option", { name: /Tone/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  // Escape closes it without touching the draft; typing on keeps it closed.
  await message.press("Escape");
  await expect(list).toBeHidden();
  await expect(message).toHaveValue("Explain the planner. {{to");
  await message.pressSequentially("o");
  await expect(list).toBeHidden();
  // A new {{ opens it again.
  for (let i = 0; i < 5; i++) await message.press("Backspace");
  await message.pressSequentially("{{To");
  await expect(list).toBeVisible();
  // Enter picks the name instead of sending.
  await message.press("Enter");
  await expect(list).toBeHidden();
  await expect(message).toHaveValue("Explain the planner. {{Tone}}");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(
    page.getByRole("article").filter({
      hasText: "Explain the planner. Answer in one short paragraph.",
    }),
  ).toBeVisible();
  const state = await (await request.get("/api/state")).json();
  expect(state.snippets).toEqual([
    expect.objectContaining({
      name: "Tone",
      preview: "Answer in one short paragraph.",
    }),
  ]);
});
