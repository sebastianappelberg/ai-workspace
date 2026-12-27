import { test, expect } from "./fixtures.ts";
import { runnerProtocol, type Job } from "../../contract/runner-protocol.ts";

test("operations logs: read, search, follow live and stay honest through an outage", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const created = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Logbook",
        sources: [
          {
            id: "logbook",
            name: "acme/logbook",
            profile: "git_source",
            remote: "https://github.com/acme/logbook",
          },
        ],
      },
    })
  ).json();
  const runner = {
    Authorization: "Bearer browser-runner",
    "Content-Type": "application/json",
  };
  /** The runner's next work on this project's connection, of one kind. */
  const claim = async (kind: string) => {
    await expect
      .poll(
        async () => {
          const { jobs } = await (
            await request.post("/api/runner/claim", {
              headers: runner,
              data: { protocol: runnerProtocol, capacity: 32 },
            })
          ).json();
          claimed.push(...jobs);
          return claimed.some(
            (w) => w.id === `resource:${resourceId}` && w.operation === kind,
          );
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    const at = claimed.findIndex(
      (w) => w.id === `resource:${resourceId}` && w.operation === kind,
    );
    return claimed.splice(at, 1)[0];
  };
  const claimed: Job[] = [];
  let resourceId = "";
  /** Reports a job's output, as the runner does. */
  const report = (job: Job, output: object) =>
    request.post(`/api/runner/jobs/${job.id}/report`, {
      headers: runner,
      data: { leaseToken: job.leaseToken, operation: job.operation, output },
    });
  const contract = (capabilities: string[]) => ({
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { format: "workbench-ops/1", app: "logbook", capabilities },
  });
  const line = (n: number, body: string, severity = 9, extra: object = {}) => ({
    cursor: String(n),
    time: new Date(Date.now() - (1000 - n) * 1000).toISOString(),
    severity,
    body,
    ...extra,
  });

  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Logbook" })
    .getByRole("button", { name: "Open Logbook" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const panel = page.getByRole("tabpanel");

  // A connected app with no logs: no such view, and a way to add them.
  const made = await (
    await request.post(`/api/projects/${created.id}/operations/make-operable`, {
      headers,
      data: { requestId: "logbook", baseUrl: "https://logbook.example/ops" },
    })
  ).json();
  resourceId = made.id;
  await report(await claim("key"), {
    publicKey: "L".repeat(43),
    keyId: "kid-l",
  });
  await report(await claim("conformance"), contract(["health"]));
  await report(await claim("health"), { outcome: "ok", status: "pass" });
  await expect(panel.getByRole("button", { name: "Add logs" })).toBeVisible({
    timeout: 15_000,
  });
  await expect(
    panel.getByRole("navigation", { name: "Operations views" }),
  ).toBeHidden();

  // The app deploys them: the next check notices, and the view appears.
  await request.post(`/api/resources/${resourceId}/test`, { headers });
  await report(await claim("conformance"), contract(["health", "logs"]));
  await report(await claim("health"), { outcome: "ok", status: "pass" });
  const views = panel.getByRole("navigation", { name: "Operations views" });
  await expect(views).toBeVisible({ timeout: 15_000 });
  await expect(panel.getByRole("button", { name: "Add logs" })).toBeHidden();
  await views.getByRole("button", { name: "Logs" }).click();
  const logs = panel.getByRole("region", { name: "Production logs" });
  await expect(
    logs.getByText("No lines have been collected yet."),
  ).toBeVisible();
  await expect(logs.getByRole("status")).toContainText(
    "haven't been collected",
  );

  // Lines arrive, in order, with what each one says about itself.
  await report(await claim("logs"), {
    outcome: "ok",
    more: true,
    lines: [
      line(1, "Started", 9, { severityText: "INFO" }),
      line(2, "Mail server is slow", 13, { attributes: { job: "digest" } }),
      line(3, "Couldn't reach the mail server", 17, { severityText: "ERROR" }),
    ],
  });
  const rows = logs
    .getByRole("group", { name: "Log lines" })
    .getByRole("listitem");
  await expect(rows).toHaveCount(3, { timeout: 15_000 });
  await expect(rows.nth(0)).toContainText("Started");
  await expect(rows.nth(1)).toContainText("WARN");
  await expect(rows.nth(1)).toContainText("job=digest");
  await expect(rows.nth(2)).toContainText("ERROR");
  await expect(logs.getByRole("status")).toBeHidden({ timeout: 15_000 });

  // Live: a new line shows by itself, and a planted tag stays text.
  await report(await claim("logs"), {
    outcome: "ok",
    more: true,
    lines: [line(4, '<img src=x onerror="alert(1)"> arrives live')],
  });
  await expect(rows).toHaveCount(4, { timeout: 15_000 });
  await expect(rows.nth(3)).toContainText("arrives live");
  await expect(logs.locator("img")).toHaveCount(0);

  // Level, search and time each narrow it, and clearing brings it back.
  await logs.getByLabel("Lowest level shown").selectOption("error");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Couldn't reach");
  await logs.getByLabel("Lowest level shown").selectOption("");
  await expect(rows).toHaveCount(4);
  await logs.getByLabel("Search logs").fill("mail server");
  await logs.getByLabel("Search logs").press("Enter");
  await expect(rows).toHaveCount(2);
  await logs.getByLabel("Search logs").fill('nothing"at all(');
  await logs.getByLabel("Search logs").press("Enter");
  await expect(logs.getByText("No lines match.")).toBeVisible();
  await logs.getByLabel("Search logs").fill("");
  await expect(rows).toHaveCount(4);
  await logs.getByLabel("Time range").selectOption("custom");
  await logs.getByLabel("To").fill("2020-01-01T00:00");
  await expect(logs.getByText("No lines match.")).toBeVisible();
  await expect(logs.getByLabel("Live")).toBeDisabled();
  await logs.getByLabel("Time range").selectOption("");
  await expect(rows).toHaveCount(4);

  // A gap says what's missing.
  await report(await claim("logs"), {
    outcome: "ok",
    more: true,
    gap: true,
    lines: [line(900, "Back after a long outage")],
  });
  await expect(logs.getByRole("note")).toContainText("Lines are missing here", {
    timeout: 15_000,
  });
  await expect(rows.last()).toContainText("Back after a long outage");

  // Older lines load above, on request.
  await report(await claim("logs"), {
    outcome: "ok",
    more: true,
    lines: Array.from({ length: 300 }, (_, i) =>
      line(1000 + i, `Busy line ${i}`),
    ),
  });
  await logs.getByLabel("Live").uncheck();
  await page.reload();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  await panel
    .getByRole("navigation", { name: "Operations views" })
    .getByRole("button", { name: "Logs" })
    .click();
  await expect(rows).toHaveCount(200, { timeout: 15_000 });
  await logs.getByRole("button", { name: "Load older lines" }).click();
  await expect(rows).toHaveCount(305);
  await expect(rows.first()).toContainText("Started");
  await expect(
    logs.getByRole("button", { name: "Load older lines" }),
  ).toBeHidden();

  // Works at phone width with nothing cut off.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(logs.getByLabel("Search logs")).toBeVisible();
  const overflow = await panel.evaluate(
    (el) => el.scrollWidth - el.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 720 });

  // The app goes down: logs say since when, and every line stays.
  const fail = (work: Awaited<ReturnType<typeof claim>>) =>
    report(work, { outcome: "unreachable", message: "connect ECONNREFUSED" });
  await fail(await claim("logs"));
  // The check that brings an app back also makes its logs due at once.
  await request.post(`/api/resources/${resourceId}/test`, { headers });
  await report(await claim("conformance"), {
    ...contract(["health", "logs"]),
    problems: ["GET /health answered HTTP 502 to a valid token."],
  });
  await request.post(`/api/resources/${resourceId}/test`, { headers });
  await report(await claim("conformance"), contract(["health", "logs"]));
  await report(await claim("health"), { outcome: "ok", status: "pass" });
  await fail(await claim("logs"));
  await expect(logs.getByRole("status")).toContainText(
    "have been unavailable since",
    { timeout: 15_000 },
  );
  await expect(rows.first()).toContainText("Started");
  await expect(rows).toHaveCount(305);
  await expect(
    page.getByRole("img", { name: "Production needs attention" }).first(),
  ).toBeVisible();
  await panel
    .getByRole("navigation", { name: "Operations views" })
    .getByRole("button", { name: "Overview" })
    .click();
  const signals = panel.getByRole("list", { name: "Production signals" });
  await expect(
    signals.getByRole("listitem").filter({ hasText: "Logs" }),
  ).toContainText("Down");
  await expect(signals).toContainText("ECONNREFUSED");
});

test("operations shows a project's production health, with no token anywhere", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const created = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Almanac",
        sources: [
          {
            id: "almanac",
            name: "acme/almanac",
            profile: "git_source",
            remote: "https://github.com/acme/almanac",
          },
        ],
      },
    })
  ).json();
  expect(created.id, JSON.stringify(created)).toBeTruthy();
  const runner = {
    Authorization: "Bearer browser-runner",
    "Content-Type": "application/json",
  };
  // The projects' repositories are listed with the sources' credential too;
  // this journey is about the app's checks, so those listings are left be.
  const claim = async () =>
    (
      await (
        await request.post("/api/runner/claim", {
          headers: runner,
          data: { protocol: runnerProtocol, capacity: 4 },
        })
      ).json()
    ).jobs.filter((w: Job) => w.operation !== "resources");
  /** Reports a job's output, as the runner does. */
  const report = (job: Job, output: object) =>
    request.post(`/api/runner/jobs/${job.id}/report`, {
      headers: runner,
      data: { leaseToken: job.leaseToken, operation: job.operation, output },
    });
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Almanac" })
    .getByRole("button", { name: "Open Almanac" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const panel = page.getByRole("tabpanel");

  // Nothing monitored yet, and no runner has reported.
  await expect(panel.getByRole("status")).toContainText(
    "the operations runner has never reported in",
  );
  await expect(panel.getByText("Nothing is monitored yet")).toBeVisible();

  // A bad address says why, and a good one starts monitoring.
  await panel.getByRole("button", { name: "Add site check" }).click();
  await panel.getByLabel("Address to check").fill("not an address");
  await panel.getByRole("button", { name: "Add site check" }).click();
  await expect(page.getByText(/Enter a full address/).first()).toBeVisible();
  await panel
    .getByLabel("Address to check")
    .fill("https://almanac.example/healthz");
  await panel.getByRole("button", { name: "Add site check" }).click();
  const connections = panel.getByRole("list", { name: "Resources" });
  await expect(connections).toContainText("almanac.example");
  await expect(panel.getByLabel("Address to check")).toBeHidden();

  // The runner reports: the signal shows what it saw and when.
  const [work] = await claim();
  expect(work.operation).toBe("probe");
  await report(work, {
    ok: true,
    status: 200,
    latencyMs: 42,
    tlsExpiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
  });
  const signals = panel.getByRole("list", { name: "Production signals" });
  await expect(signals.getByText("Reachable")).toBeVisible();
  await expect(signals.getByText("OK", { exact: true }).first()).toBeVisible();
  await expect(signals).toContainText("HTTP 200");
  await expect(signals).toContainText("42 ms");
  await expect(signals).toContainText("TLS certificate");
  await expect(panel.getByRole("status")).toBeHidden();
  await expect(
    page.getByRole("img", { name: "Production healthy" }).first(),
  ).toBeVisible();

  // Make operable starts a session once the runner has the key, with no token.
  await panel.getByRole("button", { name: "Make operable" }).click();
  await expect(panel.getByText("no token to handle")).toBeVisible();
  await panel.getByRole("button", { name: "Start the session" }).click();
  await expect(connections).toContainText("Creating its key");
  await expect(
    panel.getByRole("button", { name: "Make operable" }),
  ).toBeHidden();
  const keyWork = (await claim()).find((w: Job) => w.operation === "key");
  await report(keyWork, { publicKey: "A".repeat(43), keyId: "kid-1" });
  await expect(connections).toContainText("Waiting for the deploy", {
    timeout: 15_000,
  });
  await expect(
    connections.getByRole("button", { name: "Open session" }),
  ).toBeVisible();

  // It records where the app is, and the owner sees exactly what's wrong.
  const app = connections
    .getByRole("listitem")
    .filter({ hasText: "App contract" });
  await app.getByRole("button", { name: "Change address" }).click();
  await app
    .getByLabel("Address of Almanac")
    .fill("https://almanac.example/ops");
  await app.getByRole("button", { name: "Save" }).click();
  await expect(app).toContainText("https://almanac.example/ops");
  const check = (await claim()).find((w: Job) => w.operation === "conformance");
  await report(check, {
    outcome: "ok",
    reachable: true,
    problems: [
      "GET https://almanac.example/ops answered HTTP 200 to an expired token.",
    ],
    contract: { format: "workbench-ops/1", app: "almanac" },
  });
  await expect(
    panel.getByRole("list", { name: "Contract problems of Almanac" }),
  ).toContainText("expired token", { timeout: 15_000 });

  // Fixed and live: it connects with no owner step.
  await app.getByRole("button", { name: "Check now" }).click();
  await expect(app.getByRole("button", { name: "Checking…" })).toBeVisible();
  const again = (await claim()).find((w: Job) => w.operation === "conformance");
  await report(again, {
    outcome: "ok",
    reachable: true,
    problems: [],
    contract: { format: "workbench-ops/1", app: "almanac", build: "b7" },
  });
  await expect(app).toContainText("Connected", { timeout: 15_000 });
  await expect(app).toContainText("Passed the contract check");
  await expect(app).toContainText("almanac b7");
  const health = (await claim()).find((w: Job) => w.operation === "health");
  await report(health, {
    outcome: "ok",
    status: "pass",
    checks: [{ id: "database", status: "pass", value: 3, unit: "ms" }],
  });
  await expect(signals.getByText("database")).toBeVisible({ timeout: 15_000 });

  // A refused signature blocks that app's signals and says why.
  const refused = (
    await (await request.get(`/api/projects/${created.id}/operations`)).json()
  ).resources.find((c: { adapter: string }) => c.adapter === "ops-app");
  await request.post(`/api/resources/${refused.id}/test`, { headers });
  const conformance = (await claim()).find(
    (w: Job) => w.operation === "conformance",
  );
  await report(conformance, {
    outcome: "unauthorized",
    reachable: true,
    problems: [
      "The app refused a valid token (HTTP 401), so it doesn't trust this key.",
    ],
  });
  await expect(app).toContainText("Signature refused", { timeout: 15_000 });
  await expect(
    signals.getByText("Blocked", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("img", { name: "Production needs attention" }).first(),
  ).toBeVisible();

  // No private material or lease is ever on the page.
  const view = await (
    await request.get(`/api/projects/${created.id}/operations`)
  ).text();
  expect(view).not.toContain("leaseToken");

  // Removing asks first, and forgets the connection.
  page.once("dialog", (dialog) => void dialog.accept());
  await connections
    .getByRole("button", { name: "Remove almanac.example" })
    .click();
  await expect(connections).not.toContainText("Site check", {
    timeout: 15_000,
  });

  // It works on a phone-width screen with nothing cut off.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(app.getByRole("button", { name: "Check now" })).toBeVisible();
  const overflow = await panel.evaluate(
    (el) => el.scrollWidth - el.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test("automation: write one in the editor, Run now, and follow its run in the Runs view", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  await request.post("/api/projects", {
    headers,
    data: {
      name: "Greenhouse",
      sources: [
        {
          id: "greenhouse",
          name: "acme/greenhouse",
          profile: "git_source",
          remote: "https://github.com/acme/greenhouse",
        },
      ],
    },
  });
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Greenhouse" })
    .getByRole("button", { name: "Open Greenhouse" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const panel = page.getByRole("tabpanel");
  const section = panel.getByRole("region", { name: "Automations" });
  await section.getByRole("button", { name: "New automation" }).click();
  const editor = section.getByRole("form", { name: "New automation" });
  await editor.getByLabel("Name").fill("Morning audit");
  await editor.getByLabel(/Schedule/).fill("0 7 * * *");
  await editor.getByLabel("Time zone").fill("UTC");
  await editor
    .getByLabel("Instructions for each run")
    .fill("Merge the dependency updates to main");
  await editor.getByLabel("Each run may").selectOption("read");
  await editor.getByRole("button", { name: "Create automation" }).click();
  const list = section.getByRole("list", { name: "Automations" });
  await expect(list).toContainText("Morning audit");
  await expect(list).toContainText("Read and report");
  const runs = panel.getByRole("region", { name: "Runs" });
  await expect(runs.getByRole("list", { name: "Upcoming" })).toContainText(
    "Morning audit",
  );

  await list.getByRole("button", { name: "Run now" }).click();
  const running = runs.getByRole("list", { name: "Running" });
  await expect(running).toContainText("Morning audit · Run now");
  // The run is an ordinary session, one click away.
  await running.getByRole("button").first().click();
  await expect(
    page.getByRole("heading", { name: /The owner started the automation/ }),
  ).toBeVisible();
  await expect(
    page.getByText("Automation", { exact: true }).first(),
  ).toBeVisible();

  // Turned off, it no longer runs or shows as upcoming.
  await page.goBack();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  await list.getByRole("button", { name: "Turn off" }).click();
  await expect(list).toContainText("Off");
  await expect(list.getByRole("button", { name: "Run now" })).toBeDisabled();
  await expect(runs.getByRole("list", { name: "Upcoming" })).toHaveCount(0);
});

test("automation: a schedule that isn't running says why on Overview", async ({
  page,
}) => {
  const since = "2026-12-21T06:00:03.000Z";
  await page.route(/\/api\/state(\?|$)/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: {
        ...(await response.json()),
        automationsAttention: [
          {
            automationId: "review",
            name: "Daily review",
            since,
            message:
              "Scheduled runs were skipped: its last run stopped before finishing (session archived)",
          },
        ],
      },
    });
  });
  await page.goto("/");
  const notice = page.locator(".notice", { hasText: "Daily review" });
  await expect(notice).toContainText("isn't running");
  await expect(notice).toContainText("session archived");
  await expect(notice.locator("time")).toHaveAttribute("datetime", since);
});

test("automation: the Workspace's Operations list only its automations, which run on a schedule or with Run now", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Projects and sessions" })
    .getByTitle("Workspace: sessions that see and act on every project")
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const panel = page.getByRole("tabpanel");
  await expect(panel).toContainText("works across your projects");
  // Nothing of a project's own production: the Workspace has none.
  await expect(panel.getByRole("region", { name: "Resources" })).toHaveCount(0);
  await expect(panel.getByRole("region", { name: "Overview" })).toHaveCount(0);
  const section = panel.getByRole("region", { name: "Automations" });
  await section.getByRole("button", { name: "New automation" }).click();
  const editor = section.getByRole("form", { name: "New automation" });
  const starts = editor.getByLabel("Starts when").locator("option");
  await expect(starts).toHaveCount(2);
  await editor.getByLabel("Name").fill("Event review");
  await editor.getByLabel(/Schedule/).fill("0 7 * * *");
  await editor.getByLabel("Time zone").fill("UTC");
  await editor
    .getByLabel("Instructions for each run")
    .fill("Review events due for review and propose corrections");
  await expect(editor.getByLabel("Each run may")).toContainText(
    "Coordinate: propose operations",
  );
  await expect(editor).toContainText("access you sign");
  await editor.getByRole("button", { name: "Create automation" }).click();
  const list = section.getByRole("list", { name: "Automations" });
  await expect(list).toContainText("Event review");
  await expect(list).toContainText("Coordinate");
});

test("automation: independent default is configured in Settings and inherited by new runs", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Model inheritance",
        sources: [
          {
            id: "repo",
            name: "acme/models",
            profile: "git_source",
            remote: "https://github.com/acme/models",
          },
        ],
      },
    })
  ).json();
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: "Automations", exact: true }).click();
  const defaults = dialog.getByRole("region", {
    name: "Default automation model",
  });
  await defaults
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("claude");
  await defaults
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("fixture-claude-fast");
  await expect(
    defaults.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("low");
  await dialog.getByRole("button", { name: "Save settings" }).click();
  await expect(dialog).toBeHidden();
  const effective = {
    harness: "claude",
    model: "fixture-claude-fast",
    effort: "low",
  };
  const state = await (await request.get("/api/state")).json();
  expect(state.settings.automation).toEqual(effective);
  expect(state.settings.providers.codex.model).toBe("fixture-codex");
  expect(state.settings.defaultProvider).toBe("codex");
  await page
    .locator(".project-card", { hasText: "Model inheritance" })
    .getByRole("button", { name: "Open Model inheritance" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const section = page.getByRole("region", {
    name: "Automations",
    exact: true,
  });
  await section.getByRole("button", { name: "New automation" }).click();
  const editor = section.getByRole("form", { name: "New automation" });
  await editor.getByLabel("Name", { exact: true }).fill("Inherited audit");
  await editor
    .getByLabel("Instructions for each run")
    .fill("Inspect dependencies");
  await expect(editor.getByLabel("Override model")).not.toBeChecked();
  await expect(
    editor.getByRole("region", { name: "Automation model" }),
  ).toContainText("Claude · Haiku 4.5 · low");
  await editor.getByRole("button", { name: "Create automation" }).click();
  await expect(editor).toBeHidden();
  const [saved] = await (
    await request.get(`/api/automations?projectId=${project.id}`)
  ).json();
  expect(saved.action.model).toBeUndefined();
  await section.getByRole("button", { name: "Run now" }).click();
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/runs?projectId=${project.id}`)).json())
          .length,
    )
    .toBe(1);
  const [run] = await (
    await request.get(`/api/runs?projectId=${project.id}`)
  ).json();
  const session = await (
    await request.get(`/api/sessions/${run.sessionId}`)
  ).json();
  expect(session.session.model).toEqual(effective);
});

test("automation: editor overrides persist across reload and clearing restores inheritance", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Override models",
        sources: [
          {
            id: "repo",
            name: "acme/overrides",
            profile: "git_source",
            remote: "https://github.com/acme/overrides",
          },
        ],
      },
    })
  ).json();
  const state = await (await request.get("/api/state")).json();
  const inherited = {
    harness: "claude",
    model: "fixture-claude",
    effort: "max",
  };
  await request.patch("/api/settings", {
    headers,
    data: { ...state.settings, automation: inherited },
  });
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Override models" })
    .getByRole("button", { name: "Open Override models" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const section = page.getByRole("region", {
    name: "Automations",
    exact: true,
  });
  await section.getByRole("button", { name: "New automation" }).click();
  let editor = section.getByRole("form");
  await editor.getByLabel("Name", { exact: true }).fill("Custom audit");
  await editor
    .getByLabel("Instructions for each run")
    .fill("Audit dependencies");
  await editor.getByLabel("Override model").check();
  await editor
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("codex");
  await editor
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("fixture-codex-fast");
  await editor
    .getByRole("combobox", { name: "Effort", exact: true })
    .selectOption("medium");
  await editor.getByRole("button", { name: "Create automation" }).click();
  await expect(editor).toBeHidden();
  const override = {
    harness: "codex",
    model: "fixture-codex-fast",
    effort: "medium",
  };
  const [saved] = await (
    await request.get(`/api/automations?projectId=${project.id}`)
  ).json();
  expect(saved.action.model).toEqual(override);
  await page.reload();
  await section.getByRole("button", { name: "Edit", exact: true }).click();
  editor = section.getByRole("form", { name: "Edit Custom audit" });
  await expect(editor.getByLabel("Override model")).toBeChecked();
  await expect(
    editor.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("medium");
  await editor
    .getByLabel("Instructions for each run")
    .fill("Audit more dependencies");
  await editor.getByRole("button", { name: "Save automation" }).click();
  await expect(editor).toBeHidden();
  expect(
    (
      await (
        await request.get(`/api/automations?projectId=${project.id}`)
      ).json()
    )[0].action.model,
  ).toEqual(override);
  await section.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.getByLabel("Override model").uncheck();
  await expect(
    editor.getByRole("region", { name: "Automation model" }),
  ).toContainText("Claude · Opus 4.6 · max");
  await editor.getByRole("button", { name: "Save automation" }).click();
  await expect(editor).toBeHidden();
  expect(
    (
      await (
        await request.get(`/api/automations?projectId=${project.id}`)
      ).json()
    )[0].action.model,
  ).toBeUndefined();
});

test("automation: an override missing from the catalog stays visible and survives editing", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Saved model" },
    })
  ).json();
  const selected = {
    harness: "claude",
    model: "saved-older-model",
    effort: "max",
  };
  const automation = await (
    await request.post("/api/automations", {
      headers,
      data: {
        projectId: project.id,
        name: "Saved selection",
        trigger: { kind: "ops.check_down" },
        action: { prompt: "Inspect", model: selected },
      },
    })
  ).json();
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.harnesses = [];
    await route.fulfill({ response, json: body });
  });
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Saved model" })
    .getByRole("button", { name: "Open Saved model" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const section = page.getByRole("region", {
    name: "Automations",
    exact: true,
  });
  await section.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = section.getByRole("form", { name: "Edit Saved selection" });
  const models = editor.getByRole("combobox", { name: "Model", exact: true });
  await expect(models).toBeDisabled();
  await expect(models.locator("option")).toHaveText([
    "saved-older-model (saved selection)",
  ]);
  await editor.getByLabel("Instructions for each run").fill("Inspect again");
  await editor.getByRole("button", { name: "Save automation" }).click();
  await expect(editor).toBeHidden();
  expect(
    (
      await (
        await request.get(`/api/automations?projectId=${project.id}`)
      ).json()
    ).find((a: { id: string }) => a.id === automation.id).action.model,
  ).toEqual(selected);
});

test("automation: Operations opens in one paint, with room between its sections", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Orchard",
        sources: [
          {
            id: "orchard",
            name: "acme/orchard",
            profile: "git_source",
            remote: "https://github.com/acme/orchard",
          },
        ],
      },
    })
  ).json();
  const created = await request.post("/api/automations", {
    headers,
    data: {
      projectId: project.id,
      name: "Weekly audit",
      trigger: { kind: "schedule.fired" },
      schedule: { cron: "0 7 * * 1", tz: "UTC" },
      action: { prompt: "Audit the dependencies", mode: "build" },
      grant: "read",
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Orchard" })
    .getByRole("button", { name: "Open Orchard" })
    .click();
  const panel = page.getByRole("tabpanel");
  // Every change to the panel's sections after the click, in order: content
  // that arrives in pieces moves what is below it, which reads as a flicker.
  await panel.evaluate((el) => {
    const w = window as unknown as { shown: string[] };
    w.shown = [];
    new MutationObserver(() => {
      const labels = [...el.querySelectorAll("section[aria-label]")]
        .filter((s) => (s as HTMLElement).offsetParent)
        .map((s) => s.getAttribute("aria-label"))
        .join(",");
      if (w.shown.at(-1) !== labels) w.shown.push(labels);
    }).observe(el, { childList: true, subtree: true, attributes: true });
  });
  for (const visit of [1, 2]) {
    await page.getByRole("tab", { name: "Operations", exact: true }).click();
    await expect(
      panel.getByRole("region", { name: "Automations" }),
    ).toBeVisible();
    await expect(
      panel.getByRole("region", { name: "Resources" }),
    ).toBeVisible();
    const shown = await page.evaluate(
      () => (window as unknown as { shown: string[] }).shown,
    );
    // At most an empty or loading panel, then the whole page at once.
    expect(
      shown.filter((labels) => labels.includes("Overview")),
      `visit ${visit}`,
    ).toHaveLength(1);
    if (visit === 1)
      await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await page.evaluate(() => {
      (window as unknown as { shown: string[] }).shown = [];
    });
  }

  // Sections stand apart however they are grouped, and a group's heading
  // stands apart from the list above it.
  const gaps = await panel.evaluate((el) => {
    const sections = [...el.querySelectorAll("section[aria-label]")].filter(
      (s) =>
        (s as HTMLElement).offsetParent &&
        !s.parentElement!.closest("section[aria-label]:not([role])"),
    );
    const out: { between: string; gap: number }[] = [];
    for (let i = 1; i < sections.length; i++)
      out.push({
        between: `${sections[i - 1].getAttribute("aria-label")} / ${sections[i].getAttribute("aria-label")}`,
        gap:
          sections[i].getBoundingClientRect().top -
          sections[i - 1].getBoundingClientRect().bottom,
      });
    for (const h of el.querySelectorAll("section h3")) {
      const before = h.previousElementSibling;
      if (before?.tagName === "UL")
        out.push({
          between: `list / ${h.textContent}`,
          gap:
            h.getBoundingClientRect().top -
            before.getBoundingClientRect().bottom,
        });
    }
    return out;
  });
  expect(gaps.length).toBeGreaterThan(2);
  for (const g of gaps)
    expect(g.gap, g.between).toBeGreaterThanOrEqual(
      g.between.startsWith("list") ? 8 : 16,
    );
});

test("automation: renaming one in the editor keeps what its trigger is filtered to", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Meadow",
        sources: [
          {
            id: "meadow",
            name: "acme/meadow",
            profile: "git_source",
            remote: "https://github.com/acme/meadow",
          },
        ],
      },
    })
  ).json();
  const created = await request.post("/api/automations", {
    headers,
    data: {
      projectId: project.id,
      name: "Reachability",
      trigger: { kind: "ops.check_down", filter: { checkId: "reachable" } },
      action: { prompt: "Find out why it is down" },
      grant: "read",
    },
  });
  const { id } = await created.json();
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Meadow" })
    .getByRole("button", { name: "Open Meadow" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const section = page
    .getByRole("tabpanel")
    .getByRole("region", { name: "Automations" });
  await section.getByRole("button", { name: "Edit" }).click();
  const editor = section.getByRole("form", { name: "Edit Reachability" });
  await expect(editor).toContainText("Only when checkId is reachable");
  // What it may do on connections on its own: nothing beyond what's built in.
  await expect(
    editor.getByRole("group", { name: "Access on connections" }),
  ).toContainText("Only what's built in");
  await expect(editor.getByLabel("Mode", { exact: true })).toHaveCount(0);
  await editor.getByLabel("Name").fill("Is it up");
  await editor.getByRole("button", { name: "Save automation" }).click();
  await expect(
    section.getByRole("list", { name: "Automations" }),
  ).toContainText("Is it up");
  const saved = (
    (await (
      await request.get(`/api/automations?projectId=${project.id}`, {
        headers,
      })
    ).json()) as any[]
  ).find((a) => a.id === id);
  expect(saved.trigger).toEqual({
    kind: "ops.check_down",
    filter: { checkId: "reachable" },
  });
});
