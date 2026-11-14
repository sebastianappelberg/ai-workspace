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
