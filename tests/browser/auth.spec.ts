import { test, expect } from "./fixtures.ts";

test("workspace login recovery returns to the current session with its unsent draft", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const [first, current] = state.sessions;
  await page.clock.install();
  // Navigation inside the app leaves the original deep link in the address bar.
  await page.goto(`/?session=${first.id}`);
  await page.getByRole("button", { name: current.title, exact: true }).click();
  const draft = "Keep this unsent message while I sign in again";
  await page.locator(".composer textarea").fill(draft);
  await expect
    .poll(() =>
      page.evaluate(
        (id) => JSON.parse(localStorage.getItem(`session:${id}`)!).draft,
        current.id,
      ),
    )
    .toBe(draft);
  await page.route("**/api/state", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Sign in again: your workspace login expired.",
        auth: { reason: "session_expired" },
      }),
    }),
  );
  await page.clock.fastForward(25_000);
  const signIn = page.getByRole("link", { name: "Sign in", exact: true });
  await expect(signIn).toBeVisible();
  const href = await signIn.getAttribute("href");
  const returnTo = new URL(href!, "http://fixture").searchParams.get(
    "returnTo",
  )!;
  expect(new URL(returnTo, "http://fixture").searchParams.get("session")).toBe(
    current.id,
  );
  // The server's OAuth exchange and redirect validation have their own API tests.
  // Here model its successful redirect to exercise a full document navigation.
  await page.route("**/auth/github?**", async (route) => {
    await page.unroute("**/api/state");
    await route.fulfill({ status: 302, headers: { location: returnTo } });
  });
  await signIn.click();
  await expect(page.locator(".composer textarea")).toHaveValue(draft);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("workspace login renews for foreground interaction and ignores idle or hidden polling", async ({
  page,
}) => {
  let renewals = 0;
  await page.route("**/api/auth/renew", (route) => {
    renewals++;
    return route.fulfill({
      contentType: "application/json",
      body: '{"ok":true}',
    });
  });
  await page.clock.install();
  await page.goto("/");
  await page.bringToFront();
  await expect(page.locator(".project-group").first()).toBeVisible();
  await page.keyboard.press("Shift");
  await expect.poll(() => renewals).toBe(1);
  await page.keyboard.press("Shift");
  expect(renewals).toBe(1);
  await page.clock.fastForward(6 * 60_000);
  expect(renewals).toBe(1);
  await page.keyboard.press("Shift");
  await expect.poll(() => renewals).toBe(2);
  await page.clock.fastForward(6 * 60_000);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new KeyboardEvent("keydown"));
  });
  expect(renewals).toBe(2);
  await page.evaluate(() => {
    delete (document as unknown as { visibilityState?: string })
      .visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => renewals).toBe(3);
  await page.clock.fastForward(6 * 60_000);
  await page.evaluate(() => {
    Object.defineProperty(document, "hasFocus", {
      configurable: true,
      value: () => false,
    });
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new KeyboardEvent("keydown"));
  });
  expect(renewals).toBe(3);
  await page.evaluate(() => {
    delete (document as unknown as { hasFocus?: () => boolean }).hasFocus;
    document.dispatchEvent(new WheelEvent("wheel"));
  });
  await expect.poll(() => renewals).toBe(4);
});
