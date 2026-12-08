import { test, expect } from "./fixtures";

test("a new hosted installation is set up in the browser: code, GitHub sign-in app, owner", async ({
  page,
  request,
  serverOrigin,
}) => {
  const port = new URL(serverOrigin).port;
  const origin = `http://setup.localhost:${port}`;
  const { code } = await (await request.get("/api/test/setup-code")).json();
  // GitHub's pages: the browser posts the manifest, GitHub returns with a code;
  // signing in returns with the authorization code.
  let manifest: any;
  await page.route("https://github.com/settings/apps/new**", async (route) => {
    const state = new URL(route.request().url()).searchParams.get("state");
    manifest = JSON.parse(
      new URLSearchParams(route.request().postData()!).get("manifest")!,
    );
    await route.fulfill({
      status: 302,
      headers: {
        location: `${origin}/auth/setup/github?code=fixture-manifest-code&state=${state}`,
      },
    });
  });
  // Sign-in reaches GitHub through redirects, which routes do not intercept.
  const authorize = () =>
    page
      .waitForRequest((r) =>
        r.url().startsWith("https://github.com/login/oauth/authorize"),
      )
      .then((r) => new URL(r.url()));

  await page.goto(`${origin}/`);
  await expect(
    page.getByRole("heading", { name: "Set up your workspace" }),
  ).toBeVisible();
  await page.getByLabel("Setup code").fill("WRONG-CODE");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "That setup code is not correct",
  );
  // The installer's link carries the code and claims the setup at once.
  await page.goto(`${origin}/setup#code=${code}`);
  await expect(page).toHaveURL(`${origin}/setup`);
  await expect(
    page.getByText("GitHub creates a private app named"),
  ).toBeVisible();
  // Once GitHub created the app, signing in with it follows at once.
  const first = authorize();
  await page.getByRole("button", { name: "Create the app on GitHub" }).click();
  expect((await first).searchParams.get("client_id")).toBe("Iv23browser");
  expect(manifest.callback_urls).toEqual([`${origin}/auth/callback`]);
  expect(manifest.default_permissions).toEqual({});
  // Returning to setup later offers that sign-in again.
  await page.goto(`${origin}/setup`);
  await expect(page.getByText("The sign-in app")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "workspace-setup-localhost" }),
  ).toBeVisible();
  const again = authorize();
  await page.getByRole("link", { name: "Sign in with GitHub" }).click();
  const state = (await again).searchParams.get("state");
  await page.goto(
    `${origin}/auth/callback?code=fixture-user-code&state=${state}`,
  );
  // Signed in as the new owner, the workspace itself opens.
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect((await page.request.get(`${origin}/api/setup`)).ok()).toBe(true);
  expect(await (await page.request.get(`${origin}/api/setup`)).json()).toEqual({
    setup: false,
  });
});

test("the owner signs in to Claude, Codex and Antigravity from Settings", async ({
  page,
  request,
}) => {
  // The worker reports in, without a login for either subscription yet.
  await request.post("/api/worker/status", {
    headers: { authorization: "Bearer browser-worker" },
    data: {
      id: "browser-worker",
      status: "ready",
      subscriptions: { codex: false, claude: false, antigravity: false },
      activeLogins: [],
    },
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const subscriptions = page.locator(".subscription-settings");
  await expect(subscriptions.getByText("Not signed in.")).toHaveCount(3);

  await subscriptions
    .getByRole("button", { name: "Sign in to Claude" })
    .click();
  await expect(
    subscriptions.getByText(
      "Sign in on Claude's page, then paste the code it shows you.",
    ),
  ).toBeVisible();
  await expect(
    subscriptions.getByRole("link", { name: "Open Claude sign-in" }),
  ).toHaveAttribute("href", "https://claude.com/cai/oauth/authorize?fixture=1");
  // Enter submits the code, not the settings form.
  await subscriptions.getByLabel("Claude sign-in code").fill("pasted#state");
  await subscriptions.getByLabel("Claude sign-in code").press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(
    subscriptions.getByText("Signed in.", { exact: true }),
  ).toBeVisible();
  await expect(
    subscriptions.getByRole("button", { name: "Sign in again" }),
  ).toBeVisible();

  await subscriptions.getByRole("button", { name: "Sign in to Codex" }).click();
  await expect(subscriptions.getByLabel("Codex one-time code")).toHaveValue(
    "WXYZ-12345",
  );
  await expect(
    subscriptions.getByRole("link", { name: "Open Codex sign-in" }),
  ).toHaveAttribute("href", "https://auth.openai.com/codex/device");
  await subscriptions.getByRole("button", { name: "Cancel" }).click();
  await expect(subscriptions.getByLabel("Codex one-time code")).toHaveCount(0);
  await expect(
    subscriptions.getByRole("button", { name: "Sign in to Codex" }),
  ).toBeVisible();

  // Antigravity relays Google's page and takes the code it shows.
  await subscriptions
    .getByRole("button", { name: "Sign in to Antigravity" })
    .click();
  await expect(
    subscriptions.getByRole("link", { name: "Open Antigravity sign-in" }),
  ).toHaveAttribute(
    "href",
    "https://accounts.google.com/o/oauth2/auth?fixture=1",
  );
  await subscriptions
    .getByLabel("Antigravity sign-in code")
    .fill("4/fixture-code");
  await subscriptions.getByLabel("Antigravity sign-in code").press("Enter");
  await expect(
    subscriptions.getByText("Signed in.", { exact: true }),
  ).toHaveCount(2);
});
