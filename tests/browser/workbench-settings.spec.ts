import { test, expect } from "./fixtures.ts";
import { LAUNCHER, loaded, quiet } from "./workbench-helpers.ts";
import { delivered, watchStream } from "./workbench-live-sync-helpers.ts";

test("model dropdowns persist choices and keep provider and effort selections valid", async ({
  baseURL,
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Agents" }).click();
  const defaults = dialog.locator("section").filter({
    has: page.getByRole("heading", { name: "Codex default", exact: true }),
  });
  await expect(
    defaults.getByRole("combobox", { name: "Provider", exact: true }),
  ).toBeDisabled();
  const model = defaults.getByRole("combobox", { name: "Model", exact: true });
  await expect(model.locator("option")).toHaveText([
    "Codex Standard",
    "Codex Fast",
  ]);
  await model.selectOption("fixture-codex-fast");
  await expect(
    defaults.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("low");
  await expect(
    defaults
      .getByRole("combobox", { name: "Effort", exact: true })
      .locator("option"),
  ).toHaveText(["low", "medium"]);
  await defaults
    .getByRole("combobox", { name: "Effort", exact: true })
    .selectOption("medium");
  await dialog
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();
  const state = await (await request.get("/api/state")).json();
  expect(state.settings.providers.codex).toEqual({
    harness: "codex",
    model: "fixture-codex-fast",
    effort: "medium",
  });

  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session" })
    .click();
  await dialog
    .getByLabel("Project", { exact: true })
    .selectOption({ label: "Garden" });
  await dialog
    .getByLabel(LAUNCHER, { exact: true })
    .fill("Explore selectable models");
  await expect(
    dialog.getByRole("checkbox", { name: /read-only/i }),
  ).toHaveCount(0);
  // Model choices stay folded into one line until opened.
  await expect(
    dialog.getByRole("combobox", { name: "Model", exact: true }),
  ).toHaveCount(0);
  await dialog
    .getByRole("button", { name: "Model settings: Codex Codex Fast medium" })
    .click();
  const coding = dialog.getByRole("region", { name: "Coding model" });
  await expect(
    coding.getByRole("combobox", { name: "Model", exact: true }),
  ).toHaveValue("fixture-codex-fast");
  await coding
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("claude");
  await expect(
    coding
      .getByRole("combobox", { name: "Model", exact: true })
      .locator("option"),
  ).toHaveText(["Opus 4.6", "Haiku 4.5"]);
  await expect(
    coding.getByRole("combobox", { name: "Model", exact: true }),
  ).toHaveValue("fixture-claude");
  await expect(
    coding.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("high");
  await coding
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("fixture-claude-fast");
  await expect(
    coding.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("low");
  await dialog.getByRole("option", { name: /Start in Garden/ }).click();
  await expect(
    page.getByRole("heading", {
      name: "Explore selectable models",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: /claude Haiku 4.5/ }).click();
  const switcher = page.locator(".session-model");
  const sessionCoding = switcher.getByRole("region", { name: "Coding model" });
  await sessionCoding
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("codex");
  await expect(
    sessionCoding.getByRole("combobox", { name: "Model", exact: true }),
  ).toHaveValue("fixture-codex");
  await expect(
    sessionCoding.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("high");
  await expect(
    switcher.getByRole("button", { name: "Use model", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /codex Codex Standard/ }),
  ).toBeVisible();
  await expect(
    switcher.getByRole("checkbox", { name: "Read-only lock" }),
  ).toHaveCount(0);
  const finalState = await (await request.get("/api/state")).json();
  expect(
    finalState.sessions.find(
      (s: { title: string }) => s.title === "Explore selectable models",
    ).model,
  ).toEqual({ harness: "codex", model: "fixture-codex", effort: "high" });
  const session = finalState.sessions.find(
    (s: { title: string }) => s.title === "Explore selectable models",
  );
  await request.post("/api/test/review-step", {
    headers: { origin: baseURL! },
    data: { sessionId: session.id },
  });
  await expect(page.locator(".message-model")).toHaveText("Haiku 4.5");
});

test("models without effort levels hide the effort selector and persist without effort", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Agents" }).click();
  const agy = dialog.locator("section").filter({
    has: page.getByRole("heading", {
      name: "Antigravity default",
      exact: true,
    }),
  });
  await expect(
    agy.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("high");
  await agy
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("fixture-antigravity-orchestrator");
  await expect(
    agy.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveCount(0);
  await dialog
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();
  const saved = await (await request.get("/api/state")).json();
  expect(saved.settings.providers.antigravity).toEqual({
    harness: "antigravity",
    model: "fixture-antigravity-orchestrator",
  });

  // Choosing it in the launcher omits effort from the folded summary, and
  // switching back to an effort-capable model restores the Effort selector.
  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session" })
    .click();
  await dialog.getByRole("button", { name: /Model settings:/ }).click();
  const coding = dialog.getByRole("region", { name: "Coding model" });
  await coding
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("antigravity");
  await expect(
    coding.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole("button", {
      name: "Model settings: Antigravity Orchestrator (Neon)",
    }),
  ).toBeVisible();
  await coding
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("fixture-antigravity");
  await expect(
    coding.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("high");
});

test("quota shown in the sidebar and dialog resets and goes out of date on its own", async ({
  page,
  request,
}) => {
  const now = Date.now();
  const response = await request.post("/api/worker/quotas", {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      provider: "codex",
      // Out of date in about 6 seconds; the 5-hour window resets in 3.
      checkedAt: new Date(now - 5 * 60_000 + 6_000).toISOString(),
      buckets: [
        {
          id: "codex",
          windows: [
            {
              usedPercent: 36,
              windowMinutes: 300,
              resetsAt: new Date(now + 3_000).toISOString(),
            },
            {
              usedPercent: 38,
              windowMinutes: 10080,
              resetsAt: new Date(now + 86_400_000).toISOString(),
            },
          ],
        },
      ],
    },
  });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await loaded(page);
  const summary = page.locator('.quota-row[data-provider="codex"] > span');
  await expect(summary.nth(1)).toHaveText("64% 1m");
  await page.getByRole("button", { name: "View subscription quota" }).click();
  const codex = page
    .getByRole("dialog")
    .getByRole("region", { name: "Codex quota" });
  await expect(codex.getByText("64% remaining", { exact: true })).toBeVisible();
  // From here nothing is read and no event arrives: only time passes.
  const reads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/") && path !== "/api/events") reads.push(path);
  });
  await expect(
    codex.getByText("Awaiting reset update", { exact: true }),
  ).toBeVisible({ timeout: 5_000 });
  await expect(summary.nth(1)).toHaveText("updating");
  await expect(codex.getByText("62% remaining", { exact: true })).toBeVisible();
  await expect(
    codex.getByText("62% last reported remaining", { exact: true }),
  ).toBeVisible({ timeout: 6_000 });
  await expect(codex.getByText(/Snapshot may be out of date/)).toBeVisible();
  await expect(summary).toHaveText(["Codex", "–", "–"]);
  expect(reads).toEqual([]);
});

test("account quota displays remaining windows and resets, labels stale data, and never guesses after a reset", async ({
  page,
  request,
}) => {
  const report = {
    provider: "codex",
    checkedAt: new Date().toISOString(),
    buckets: [
      {
        id: "codex",
        windows: [
          {
            usedPercent: 36,
            windowMinutes: 300,
            resetsAt: new Date(Date.now() + 3600000).toISOString(),
          },
          {
            usedPercent: 38,
            windowMinutes: 10080,
            resetsAt: new Date(Date.now() + 86400000).toISOString(),
          },
        ],
      },
    ],
  };
  const publish = async (body: unknown) => {
    const response = await request.post("/api/worker/quotas", {
      headers: { Authorization: "Bearer browser-worker" },
      data: body,
    });
    expect(response.ok()).toBe(true);
  };
  await publish(report);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await page.getByRole("button", { name: "View subscription quota" }).click();
  const dialog = page.getByRole("dialog");
  const codex = dialog.getByRole("region", { name: "Codex quota" });
  await expect(codex.getByText("64% remaining", { exact: true })).toBeVisible();
  await expect(codex.getByText("62% remaining", { exact: true })).toBeVisible();
  await expect(
    codex.getByRole("progressbar", { name: "codex 5-hour remaining quota" }),
  ).toHaveAttribute("aria-valuenow", "64");
  await expect(codex.getByText(/^Resets /)).toHaveCount(2);
  await expect(codex.getByText(/^Resets in (1h|59m) · /)).toBeVisible();
  await expect(codex.getByText(/^Resets in (1d|23h 59m) · /)).toBeVisible();
  // One row, for the only provider that reported.
  await expect(page.locator(".quota-row > span")).toHaveText([
    "Codex",
    /^64% (1h|59m)$/,
    /^62% (1d|23h 59m)$/,
  ]);
  await expect(
    dialog
      .getByRole("region", { name: "Claude quota" })
      .getByText(/needs a connected Claude subscription/),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Close dialog" }),
  ).not.toBeFocused();
  await publish({
    provider: "codex",
    buckets: [],
    error: "internal probe failed",
  });
  await expect(
    codex.getByText("64% last reported remaining", { exact: true }),
  ).toBeVisible();
  await expect(codex.getByText(/Snapshot may be out of date/)).toBeVisible();
  const authError = "Claude usage endpoint rejected the login (HTTP 401).";
  await publish({ provider: "claude", buckets: [], error: authError });
  await expect(
    dialog.getByRole("region", { name: "Claude quota" }).getByText(authError),
  ).toBeVisible();
  await publish({
    ...report,
    checkedAt: new Date().toISOString(),
    buckets: [
      {
        id: "codex",
        windows: [
          {
            usedPercent: 36,
            windowMinutes: 300,
            resetsAt: new Date(Date.now() - 1000).toISOString(),
          },
        ],
      },
    ],
  });
  await expect(codex.getByText("Awaiting reset update")).toBeVisible();
  await expect(codex.getByRole("progressbar")).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
});

test("banked resets show in the quota dialog and sidebar, and one is used only once confirmed", async ({
  page,
  request,
}) => {
  const login = "a".repeat(64);
  const publish = async (
    available: number,
    usable: boolean,
    ref = "private-credit",
    checkedAt = new Date(),
    quotaAt = new Date(),
    useBy?: string,
  ) => {
    const report = { provider: "codex", checkedAt: quotaAt.toISOString() };
    for (const [path, more] of [
      [
        "quotas",
        {
          buckets: [
            {
              id: "codex",
              windows: [{ usedPercent: 100, windowMinutes: 300 }],
            },
          ],
        },
      ],
      [
        "quota-resets",
        {
          checkedAt: checkedAt.toISOString(),
          resets: {
            available,
            usable,
            login,
            useBy,
            ...(available && {
              expiresAt: "2099-01-12T12:00:00.000Z",
              ref,
            }),
          },
        },
      ],
    ] as const) {
      const response = await request.post(`/api/worker/${path}`, {
        headers: { Authorization: "Bearer browser-worker" },
        data: { ...report, ...more },
      });
      expect(response.ok()).toBe(true);
    }
  };
  // A current quota doesn't vouch for a reset reading that is out of date.
  await publish(3, true, undefined, new Date(Date.now() - 600_000));
  await page.goto("/");
  await loaded(page);
  await expect(page.locator('[data-provider="codex"]')).toContainText("0%");
  await expect(page.locator(".quota-banked")).toHaveCount(0);
  // Between refreshes, a quota already out of date doesn't hide its resets.
  const before = new Date(Date.now() - 330_000);
  await publish(2, true, undefined, before, before);
  await expect(page.locator('[data-provider="codex"]')).toContainText("–");
  await expect(
    page.getByRole("img", { name: "2 resets available" }),
  ).toBeVisible();
  await publish(1, true);
  await expect(
    page.getByRole("img", { name: "1 reset available" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "View subscription quota" }).click();
  const codex = page
    .getByRole("dialog")
    .getByRole("region", { name: "Codex quota" });
  await expect(
    codex.getByText("1 reset available · expires Jan 12", { exact: true }),
  ).toBeVisible();
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/quota-reset")) sent.push(r.postDataJSON().requestId);
  });
  const use = codex.getByRole("button", { name: "Use a reset" });
  page.once("dialog", (d) => void d.dismiss());
  await use.click();
  expect(sent).toEqual([]);
  // Another reset takes its place while the owner reads the question.
  page.once("dialog", async (d) => {
    await publish(1, true, "other-credit");
    await d.accept();
  });
  await use.click();
  await expect(codex.getByRole("alert")).toContainText(
    "The reset information changed since it was shown. Nothing was used.",
  );
  await expect(codex.getByText(/unclear whether/)).toHaveCount(0);
  expect(sent).toHaveLength(1);
  sent.length = 0;
  page.once("dialog", (d) => {
    expect(d.message()).toContain("can't be undone");
    void d.accept();
  });
  await use.click();
  await expect(
    codex.getByText(/unclear whether the reset was used/),
  ).toBeVisible();
  // Even a reading that still counts it offers only the same request again.
  await publish(1, true);
  await expect(use).toHaveCount(0);
  await codex.getByRole("button", { name: "Check again" }).click();
  await expect(codex.getByText(/^Reset used\./)).toBeVisible();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toBe(sent[0]);
  await publish(0, false);
  await expect(
    codex.getByText("No resets available", { exact: true }),
  ).toBeVisible();
  await expect(codex.getByRole("button")).toHaveCount(0);
  await expect(page.locator(".quota-banked")).toHaveCount(0);
  // Once the reset it names has expired, an unclear use can't be repeated.
  const [checkedAt, useBy] = [0, 5000].map((ms) => new Date(Date.now() + ms));
  await publish(
    1,
    true,
    "private-credit-2",
    checkedAt,
    checkedAt,
    useBy.toISOString(),
  );
  page.once("dialog", (d) => void d.accept());
  await use.click();
  const again = codex.getByRole("button", { name: "Check again" });
  await expect(again).toBeVisible();
  await expect(codex.getByText(/can't be checked again/)).toBeVisible({
    timeout: 10_000,
  });
  await expect(again).toHaveCount(0);
  await expect(
    codex.getByRole("link", { name: "Codex's own usage page" }),
  ).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
  expect(sent).toHaveLength(3);
  const state = await (await request.get("/api/state")).text();
  expect(state).not.toContain("private-credit");
  expect(state).not.toContain(login);
});

test("the sidebar shows every provider's quota at once, each with its own state", async ({
  page,
  request,
}) => {
  const hour = 3_600_000;
  const window = (
    usedPercent: number,
    windowMinutes: number,
    hours: number,
  ) => ({
    usedPercent,
    windowMinutes,
    resetsAt: new Date(Date.now() + hours * hour).toISOString(),
  });
  const publish = async (
    provider: string,
    buckets: unknown[],
    checkedAt = new Date().toISOString(),
  ) => {
    const response = await request.post("/api/worker/quotas", {
      headers: { Authorization: "Bearer browser-worker" },
      data: { provider, checkedAt, buckets },
    });
    expect(response.ok()).toBe(true);
  };
  // Codex, the default provider, reports only a weekly window.
  await publish("codex", [{ id: "codex", windows: [window(38, 10080, 71)] }]);
  await publish("claude", [
    { id: "claude_opus", name: "Opus", windows: [window(99, 10080, 50.5)] },
    {
      id: "claude",
      windows: [window(92, 300, 1.9), window(0, 10080, 167)],
    },
  ]);
  await publish("antigravity", [
    {
      id: "gemini-models",
      name: "Gemini Models",
      windows: [window(0, 300, 299 / 60), window(0, 10080, 167)],
    },
  ]);
  await page.goto("/");
  await loaded(page);
  const row = (id: string) =>
    page.locator(`.quota-row[data-provider="${id}"] > span`);
  await expect(page.locator(".quota-row")).toHaveCount(3);
  await expect(row("codex")).toHaveText(["Codex", "–", /^62% 2d 2[23]h$/]);
  await expect(row("claude")).toHaveText([
    "Claude",
    /^8% 1h 5[34]m$/,
    /^100% 6d 2[23]h$/,
  ]);
  await expect(row("antigravity")).toHaveText([
    "Antigravity",
    /^100% 4h 5[89]m$/,
    /^100% 6d 2[23]h$/,
  ]);
  await expect(page.locator(".quota-row.current")).toHaveAttribute(
    "data-provider",
    "codex",
  );
  await expect(page.locator(".quota-row > .low")).toHaveText([
    /^8% 1h 5[34]m$/,
  ]);
  // At every sidebar width the columns line up, close together and inside the
  // footer, and the times show only where the longest ones fit.
  for (const [width, times] of [
    [1280, true],
    [1000, false],
    [800, false],
    [390, true],
    [320, true],
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    const menu = page.getByRole("button", { name: "Open menu", exact: true });
    if (width === 390) await menu.click();
    const reset = page.locator(".quota-reset");
    await expect(reset).toHaveCount(5);
    if (times) await expect(reset.first()).toBeVisible();
    else await expect(reset.first()).toBeHidden();
    const { cells, right } = await page
      .locator(".quota-launch")
      .evaluate((button) => ({
        right: button.getBoundingClientRect().right,
        cells: [...button.querySelectorAll(".quota-row > span")].map((e) => {
          const range = document.createRange();
          range.selectNodeContents(e);
          const { left, right, height } = range.getBoundingClientRect();
          return { left, right, height };
        }),
      }));
    const lefts = cells.map((c) => c.left);
    expect(lefts.slice(3, 6)).toEqual(lefts.slice(0, 3));
    expect(lefts.slice(6)).toEqual(lefts.slice(0, 3));
    for (const c of cells) {
      expect(c.right).toBeLessThanOrEqual(right + 0.5);
      expect(c.height).toBeLessThan(25);
    }
    for (const column of [1, 2]) {
      const end = Math.max(
        ...[0, 3, 6].map((r) => cells[r + column - 1].right),
      );
      const gap = lefts[column] - end;
      expect(gap).toBeGreaterThanOrEqual(4.5);
      expect(gap).toBeLessThanOrEqual(16);
    }
  }
  // One provider's old snapshot leaves the others as they are.
  await publish(
    "claude",
    [{ id: "claude", windows: [window(92, 300, 1.9)] }],
    new Date(Date.now() - hour).toISOString(),
  );
  await expect(row("claude")).toHaveText(["Claude", "–", "–"]);
  await expect(row("codex")).toHaveText(["Codex", "–", /^62% 2d 2[23]h$/]);
});

test("Antigravity quota shows each model group's 5-hour and weekly windows, and the sidebar summarizes the Gemini models", async ({
  baseURL,
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const settings = await request.patch("/api/settings", {
    headers: { origin: baseURL! },
    data: { ...state.settings, defaultProvider: "antigravity" },
  });
  expect(settings.ok()).toBe(true);
  const hour = 3_600_000;
  const response = await request.post("/api/worker/quotas", {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      provider: "antigravity",
      checkedAt: new Date().toISOString(),
      buckets: [
        {
          id: "claude-and-gpt-models",
          name: "Claude and GPT models",
          windows: [
            { usedPercent: 0, windowMinutes: 300 },
            { usedPercent: 0, windowMinutes: 10080 },
          ],
        },
        {
          id: "gemini-models",
          name: "Gemini Models",
          windows: [
            {
              usedPercent: 84.4,
              windowMinutes: 300,
              resetsAt: new Date(Date.now() + 3 * hour).toISOString(),
            },
            {
              usedPercent: 34.1,
              windowMinutes: 10080,
              resetsAt: new Date(Date.now() + 100 * hour).toISOString(),
            },
          ],
        },
      ],
    },
  });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await loaded(page);
  await expect(
    page.locator('.quota-row[data-provider="antigravity"] > span'),
  ).toHaveText(["Antigravity", /^16% (3h|2h 59m)$/, /^66% 4d [34]h$/]);
  await page.getByRole("button", { name: "View subscription quota" }).click();
  const card = page
    .getByRole("dialog")
    .getByRole("region", { name: "Antigravity quota" });
  await expect(card.getByRole("heading", { level: 4 })).toHaveText([
    "Claude and GPT models",
    "Gemini Models",
  ]);
  await expect(card.getByText("5-hour", { exact: true })).toHaveCount(2);
  await expect(card.getByText("Weekly", { exact: true })).toHaveCount(2);
  await expect(card.getByText("16% remaining", { exact: true })).toBeVisible();
  await expect(card.getByText("66% remaining", { exact: true })).toBeVisible();
  await expect(card.getByText("100% remaining", { exact: true })).toHaveCount(
    2,
  );
  await expect(card.getByText("Reset time not reported")).toHaveCount(2);
});

test("the workspace reports updates of its own checkout until dismissed", async ({
  baseURL,
  page,
  request,
}) => {
  await page.goto("/");
  await request.post("/api/test/host-update", {
    headers: { origin: baseURL! },
    data: {
      status: "updated",
      revision: "abc1234",
      message: "Workbench updated to abc1234.",
      at: new Date().toISOString(),
    },
  });
  const banner = page
    .getByRole("status")
    .filter({ hasText: "Workbench updated to abc1234." });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button", { name: "Reload" })).toBeVisible();
  await banner
    .getByRole("button", { name: "Dismiss workbench update notice" })
    .click();
  await expect(banner).toBeHidden();
  await page.reload();
  await expect(page.getByText("Workbench updated to abc1234.")).toBeHidden();
});

test("reloading after a workbench update clears its notice", async ({
  baseURL,
  page,
  request,
}) => {
  await page.goto("/");
  await request.post("/api/test/host-update", {
    headers: { origin: baseURL! },
    data: {
      status: "updated",
      revision: "abc1234",
      message: "Workbench updated to abc1234.",
      at: new Date().toISOString(),
    },
  });
  const banner = page
    .getByRole("status")
    .filter({ hasText: "Workbench updated to abc1234." });
  await banner.getByRole("button", { name: "Reload" }).click();
  await page.waitForLoadState();
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(page.getByText("Workbench updated to abc1234.")).toBeHidden();
});

test("a page that opened on the updated release has nothing to reload", async ({
  baseURL,
  page,
  request,
}) => {
  await request.post("/api/test/host-update", {
    headers: { origin: baseURL! },
    data: {
      status: "updated",
      revision: "c0ffee0".padEnd(40, "0"),
      message: "Workbench updated to c0ffee0.",
      at: new Date().toISOString(),
    },
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Settings" })).toBeVisible();
  await expect(page.getByText("Workbench updated to c0ffee0.")).toBeHidden();
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 700 },
]) {
  test(`the workbench update notice moves nothing on a ${viewport.width}px screen`, async ({
    baseURL,
    page,
    request,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const main = page.locator(".main");
    const content = main.locator("> *").first();
    await expect(content).toBeVisible();
    const before = await content.boundingBox();
    // The page neither grows under the notice nor gains a sideways scroll.
    const scroll = () =>
      page.evaluate(() => ({
        height: document.querySelector(".main")!.scrollHeight,
        wide: document.documentElement.scrollWidth > window.innerWidth,
      }));
    const scrolled = await scroll();
    await request.post("/api/test/host-update", {
      headers: { origin: baseURL! },
      data: {
        status: "updated",
        revision: "abc1234",
        message: "Workbench updated to abc1234.",
        at: new Date().toISOString(),
      },
    });
    const banner = page.getByRole("status").filter({ hasText: "abc1234" });
    await expect(banner).toBeVisible();
    // Measures the page beneath it, whichever element comes first now.
    const after = await main
      .locator("> :not(.host-banner-anchor)")
      .first()
      .boundingBox();
    expect(after).toEqual(before);
    const box = (await banner.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(await scroll()).toEqual(scrolled);
    expect(scrolled.wide).toBe(false);
    // On a phone it stays clear of the header's menu button.
    const menu = page.getByRole("button", { name: "Open menu" });
    if (await menu.isVisible()) {
      const button = (await menu.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(button.y + button.height);
    }
  });
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 780 },
]) {
  test(`the workbench update notice covers no session controls on a ${viewport.width}px screen`, async ({
    baseURL,
    page,
    request,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const menu = page.getByRole("button", { name: "Open menu" });
    if (await menu.isVisible()) await menu.click();
    await page.getByText("Think through a writing tool").first().click();
    const header = page.locator(".session-header");
    await expect(header).toBeVisible();
    await request.post("/api/test/host-update", {
      headers: { origin: baseURL! },
      data: {
        status: "failed",
        revision: "def5678",
        message:
          "Update to def5678 did not start: Its build or tests failed. The workbench keeps running c0ffee0.",
        at: new Date().toISOString(),
        step: "build",
        remote: "https://github.com/fixture/not-a-project",
        log: "error TS2304",
      },
    });
    const banner = page
      .getByRole("status")
      .filter({ hasText: "Update to def5678" });
    const action = banner.getByRole("button", { name: "Open fix session" });
    await expect(action).toBeVisible();
    const box = (await banner.boundingBox())!;
    // Below the header, and clear of the panel tabs beside or beneath it.
    const bottom = (await header.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(bottom.y + bottom.height);
    const tab = (await page
      .getByText("Artifacts", { exact: true })
      .locator("visible=true")
      .first()
      .boundingBox())!;
    const clear = box.x + box.width <= tab.x || box.y >= tab.y + tab.height;
    expect(clear, `${JSON.stringify(box)} covers ${JSON.stringify(tab)}`).toBe(
      true,
    );
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    // Its action stays on one line.
    expect((await action.boundingBox())!.height).toBeLessThan(36);
    expect(
      await action.evaluate(
        (button) => button.scrollWidth <= button.clientWidth,
      ),
    ).toBe(true);
  });
}

test("an update's progress stays in Settings until it needs something", async ({
  baseURL,
  page,
  request,
}) => {
  const notice = (data: object) =>
    request.post("/api/test/host-update", {
      headers: { origin: baseURL! },
      data: { revision: "abc1234", at: new Date().toISOString(), ...data },
    });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "System" }).click();
  const settings = page.locator(".system-settings");
  const banner = page.locator(".host-banner");
  for (const [status, message] of [
    ["running", "Building and testing abc1234…"],
    ["running", "abc1234 passed its tests. Waiting for running agent turns…"],
    ["current", "Already up to date: main is still at abc1234."],
    ["skipped", "Updates are paused, so the workbench stays on abc1234."],
  ]) {
    await notice({ status, message });
    await expect(settings).toContainText(message);
    await expect(banner).toHaveCount(0);
  }
  await notice({ status: "updated", message: "Workbench updated to abc1234." });
  await expect(settings).toContainText("Workbench updated to abc1234.");
  await expect(banner).toContainText("Workbench updated to abc1234.");
  await expect(banner.getByRole("button", { name: "Reload" })).toHaveCount(1);
  await notice({
    status: "failed",
    message: "Could not fetch main, so the workbench stays on abc1234.",
    step: "fetch",
  });
  await expect(banner).toContainText("Could not fetch main");
});

test("a local installation still hears why its update was skipped", async ({
  baseURL,
  page,
  request,
}) => {
  // Only a person at the local checkout can clear this, so the header says it.
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.host.local = true;
    await route.fulfill({ response, json: state });
  });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Settings", exact: true }),
  ).toBeVisible();
  await request.post("/api/test/host-update", {
    headers: { origin: baseURL! },
    data: {
      status: "skipped",
      revision: "abc1234",
      message:
        "Workbench update to abc1234 skipped: the host checkout has local changes.",
      at: new Date().toISOString(),
    },
  });
  await expect(page.locator(".host-banner")).toContainText("local changes");
});

test("Update now asks the installation to update and shows what it is running", async ({
  baseURL,
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "System" }).click();
  const settings = page.locator(".system-settings");
  await expect(settings).toContainText("Running c0ffee0.");
  await settings.getByRole("button", { name: "Update now" }).click();
  const requested = settings.getByRole("button", { name: "Update requested" });
  await expect(requested).toBeDisabled();
  const updater = (data: object) =>
    request.post("/api/test/host-updater", {
      headers: { origin: baseURL! },
      data,
    });
  expect(await (await updater({})).json()).toEqual({ requested: true });
  // The updater picks it up and answers, and the button can be pressed again.
  await updater({ pickUp: true });
  await request.post("/api/test/host-update", {
    headers: { origin: baseURL! },
    data: {
      status: "current",
      revision: "c0ffee0".padEnd(40, "0"),
      message: "Already up to date: main is still at c0ffee0.",
      at: new Date().toISOString(),
    },
  });
  await expect(settings).toContainText("Already up to date");
  await expect(
    settings.getByRole("button", { name: "Update now" }),
  ).toBeEnabled();
  // Paused updates stay paused: the button says so instead of overriding it.
  await updater({ paused: true });
  await expect(
    settings.getByRole("button", { name: "Update now" }),
  ).toBeDisabled();
  await expect(settings).toContainText("Updates are paused");
});

test("Settings chooses releases or main and manual updates, and a release waits for Update now", async ({
  baseURL,
  page,
  request,
}) => {
  const post = (path: string, data: object) =>
    request.post(`/api/test/${path}`, { headers: { origin: baseURL! }, data });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "System" }).click();
  const settings = page.locator(".system-settings");
  const follow = settings.getByLabel("Follow");
  const automatic = settings.getByLabel("Install updates automatically");
  // An installation from before these settings follows main by itself.
  await expect(follow).toHaveValue("main");
  await expect(automatic).toBeChecked();
  await post("host-updater", { version: "v1.3.0" });
  await expect(settings).toContainText("Running c0ffee0.");
  await follow.selectOption("releases");
  await expect(settings).toContainText("Running v1.3.0 (c0ffee0).");
  await automatic.click();
  await expect(automatic).not.toBeChecked();
  // Both are the installation's, not this page's.
  await page.reload();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "System" }).click();
  await expect(follow).toHaveValue("releases");
  await expect(automatic).not.toBeChecked();
  // Waiting for a release needs nothing from the owner: only Settings says so.
  await post("host-update", {
    status: "waiting",
    revision: "c0ffee0".padEnd(40, "0"),
    message: "No release to install: the repository has no tag on its main.",
    at: new Date().toISOString(),
  });
  await expect(settings).toContainText("No release to install");
  await expect(page.locator(".host-banner")).toBeHidden();
  await post("host-update", {
    status: "available",
    revision: "abc1234",
    message: "Workbench v1.4.0 is available.",
    at: new Date(Date.now() + 1000).toISOString(),
  });
  await expect(settings).toContainText("Workbench v1.4.0 is available.");
  await expect(page.locator(".host-banner")).toContainText(
    "Workbench v1.4.0 is available.",
  );
  await settings.getByRole("button", { name: "Update now" }).click();
  await expect(
    settings.getByRole("button", { name: "Update requested" }),
  ).toBeDisabled();
});

test("a failed workbench update opens the session that fixes it", async ({
  baseURL,
  page,
  request,
}) => {
  await page.goto("/");
  await request.post("/api/test/host-update", {
    headers: { origin: baseURL! },
    data: {
      status: "failed",
      revision: "def5678",
      message: "Workbench update to def5678 failed and was rolled back.",
      at: new Date().toISOString(),
      step: "build",
      remote: "https://github.com/fixture/not-a-project",
      log: "error TS2304: Cannot find name 'x'.",
    },
  });
  const banner = page
    .getByRole("status")
    .filter({ hasText: "Workbench update to def5678 failed" });
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "Open fix session" }).click();
  // No project has the installation's repository, so the Workspace investigates.
  await expect(
    page.getByText("error TS2304: Cannot find name 'x'.").first(),
  ).toBeVisible();
  await expect(page.getByText(/is not a project here/).first()).toBeVisible();
});

test("workspace theme switches mode, edits colors and applies an agent theme", async ({
  page,
  request,
  baseURL,
}) => {
  const background = () =>
    page.evaluate(
      () => getComputedStyle(document.documentElement).backgroundColor,
    );
  await page.goto("/");
  await expect.poll(background).toBe("rgb(255, 255, 255)");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Appearance" }).click();
  const dialog = page.getByRole("dialog");
  const modes = dialog.getByRole("group", { name: "Color mode" });
  await expect(modes.getByRole("button", { name: "System" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await modes.getByRole("button", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(background).toBe("rgb(15, 15, 15)");
  // Appearance is a category of its own: GitHub is under Accounts.
  await expect(
    dialog.getByRole("heading", { name: "Appearance", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("heading", { name: "GitHub", exact: true }),
  ).toBeHidden();
  await dialog.getByText("Customize colors").click();
  const pageBackground = dialog.getByRole("textbox", {
    name: "Page background (dark)",
    exact: true,
  });
  await pageBackground.fill("#202040");
  await expect.poll(background).toBe("rgb(32, 32, 64)");
  // Enter in a color field must not submit the settings form.
  await pageBackground.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Customize colors · 1 changed")).toBeVisible();
  const muted = dialog.getByRole("textbox", {
    name: "Secondary text (dark)",
    exact: true,
  });
  await muted.fill("#333333");
  await expect(
    muted.locator("xpath=ancestor::td").locator(".contrast-warning"),
  ).toBeVisible();
  await muted.fill("#a3a3a3");
  // The stored theme applies before the app renders after a reload.
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(background).toBe("rgb(32, 32, 64)");
  expect(
    await page.evaluate(() => localStorage.getItem("workspace-theme")),
  ).toBe(JSON.stringify({ mode: "dark", light: {}, dark: { bg: "#202040" } }));
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Appearance" }).click();
  await dialog.getByText("Customize colors · 1 changed").click();
  const json = dialog.getByRole("textbox", { name: "Theme JSON" });
  await json.fill('{"format":"workbench-theme/1","dark":{"bg":"nope"}}');
  await dialog.getByRole("button", { name: "Apply JSON" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "dark bg must be #rrggbb or #rrggbbaa. Theme has no valid colors",
  );
  await dialog.getByRole("button", { name: "Reset colors" }).click();
  await expect.poll(background).toBe("rgb(15, 15, 15)");
  await dialog.getByRole("button", { name: "Close dialog" }).click();

  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Theme proposals" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Suggest a darker sidebar",
        requestId: "theme-artifact",
      },
    })
  ).json();
  const step = await request.post("/api/test/review-step", {
    headers,
    data: {
      sessionId: session.id,
      artifacts: [
        {
          kind: "document",
          name: "Night theme",
          mime: "application/vnd.workbench.theme+json",
          content: JSON.stringify({
            format: "workbench-theme/1",
            name: "Night",
            dark: { bg: "#101828", unknown: "#ffffff" },
          }),
        },
        {
          kind: "document",
          name: "Dusk theme",
          mime: "application/vnd.workbench.theme+json",
          content: JSON.stringify({
            format: "workbench-theme/1",
            name: "Dusk",
            dark: { bg: "#301020" },
          }),
        },
      ],
    },
  });
  expect(step.ok()).toBe(true);
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Artifacts", exact: true }).click();
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Night theme/ })
    .click();
  const artifact = page.locator(".theme-artifact");
  await expect(artifact).toContainText("Workspace theme “Night” · 1 color");
  await expect(artifact).toContainText('Skipped: Unknown color "unknown"');
  await artifact.getByRole("button", { name: "Apply to workspace" }).click();
  await expect.poll(background).toBe("rgb(16, 24, 40)");
  // Each proposal has its own apply state, so a second one can be applied after the first.
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Dusk theme/ })
    .click();
  await expect(artifact).toContainText("Workspace theme “Dusk” · 1 color");
  await expect(artifact.getByRole("button", { name: "Undo" })).toHaveCount(0);
  await artifact.getByRole("button", { name: "Apply to workspace" }).click();
  await expect.poll(background).toBe("rgb(48, 16, 32)");
  await artifact.getByRole("button", { name: "Undo" }).click();
  await expect.poll(background).toBe("rgb(16, 24, 40)");
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Night theme/ })
    .click();
  await expect(
    artifact.getByRole("button", { name: "Apply to workspace" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Appearance" }).click();
  await dialog.getByText("Customize colors · 1 changed").click();
  await dialog.getByRole("button", { name: "Reset colors" }).click();
  await expect.poll(background).toBe("rgb(15, 15, 15)");
});

test("turn notifications fire only for sessions the owner is not looking at", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  // Every tab of the browser gets the same stand-in, which keeps a grant.
  await watchStream(page.context());
  await page.context().addInitScript(() => {
    const w = window as any;
    w.shown = [];
    w.focused = true;
    Document.prototype.hasFocus = () => w.focused;
    w.Notification = class {
      static permission = localStorage.getItem("granted") ?? "default";
      static requestPermission = async () => {
        localStorage.setItem("granted", "granted");
        return (w.Notification.permission = "granted");
      };
      onclick?: () => void;
      constructor(title: string, options: NotificationOptions) {
        w.shown.push(this);
        Object.assign(this, { title, ...options });
      }
      close() {}
    };
  });
  const state = await (await request.get("/api/state")).json();
  const create = async (prompt: string) =>
    (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: state.projects[0].id,
          prompt,
          requestId: prompt,
        },
      })
    ).json();
  const watched = await create("Notify watched session");
  const background = await create("Notify background session");
  const step = async (sessionId: string, data = {}) =>
    expect(
      (
        await request.post("/api/test/review-step", {
          headers,
          data: { sessionId, ...data },
        })
      ).ok(),
    ).toBe(true);
  const shown = () =>
    page.evaluate(() =>
      (window as any).shown.map(({ title, body, tag }: any) => ({
        title,
        body,
        tag,
      })),
    );
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Notifications" }).click();
  const toggle = page.getByRole("checkbox", {
    name: "Notify when work finishes or needs you",
  });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(toggle).toBeChecked();
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page
    .getByRole("button", { name: watched.title, exact: true })
    .first()
    .click();

  // A turn ending in another session notifies; history loaded earlier does not.
  await step(background.id);
  await expect.poll(shown).toEqual([
    {
      title: background.title,
      body: "Turn finished",
      tag: `turn:${background.id}`,
    },
  ]);

  // The focused session ends quietly.
  await step(watched.id, { output: "Watched turn done" });
  await expect(
    page.getByRole("article").filter({ hasText: "Watched turn done" }),
  ).toBeVisible();
  expect(await shown()).toHaveLength(1);

  // With another application in front, the selected session notifies too.
  await request.post(`/api/sessions/${watched.id}/messages`, {
    headers,
    data: { content: "Ask me first", mode: "build", requestId: "ask" },
  });
  await expect(page.locator(".status-pill .status-dot")).toHaveClass(/queued/);
  await page.evaluate(() => {
    (window as any).focused = false;
    dispatchEvent(new Event("blur"));
  });
  await step(watched.id, { output: "Which option?", question: true });
  await expect
    .poll(async () => (await shown()).at(-1))
    .toEqual({
      title: watched.title,
      body: "Agent has a question",
      tag: `turn:${watched.id}`,
    });

  // With a second tab open, a turn end notifies in only one of them.
  const other = await page.context().newPage();
  await other.goto("/");
  await expect(
    other.getByRole("button", { name: watched.title, exact: true }).first(),
  ).toBeVisible();
  await other.evaluate(() => {
    (window as any).focused = false;
    dispatchEvent(new Event("blur"));
  });
  await request.post(`/api/sessions/${watched.id}/messages`, {
    headers,
    data: { content: "The first one", mode: "build", requestId: "answer" },
  });
  await expect(other.locator(".status-pill .status-dot")).toHaveClass(/queued/);
  await step(watched.id, { output: "Answered" });
  const finished = async () =>
    [
      ...(await shown()),
      ...(await other.evaluate(() =>
        (window as any).shown.map(({ body }: any) => ({ body })),
      )),
    ].filter(({ body }) => body === "Turn finished");
  await expect.poll(async () => (await finished()).length).toBe(2);
  // Both tabs have read the state in which the turn ended.
  for (const tab of [page, other]) {
    await delivered(tab, request);
    await expect(tab.locator(".status-pill .status-dot")).not.toHaveClass(
      /queued|running/,
    );
    await quiet(tab);
  }
  expect(await finished()).toHaveLength(2);

  // A provider limit pausing several sessions is told once, in one tab, and
  // not for each session.
  const resetAt = new Date(Date.now() + 3 * 3600_000).toISOString();
  for (const session of [watched, background]) {
    await request.post(`/api/sessions/${session.id}/messages`, {
      headers,
      data: { content: "Go on", mode: "build", requestId: "limited" },
    });
    await step(session.id, { status: "paused", retryAt: resetAt, resetAt });
  }
  const paused = async () =>
    [
      ...(await shown()),
      ...(await other.evaluate(() =>
        (window as any).shown.map(({ title, body, tag }: any) => ({
          title,
          body,
          tag,
        })),
      )),
    ].filter(({ body }) => /paused/i.test(body));
  expect(await paused()).toEqual([]);
  expect(
    (await request.post("/api/test/limit-notices", { headers })).ok(),
  ).toBe(true);
  await expect.poll(async () => (await paused()).length).toBe(1);
  for (const tab of [page, other]) {
    await delivered(tab, request);
    await quiet(tab);
  }
  const [limit, ...repeated] = await paused();
  expect(repeated).toEqual([]);
  expect(limit.title).toMatch(/ limit reached$/);
  expect(limit.tag).toMatch(/^limit:/);
  expect(limit.body).toMatch(
    /^2 sessions paused\. They resume by themselves (at|on) .*\d/,
  );
  await other.close();

  // Clicking a notification opens its session.
  await page.evaluate(() => (window as any).shown[0].onclick());
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("selected-session")))
    .toBe(background.id);
});

test("the workspace installs as an app, subscribes this device to push and opens linked sessions", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  // Headless browsers have no push service: this one hands out a fixed address.
  await page.addInitScript(() => {
    const w = window as any;
    w.Notification = class {
      static permission = "granted";
      static requestPermission = async () => "granted";
      close() {}
    };
    let subscription: any = null;
    (PushManager.prototype as any).subscribe = async (options: any) => {
      return (subscription = {
        endpoint: "https://fcm.googleapis.com/fcm/send/browser-test",
        options,
        toJSON: () => ({
          endpoint: "https://fcm.googleapis.com/fcm/send/browser-test",
          keys: { p256dh: "B" + "A".repeat(86), auth: "A".repeat(22) },
        }),
        unsubscribe: async () => !(subscription = null),
      });
    };
    (PushManager.prototype as any).getSubscription = async () => subscription;
  });
  const manifest = await (await request.get("/manifest.webmanifest")).json();
  expect(manifest).toMatchObject({ display: "standalone", start_url: "/" });
  expect((await request.get(manifest.icons[0].src)).ok()).toBe(true);
  // Installed on iOS, the page reaches the home indicator; only a covering
  // viewport exposes the safe-area insets the layout keeps clear of.
  expect(await (await request.get("/")).text()).toMatch(
    /<meta\s+name="viewport"\s+content="[^"]*viewport-fit=cover/,
  );

  // A notification's address opens its session.
  const state = await (await request.get("/api/state")).json();
  const linked = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Linked from a notification",
        requestId: "push-linked",
      },
    })
  ).json();
  await page.goto(`/?session=${linked.id}`);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("selected-session")))
    .toBe(linked.id);
  expect(new URL(page.url()).search).toBe("");
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await navigator.serviceWorker.getRegistration())?.active?.scriptURL,
      ),
    )
    .toMatch(/\/sw\.js$/);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Notifications" }).click();
  const toggle = page.getByRole("checkbox", {
    name: "Push to this device, even when the workspace is closed",
  });
  await expect(toggle).toBeEnabled();
  // It turns on once this device subscribed.
  await toggle.click();
  await expect(toggle).toBeChecked();
  const devices = page.getByRole("list", { name: "Push devices" });
  await expect(
    devices.getByText("This device", { exact: false }),
  ).toBeVisible();
  expect((await (await request.get("/api/push")).json()).devices).toHaveLength(
    1,
  );
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(devices).toBeHidden();
  expect((await (await request.get("/api/push")).json()).devices).toEqual([]);
});

test("the workspace starts on plain HTTP where notifications are unavailable", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "isSecureContext", { value: false });
    delete (Crypto.prototype as Partial<Crypto>).randomUUID;
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Notifications" }).click();
  await expect(
    page.getByRole("checkbox", {
      name: "Notify when work finishes or needs you",
    }),
  ).toBeDisabled();
  await expect(
    page.getByText("They need HTTPS or localhost", { exact: false }),
  ).toBeVisible();
});

test("an automatic default offers new sessions the provider with the most quota left", async ({
  page,
  request,
}) => {
  const used = async (provider: string, usedPercent: number) => {
    const response = await request.post("/api/worker/quotas", {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        provider,
        checkedAt: new Date().toISOString(),
        buckets: [
          { id: provider, windows: [{ usedPercent, windowMinutes: 10080 }] },
        ],
      },
    });
    expect(response.ok()).toBe(true);
  };
  // Far enough apart that the fixture's own running turns don't matter.
  await used("codex", 100);
  await used("claude", 0);
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("tab", { name: "Agents" }).click();
  const startWith = dialog.getByRole("combobox", {
    name: "New sessions start with",
  });
  await expect(startWith).toHaveValue("codex");
  await startWith.selectOption({ label: "Automatic (balance usage)" });
  await dialog
    .getByRole("button", { name: "Save settings", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();

  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session" })
    .click();
  const summary = (name: RegExp) => dialog.getByRole("button", { name });
  await expect(summary(/^Model settings: Claude /)).toBeVisible();
  // The offer follows the quota until the owner chooses a model.
  await used("claude", 100);
  await used("codex", 0);
  await expect(summary(/^Model settings: Codex /)).toBeVisible();
  await summary(/^Model settings: /).click();
  await dialog
    .getByRole("region", { name: "Coding model" })
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("claude");
  await used("codex", 1);
  await expect(summary(/^Model settings: Claude /)).toBeVisible();
  // The review model is offered the same way, on its own.
  const review = dialog
    .getByRole("region", { name: "Review model" })
    .getByRole("combobox", { name: "Provider", exact: true });
  await expect(review).toHaveValue("codex");
  await used("codex", 100);
  await used("claude", 0);
  await expect(review).toHaveValue("claude");
});
