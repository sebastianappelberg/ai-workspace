import { test, expect } from "@playwright/test";

test("capture, wrap, document revision and source links work in the browser", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Everyday", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Capture a thought" }).click();
  await page.getByLabel("Title", { exact: true }).fill("A small garden");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByLabel("Your message")
    .fill(
      "We agreed to plant thyme in the sunny bed. Reference: https://example.com/garden",
    );
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".message-user")).toContainText("plant thyme");
  await page.getByRole("button", { name: "Wrap up" }).click();
  await page
    .getByLabel("Distilled document")
    .fill(
      "# Garden decision\n\nPlant thyme in the sunny bed.\n\nReference: https://example.com/garden",
    );
  await page.getByRole("button", { name: "Save document & wrap up" }).click();
  await expect(page.locator(".document-content")).toContainText(
    "Garden decision",
  );
  await page.getByRole("button", { name: "New revision" }).click();
  await page
    .getByLabel("Content", { exact: true })
    .fill("# Garden decision\n\nPlant thyme and sage in the sunny bed.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".document-content")).toContainText(
    "thyme and sage",
  );
  await page.getByLabel("Document revision").selectOption("1");
  await expect(page.locator(".document-content")).not.toContainText("sage");
  await page.getByRole("button", { name: "Message 1" }).click();
  await expect(page.locator(".message-user")).toContainText("Reference:");
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  expect(errors).toEqual([]);
});

test("project setup, editable work scope and reporting incidents remain actionable", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AI Workspace", exact: true }).click();
  await page.getByRole("button", { name: "Add repository" }).click();
  await expect(page.getByRole("dialog").locator("input")).toHaveCount(1);
  await page.getByLabel("GitHub repository").fill("owner/workspace");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByText("Choose a planning model in Settings to begin setup."),
  ).toBeVisible();
  const beforeSetup = await (await request.get("/api/state")).json();
  const roles = beforeSetup.settings[0].roles;
  for (const value of Object.values(roles) as { model: string }[])
    value.model = "synthetic-planner";
  expect(
    (
      await request.patch("/api/settings", {
        headers: { Origin: "http://127.0.0.1:4173" },
        data: { roles },
      })
    ).ok(),
  ).toBeTruthy();
  const auth = { Authorization: "Bearer browser-test-worker" };
  const setupJob = await (
    await request.post("/api/worker/claim", { headers: auth, data: {} })
  ).json();
  expect(setupJob.run.role).toBe("repository_setup");
  expect(
    (
      await request.post(`/api/worker/runs/${setupJob.run.id}/complete`, {
        headers: auth,
        data: {
          leaseToken: setupJob.run.leaseToken,
          status: "succeeded",
          output: "Discovered npm checks from package.json and CI.",
          repositorySetup: {
            path: "/managed/workspace",
            defaultBranch: "develop",
            verification: ["npm ci", "npm test", "npm run build"],
            summary: "Discovered npm checks from package.json and CI.",
          },
        },
      })
    ).ok(),
  ).toBeTruthy();
  await expect(page.locator(".repository-card")).toContainText("ready");
  await expect(page.locator(".repository-card")).toContainText("develop");
  expect(
    await page
      .locator(".repository-card")
      .evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft)),
  ).toBeGreaterThanOrEqual(20);
  expect(
    await page
      .locator(".repository-card")
      .evaluate((el) => parseFloat(getComputedStyle(el).paddingRight)),
  ).toBeGreaterThanOrEqual(20);
  await page.getByText("Discovered verification commands").click();
  await expect(page.locator(".repository-card pre")).toContainText(
    "npm run build",
  );
  await page.screenshot({
    path: "test-results/repositories-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBeTruthy();
  await page.screenshot({
    path: "test-results/repositories-mobile.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page
    .getByRole("button", { name: "Complete the first workspace improvement" })
    .click();
  await page.getByRole("button", { name: "Edit scope" }).click();
  await page
    .getByLabel("Writable repository")
    .selectOption({ label: "workspace" });
  await page
    .getByLabel("Scope and success criteria")
    .fill(
      "Add a count of unread incidents to the project overview. Verify its behavior with a focused test.",
    );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".work-body")).toContainText("workspace");
  await page
    .getByRole("button", { name: "Operations", exact: false })
    .first()
    .click();
  await page.getByRole("button", { name: "＋ Monitor" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Existing nightly job");
  await page.getByLabel("Monitor type").selectOption("job");
  await page.getByLabel("Expected schedule").fill("0 9 * * *");
  await page.getByLabel("Timezone", { exact: true }).fill("Europe/Stockholm");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const token = await page.locator(".token").innerText();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const state = await (await request.get("/api/state")).json();
  const monitor = state.monitors.find(
    (m: { name: string }) => m.name === "Existing nightly job",
  );
  const headers = { Authorization: `Bearer ${token}` };
  expect(
    (
      await request.post(`/api/reports/${monitor.id}`, {
        headers,
        data: { event: "start", runId: "nightly-1" },
      })
    ).ok(),
  ).toBeTruthy();
  expect(
    (
      await request.post(`/api/reports/${monitor.id}`, {
        headers,
        data: {
          event: "failure",
          runId: "nightly-1",
          output: "The backup target was unavailable.",
        },
      })
    ).ok(),
  ).toBeTruthy();
  await page.reload();
  await page.getByRole("button", { name: /Attention/ }).click();
  await expect(
    page.getByRole("heading", { name: "Existing nightly job: failing" }),
  ).toBeVisible();
  await page.screenshot({
    path: "test-results/attention-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: "test-results/attention-mobile.png",
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBeTruthy();
});

test("reviewed plans and verified results stop at owner approval gates", async ({
  page,
  request,
  browser,
}) => {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const post = async (path: string, data: unknown) => {
    const result = await request.post(path, { headers, data });
    expect(result.ok(), await result.text()).toBeTruthy();
    return result.json();
  };
  const state = await (await request.get("/api/state")).json();
  const roles = state.settings[0].roles;
  for (const value of Object.values(roles) as { model: string }[])
    value.model = "synthetic-browser-model";
  expect(
    (await request.patch("/api/settings", { headers, data: { roles } })).ok(),
  ).toBeTruthy();
  const project = await post("/api/projects", {
    name: "Delivery rehearsal",
    direction: "Verify approval boundaries without external side effects",
  });
  const repo = await post("/api/repositories", {
    projectId: project.id,
    name: "Fixture repository",
    path: "/repositories/fixture",
    remote: "https://github.com/fixture/rehearsal",
    verification: ["npm test"],
  });
  const work = await post("/api/work-items", {
    projectId: project.id,
    title: "A reviewed improvement",
    description: "Add one helpful note and test it.",
    repositoryId: repo.id,
  });
  const complete = async (
    role: string,
    extra: Record<string, unknown> = {},
  ) => {
    const auth = { Authorization: "Bearer browser-test-worker" };
    const claimed = await (
      await request.post("/api/worker/claim", { headers: auth, data: {} })
    ).json();
    expect(claimed.run.role).toBe(role);
    const result = await request.post(
      `/api/worker/runs/${claimed.run.id}/complete`,
      {
        headers: auth,
        data: {
          leaseToken: claimed.run.leaseToken,
          status: "succeeded",
          output: `${role} fixture evidence`,
          ...extra,
        },
      },
    );
    expect(result.ok(), await result.text()).toBeTruthy();
  };
  await page.goto("/");
  await page
    .getByRole("button", { name: "Delivery rehearsal", exact: true })
    .click();
  await page.getByRole("button", { name: "A reviewed improvement" }).click();
  await page.getByRole("button", { name: "Prepare plan" }).click();
  await complete("planning");
  await complete("plan_review", { reviewPassed: true });
  await page.getByRole("button", { name: "Approve plan", exact: true }).click();
  const head = "b".repeat(40);
  await complete("implementation", {
    baseCommit: "a".repeat(40),
    headCommit: head,
    artifacts: [
      {
        name: "changes.patch",
        content: "+ A helpful note",
        mime: "text/plain",
      },
      {
        name: "preview.html",
        content:
          "<h1>Local preview</h1><script>window.previewScriptRan=true</script>",
        mime: "text/html",
      },
    ],
  });
  await complete("verification", { headCommit: head });
  expect(
    (
      await request.post(`/api/work-items/${work.id}/actions`, {
        headers,
        data: { action: "accept" },
      })
    ).status(),
  ).toBe(409);
  await complete("code_review", { headCommit: head, reviewPassed: true });
  await expect(page.getByRole("link", { name: /changes.patch/ })).toBeVisible();
  const popupPromise = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Open protected preview" }).click();
  const preview = await popupPromise;
  await expect(
    preview.getByRole("heading", { name: "Local preview" }),
  ).toBeVisible();
  expect(new URL(preview.url()).hostname).toBe("preview.localhost");
  expect(await preview.evaluate(() => "previewScriptRan" in window)).toBe(
    false,
  );
  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  expect((await anonymousPage.goto(preview.url()))?.status()).toBe(401);
  await anonymous.close();
  expect(
    (await preview.goto(new URL("/api/state", preview.url()).href))?.status(),
  ).toBe(404);
  await preview.close();
  await page
    .getByRole("button", { name: "Accept and authorize delivery" })
    .click();
  await complete("delivery", {
    headCommit: head,
    pullRequest: "https://github.com/fixture/rehearsal/pull/1",
  });
  await expect(
    page.getByRole("link", { name: "Open pull request" }),
  ).toBeVisible();
});

test("repository setup can retry a failure and ask only for an unresolved decision", async ({
  page,
  request,
}) => {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const state = await (await request.get("/api/state")).json();
  const roles = state.settings[0].roles;
  for (const role of Object.values(roles) as { model: string }[])
    role.model = "synthetic-model";
  expect(
    (await request.patch("/api/settings", { headers, data: { roles } })).ok(),
  ).toBeTruthy();
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Repository questions" },
    })
  ).json();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Repository questions", exact: true })
    .click();
  await page.getByRole("button", { name: "Add repository" }).click();
  await page.getByLabel("GitHub repository").fill("owner/multiple-apps");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const auth = { Authorization: "Bearer browser-test-worker" };
  const claim = async () =>
    (
      await request.post("/api/worker/claim", { headers: auth, data: {} })
    ).json();
  const complete = async (job: any, data: unknown) => {
    const result = await request.post(
      `/api/worker/runs/${job.run.id}/complete`,
      {
        headers: auth,
        data: { leaseToken: job.run.leaseToken, ...(data as object) },
      },
    );
    expect(result.ok(), await result.text()).toBeTruthy();
  };
  const first = await claim();
  expect(first.run.projectId).toBe(project.id);
  await complete(first, {
    status: "failed",
    output: "The repository credential needs access.",
  });
  await expect(
    page.getByText("The repository credential needs access."),
  ).toBeVisible();
  await page.getByText("Setup run details").click();
  await expect(
    page.getByText("Agent has not started. No model has been used yet."),
  ).toBeVisible();
  const retried = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/runs/${first.run.id}/resume`) &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Retry setup" }).click();
  expect((await retried).ok()).toBeTruthy();
  const retry = await claim();
  expect(retry.run.id).toBe(first.run.id);
  await complete(retry, {
    status: "succeeded",
    output: "Two applications",
    repositorySetup: {
      path: "/managed/apps",
      defaultBranch: "main",
      verification: [],
      summary: "Two apps have independent CI jobs.",
      question: "Which app should this project work on?",
    },
  });
  await expect(
    page.getByText("Which app should this project work on?"),
  ).toBeVisible();
  await page.getByLabel("Answer for multiple-apps").fill("The web application");
  const answered = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/repositories/${retry.run.repositoryId}/setup`) &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Continue setup" }).click();
  expect((await answered).ok()).toBeTruthy();
  const next = await claim();
  expect(next.context.handover).toContain("The web application");
  await complete(next, {
    status: "succeeded",
    output: "Web commands discovered",
    repositorySetup: {
      path: "/managed/apps",
      defaultBranch: "main",
      verification: ["npm ci", "npm run test:web"],
      summary: "The web CI job defines these commands.",
    },
  });
  await expect(page.locator(".repository-card")).toContainText("ready");
});

test("GitHub access can be authorized and disconnected through the UI", async ({
  page,
}) => {
  let connection: Record<string, string> = { status: "disconnected" };
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), github: connection },
    });
  });
  await page.route("**/api/github/connect", async (route) => {
    connection = { status: "awaiting_authorization", userCode: "ABCD-2345" };
    await route.fulfill({ status: 202, json: connection });
  });
  await page.route("**/api/github/disconnect", async (route) => {
    connection = { status: "disconnected" };
    await route.fulfill({ json: connection });
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Connect GitHub", exact: true })
    .click();
  await expect(page.getByLabel("GitHub authorization code")).toHaveText(
    "ABCD-2345",
  );
  await expect(
    page.getByRole("link", { name: "Authorize on GitHub" }),
  ).toHaveAttribute("href", "https://github.com/login/device");
  await page.getByRole("button", { name: "Cancel connection" }).click();
  await expect(page.getByLabel("GitHub authorization code")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Connect GitHub", exact: true })
    .click();
  await expect(page.getByLabel("GitHub authorization code")).toBeVisible();
  connection = { status: "connected", login: "fixture-owner" };
  await expect(
    page.getByRole("heading", { name: "GitHub connected as fixture-owner" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Disconnect GitHub" }).click();
  await expect(
    page.getByRole("button", { name: "Connect GitHub", exact: true }),
  ).toBeVisible();
});

test("Ask agent carries failure evidence into a project conversation", async ({
  page,
  request,
}) => {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const auth = { Authorization: "Bearer browser-test-worker" };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Diagnostic investigation" },
    })
  ).json();
  await request.post("/api/repositories", {
    headers,
    data: { projectId: project.id, remote: "fixture/diagnostic-repo" },
  });
  const job = await (
    await request.post("/api/worker/claim", { headers: auth, data: {} })
  ).json();
  expect(job.run.role).toBe("repository_setup");
  const output = "fatal: cannot exec '/tmp/askpass': Permission denied";
  expect(
    (
      await request.post(`/api/worker/runs/${job.run.id}/complete`, {
        headers: auth,
        data: { leaseToken: job.run.leaseToken, status: "failed", output },
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Diagnostic investigation", exact: true })
    .click();
  await page.getByRole("button", { name: "Ask agent", exact: true }).click();
  await expect(page.locator(".message-user")).toContainText(output);
  await expect(
    page.getByRole("link", { name: "View diagnostics" }),
  ).toHaveAttribute("href", `/api/projects/${project.id}/diagnostics`);
  const investigation = await (
    await request.post("/api/worker/claim", { headers: auth, data: {} })
  ).json();
  expect(investigation.run.role).toBe("conversation");
  expect(investigation.context.diagnostics.selectedRun.id).toBe(job.run.id);
  expect(investigation.context.diagnostics.selectedRun.output).toBe(output);
  expect(JSON.stringify(investigation.context.diagnostics)).not.toContain(
    "leaseToken",
  );
  expect(
    (
      await request.post(`/api/worker/runs/${investigation.run.id}/complete`, {
        headers: auth,
        data: {
          leaseToken: investigation.run.leaseToken,
          status: "succeeded",
          output:
            "The credential helper failed before authentication. Check the container's noexec mount.",
        },
      })
    ).ok(),
  ).toBeTruthy();
  await expect(page.locator(".message-assistant")).toContainText(
    "credential helper failed before authentication",
  );
});
