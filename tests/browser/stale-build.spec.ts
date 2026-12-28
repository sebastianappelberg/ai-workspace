import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.ts";
import { quiet } from "./workbench-helpers.ts";

// An iPhone home-screen app relaunched after a rebuild asks for the previous
// build's stylesheet; a flaky launch can lose the current one the same way.
const loads = (page: Page) => {
  let count = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      count++;
  });
  return () => count;
};
// The stylesheet removes the browser's default margin; locators retry across
// the reload, as evaluating in the page would not.
const margin = (page: Page, value: string) =>
  expect(page.locator("body")).toHaveCSS("margin", value);
const mainStylesheet = /\/assets\/index-[^/?]+\.css$/;
/** Answers the first `times` requests for the main stylesheet with 503. */
const failStylesheet = async (page: Page, times: number) => {
  const outage = { times };
  await page.route(mainStylesheet, (route) =>
    outage.times-- > 0
      ? route.fulfill({ status: 503, body: "Unavailable" })
      : route.continue(),
  );
  return outage;
};
// The app renders only once the startup check has decided against reloading.
const rendered = (page: Page) => expect(page.locator("#root")).not.toBeEmpty();
// A resumed page decides when its in-place retry of the stylesheet ends.
const retried = async (page: Page) => {
  await expect(page.locator("link[data-retrying]")).toHaveCount(0);
  await quiet(page);
};
const resume = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const updateBar = (page: Page) =>
  page.getByRole("alert").filter({ hasText: "The workbench was updated" });

test("the built page is revalidated and an earlier build's asset is missing", async ({
  request,
}) => {
  const page = await request.get("/");
  expect(page.headers()["cache-control"]).toBe("no-cache");
  const html = await page.text();
  const stylesheet = html.match(/href="(\/assets\/index-[^"]+\.css)"/)![1];
  expect((await request.get(stylesheet)).headers()["cache-control"]).toBe(
    "public, max-age=31536000, immutable",
  );
  const old = await request.get("/assets/index-earlier-build.css");
  expect(old.status()).toBe(404);
  expect(old.headers()["content-type"] || "").not.toMatch(/text\/html/);
});

test("a stylesheet that fails at startup reloads the page once, which ends styled", async ({
  page,
}) => {
  const count = loads(page);
  await failStylesheet(page, 1);
  await page.goto("/");
  await margin(page, "0px");
  await rendered(page);
  expect(count()).toBe(2);
});

test("a stylesheet that keeps failing at startup reloads only once", async ({
  page,
}) => {
  const count = loads(page);
  await failStylesheet(page, Infinity);
  await page.goto("/");
  await expect.poll(count).toBe(2);
  await rendered(page);
  expect(count()).toBe(2);
  await margin(page, "8px");
});

// The startup check runs synchronously in the entry module, which is only
// correct if module scripts wait for the page's stylesheets to finish.
test("a slow stylesheet at startup is waited for, not reloaded", async ({
  page,
}) => {
  const count = loads(page);
  const script = page.waitForEvent("requestfinished", (r) =>
    /\/assets\/index-[^/?]+\.js$/.test(r.url()),
  );
  await page.route(mainStylesheet, async (route) => {
    await script;
    // Long enough for the script, now loaded, to run if it didn't wait.
    await new Promise((done) => setTimeout(done, 300));
    return route.continue();
  });
  await page.goto("/");
  await margin(page, "0px");
  await rendered(page);
  expect(count()).toBe(1);
});

test("a resumed page whose stylesheet is gone offers Reload and never navigates itself", async ({
  page,
}) => {
  await page.goto("/");
  await margin(page, "0px");
  const count = loads(page);
  // The page's own stylesheet is gone from the server, for good.
  await page.evaluate(() => {
    document.querySelector<HTMLLinkElement>(
      'link[rel="stylesheet"][href*="/assets/index-"]',
    )!.href = "/assets/index-earlier-build.css";
  });
  await margin(page, "8px");
  await resume(page);
  await expect(updateBar(page)).toContainText("unsent attachments");
  await resume(page);
  await retried(page);
  expect(count()).toBe(0);
  // Reload is the owner's: it loads the current build, styled.
  await updateBar(page).getByRole("button", { name: "Reload" }).click();
  await margin(page, "0px");
  expect(count()).toBe(1);
  await expect(updateBar(page)).toHaveCount(0);
});

test("a resumed page whose stylesheet retry stalls offers Reload on the next resume", async ({
  page,
}) => {
  await page.goto("/");
  await margin(page, "0px");
  const count = loads(page);
  // The old stylesheet is gone; the in-place retry for it never answers.
  let requests = 0;
  const stalled: Array<() => Promise<void>> = [];
  await page.route("**/assets/index-earlier-build.css", (route) =>
    requests++ === 0
      ? route.continue()
      : new Promise<void>((done) =>
          stalled.push(() => route.abort().then(done)),
        ),
  );
  await page.evaluate(() => {
    document.querySelector<HTMLLinkElement>(
      'link[rel="stylesheet"][href*="/assets/index-"]',
    )!.href = "/assets/index-earlier-build.css";
  });
  await margin(page, "8px");
  await resume(page);
  await expect.poll(() => stalled.length).toBe(1);
  await expect(updateBar(page)).toHaveCount(0);
  await resume(page);
  await expect(updateBar(page)).toContainText("unsent attachments");
  expect(count()).toBe(0);
  await updateBar(page).getByRole("button", { name: "Reload" }).click();
  await margin(page, "0px");
  expect(count()).toBe(1);
  await Promise.all(stalled.map((release) => release().catch(() => {})));
});

test("a resumed page whose stylesheet failed in an outage restyles in place", async ({
  page,
}) => {
  await page.goto("/");
  await margin(page, "0px");
  const count = loads(page);
  // The stylesheet fails once more, then the server is back.
  await failStylesheet(page, 1);
  await page.evaluate(() => {
    const link = document.querySelector<HTMLLinkElement>(
      'link[rel="stylesheet"][href*="/assets/index-"]',
    )!;
    // oxlint-disable-next-line no-self-assign -- reassigning href reloads the stylesheet
    link.href = link.href;
  });
  await margin(page, "8px");
  await resume(page);
  await margin(page, "0px");
  await retried(page);
  expect(count()).toBe(0);
  await expect(updateBar(page)).toHaveCount(0);
});
