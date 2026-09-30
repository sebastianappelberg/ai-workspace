import { test, expect, type APIRequestContext } from "@playwright/test";

/** Connects a repository and completes its setup as the worker would. */
async function connectRepository(
  request: APIRequestContext,
  projectId: string,
  remote: string,
) {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const auth = { Authorization: "Bearer browser-test-worker" };
  const repo = await (
    await request.post("/api/repositories", {
      headers,
      data: { projectId, remote },
    })
  ).json();
  const job = await (
    await request.post("/api/worker/claim", { headers: auth, data: {} })
  ).json();
  expect(job.run.repositoryId).toBe(repo.id);
  const setup = await request.post(`/api/worker/runs/${job.run.id}/complete`, {
    headers: auth,
    data: {
      leaseToken: job.run.leaseToken,
      status: "succeeded",
      output: "Repository cloned on main.",
      repositorySetup: {
        path: `/repositories/${repo.name}`,
        defaultBranch: "main",
      },
    },
  });
  expect(setup.ok(), await setup.text()).toBeTruthy();
  return repo;
}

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
  const threadDate = page
    .locator(".item-list .item-card")
    .filter({ hasText: "A small garden" })
    .locator("small");
  await expect(threadDate).toContainText("Turn 0");
  await expect(page.locator(".detail-heading small")).toContainText("Turn 0");
  await page
    .getByLabel("Your message")
    .fill(
      "We agreed to plant thyme in the sunny bed. Reference: https://example.com/garden",
    );
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".message-user")).toContainText("plant thyme");
  await expect(threadDate).toContainText("Turn 0");
  await expect(page.locator(".detail-heading small")).toContainText("Turn 0");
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

test("thread card and detail heading count every agent reply", async ({
  page,
}) => {
  const conversationId = "turn-count-fixture";
  const timestamp = new Date().toISOString();
  let replyCount = 0;
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    state.conversations.push({
      id: conversationId,
      projectId: "everyday",
      title: "Turn count fixture",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    state.messages.push({
      id: "turn-count-question",
      conversationId,
      role: "user",
      content: "Question",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    for (let index = 1; index <= replyCount; index++)
      state.messages.push({
        id: `turn-count-reply-${index}`,
        conversationId,
        role: "assistant",
        content: `Reply ${index}`,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    await route.fulfill({ response, json: state });
  });
  for (let count = 0; count <= 2; count++) {
    replyCount = count;
    await page.goto("/");
    await page.getByRole("button", { name: /Conversations/ }).click();
    const card = page.locator(".item-list .item-card").filter({
      hasText: "Turn count fixture",
    });
    await expect(card.locator("small")).toContainText(`Turn ${count}`);
    await card.click();
    await expect(page.locator(".detail-heading small")).toContainText(
      `Turn ${count}`,
    );
  }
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
    page.getByText(
      "Waiting for the execution worker. Setup will start when it connects.",
    ),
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
          output: "Repository cloned.",
          repositorySetup: {
            path: "/managed/workspace",
            defaultBranch: "develop",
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
  await page.getByRole("tab", { name: "Plan" }).click();
  await page.getByRole("button", { name: "Edit details" }).click();
  await page
    .getByLabel("Writable repository")
    .selectOption({ label: "workspace" });
  await page
    .getByLabel("Scope and success criteria")
    .fill(
      "Add a count of unread incidents to the project overview. Verify its behavior with a focused test.",
    );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".plan-details")).toContainText("workspace");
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

test("reviewed plans stop for approval and reviewed results reach the owner as a pull request", async ({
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
  const repo = await connectRepository(
    request,
    project.id,
    "fixture/rehearsal",
  );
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
  await page.getByRole("button", { name: "Start planning" }).click();
  // The planner asks with choices; the owner answers with a click.
  await complete("planning", {
    output: "Two ways to do this.",
    questions: [
      {
        question: "Where should the note appear?",
        options: [
          { label: "Overview", description: "Seen first" },
          { label: "Settings" },
        ],
      },
    ],
  });
  const picker = page.locator(".question-picker");
  await picker.getByRole("button", { name: /Overview/ }).click();
  await expect(
    picker.getByRole("button", { name: /Overview/ }),
  ).toHaveAttribute("aria-pressed", "true");
  await picker.getByRole("button", { name: "Send answers" }).click();
  await expect(page.locator(".message-user").last()).toContainText(
    "Where should the note appear?",
  );
  await complete("planning", {
    output: "Drafted the plan.",
    plan: "# Plan\n\n- Add the note to the overview",
    details: { title: "A helpful overview note" },
  });
  await expect(page.locator(".plan-pane .plan-content")).toContainText(
    "Add the note to the overview",
  );
  await expect(page.locator(".detail-heading h2")).toHaveText(
    "A helpful overview note",
  );
  // With nothing to ask, the plan goes to review without an owner step, and
  // the findings go back to the planner.
  await complete("plan_review", {
    reviewPassed: false,
    output: JSON.stringify({
      passed: false,
      findings: ["Name the test file"],
      summary: "One gap.",
    }),
  });
  await expect(page.locator(".message-review")).toContainText(
    "Name the test file",
  );
  await expect(page.locator(".plan-next-step")).toContainText(
    "revising the plan for the review's findings",
  );
  // The planner disputes the finding, so the decision comes to the owner.
  await complete("planning", {
    output: "The test file follows from the change; naming it adds nothing.",
    plan: "# Plan\n\n- Add the note to the overview",
  });
  await expect(page.locator(".plan-next-step")).toContainText(
    "The planner disputed the review's finding and left the plan unchanged",
  );
  const approveAnyway = page.getByRole("button", { name: "Approve anyway" });
  await expect(approveAnyway).toBeDisabled();
  await page.getByLabel("I have read the findings").check();
  await approveAnyway.click();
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
  await complete("code_review", { headCommit: head, reviewPassed: true });
  await expect(
    page.locator(".run-card", { hasText: "code review" }),
  ).toContainText("Passed");
  await page
    .locator(".run-card > summary", { hasText: "implementation" })
    .click();
  const patch = page.locator(".artifact", { hasText: "changes.patch" });
  await patch.locator("summary").click();
  await expect(patch).toContainText("+ A helpful note");
  await page
    .locator(".artifact > summary", { hasText: "preview.html" })
    .click();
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
  // The reviewed commit goes out as a draft pull request without an owner step.
  await complete("delivery", {
    headCommit: head,
    pullRequest: "https://github.com/fixture/rehearsal/pull/1",
    pullRequestNumber: 1,
  });
  await expect(page.locator(".approval-box")).toContainText(
    "stays a draft while CI runs",
  );
  // A repository may have no CI; the wait for checks says when it ends.
  await expect(page.locator(".approval-box")).toContainText(
    "No CI checks yet; ready for your review at",
  );
  const auth = { Authorization: "Bearer browser-test-worker" };
  const observe = async (observation: Record<string, unknown>) => {
    const result = await request.post(`/api/worker/pull-requests/${work.id}`, {
      headers: auth,
      data: {
        observation: {
          state: "open",
          draft: true,
          headCommit: head,
          conflicting: false,
          checks: [],
          feedback: [],
          ...observation,
        },
      },
    });
    expect(result.ok(), await result.text()).toBeTruthy();
    return result.json();
  };
  const watched = await (
    await request.post("/api/worker/pull-requests", { headers: auth, data: {} })
  ).json();
  expect(watched.map((t: { number: number }) => t.number)).toEqual([1]);
  // Green CI makes it ready for the owner's review, with its preview.
  const passed = [{ id: "9", key: "1/test", name: "test", status: "passed" }];
  expect(
    await observe({
      checks: passed,
      previewUrl: "https://preview.example.dev",
    }),
  ).toEqual({ ready: true });
  expect(await observe({ draft: false, checks: passed })).toEqual({});
  await expect(page.locator(".approval-box")).toContainText(
    "Merging accepts the work",
  );
  await expect(
    page.getByRole("link", { name: "Review pull request #1" }),
  ).toHaveAttribute("href", "https://github.com/fixture/rehearsal/pull/1");
  await expect(
    page.getByRole("link", { name: "Open preview" }),
  ).toHaveAttribute("href", "https://preview.example.dev");
  await expect(page.locator(".pull-request-checks summary")).toContainText(
    "All 1 checks passed",
  );
  // Merging on GitHub is the acceptance.
  await observe({ state: "merged", draft: false });
  await expect(page.locator(".approval-box")).toContainText(
    "The pull request was merged",
  );
});

test("repository setup can retry a clone failure without asking for verification commands", async ({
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
  await expect(page.getByText("System clone · no model used")).toBeVisible();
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
    output: "Repository cloned",
    repositorySetup: {
      path: "/managed/apps",
      defaultBranch: "main",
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

test("failures carry their evidence into conversations and fixes", async ({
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
  await expect(
    page.getByRole("button", { name: "Copy context", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Ask agent", exact: true }).click();
  await expect(page.locator(".message-user")).toContainText(
    "attached source evidence",
  );
  const source = page.locator(".source-list details");
  await expect(source).toContainText("Repository setup: diagnostic-repo");
  await source.locator("summary").click();
  await expect(source.locator("pre")).toContainText(output);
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
  await expect(page.locator(".run-activity")).toContainText(
    "Preparing the workspace",
    { timeout: 10_000 },
  );
  expect(
    (
      await request.post(`/api/worker/runs/${investigation.run.id}/heartbeat`, {
        headers: auth,
        data: {
          leaseToken: investigation.run.leaseToken,
          agentStarted: true,
          progress: {
            steps: [
              "Reading context/context.json",
              "Running curl -H 'Authorization: Bearer abc123' https://example.com",
              "Searching for “askpass”",
            ],
            total: 5,
          },
        },
      })
    ).ok(),
  ).toBeTruthy();
  const activity = page.locator(".run-activity");
  await expect(activity.getByRole("status")).toContainText(
    "Searching for “askpass”",
    { timeout: 10_000 },
  );
  await expect(activity).toContainText("2 earlier steps");
  await expect(activity).toContainText("Bearer [redacted]");
  await expect(activity).not.toContainText("abc123");
  expect(
    (
      await request.post(`/api/worker/runs/${investigation.run.id}/complete`, {
        headers: auth,
        data: {
          leaseToken: investigation.run.leaseToken,
          status: "succeeded",
          output: [
            "The credential helper failed before authentication. Check the container's noexec mount.",
            "```work-item",
            JSON.stringify({
              title: "Stop executing askpass from /tmp",
              description: "Use a shell credential helper instead.",
            }),
            "```",
          ].join("\n"),
        },
      })
    ).ok(),
  ).toBeTruthy();
  await expect(page.locator(".message-assistant")).toContainText(
    "credential helper failed before authentication",
  );
  await expect(page.locator(".message-assistant")).not.toContainText(
    "work-item",
  );
  const chip = page.locator(".work-chip");
  await expect(chip).toContainText("Stop executing askpass from /tmp");
  await expect(
    chip.getByRole("button", { name: "Implement directly" }),
  ).toBeVisible();
  await expect(activity).toHaveCount(0);
  await page.locator(".nav-item", { hasText: "Attention" }).click();
  const row = page
    .locator(".attention-row")
    .filter({ hasText: "Repository setup: diagnostic-repo" });
  await row.getByRole("button", { name: "Fix", exact: true }).click();
  await expect(page.locator(".detail-heading h2")).toHaveText(
    "Fix: Repository setup: diagnostic-repo",
  );
  // The repository is not ready, so the fix waits as a draft with its reason.
  await expect(page.locator(".toast")).toContainText(
    "Repository setup must finish",
  );
  await expect(page.locator(".plan-chat .source-list")).toContainText(
    "Repository setup: diagnostic-repo",
  );
});

test("stopped work says why and what to do next", async ({ page, request }) => {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const auth = { Authorization: "Bearer browser-test-worker" };
  const post = async (
    path: string,
    data: unknown,
    extra: Record<string, string> = headers,
  ) => {
    const result = await request.post(path, { headers: extra, data });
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
  const project = await post("/api/projects", { name: "Stopped work" });
  const repo = await connectRepository(request, project.id, "fixture/stopped");
  const work = await post("/api/work-items", {
    projectId: project.id,
    description: "Explain pauses\nWith more detail on the second line.",
    repositoryId: repo.id,
    start: "plan",
  });
  expect(work.title).toBe("Explain pauses");
  const finish = async (data: Record<string, unknown>) => {
    const claimed = await post("/api/worker/claim", {}, auth);
    await post(
      `/api/worker/runs/${claimed.run.id}/complete`,
      { leaseToken: claimed.run.leaseToken, ...data },
      auth,
    );
  };
  // The drafted plan goes to review on its own.
  await finish({ status: "succeeded", output: "Drafted.", plan: "# Plan" });
  await finish({
    status: "failed",
    output:
      "Failed to authenticate: OAuth session expired and could not be refreshed",
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Stopped work", exact: true }).click();
  await page.locator(".nav-item", { hasText: "Work items" }).click();
  await page.getByRole("button", { name: /Explain pauses/ }).click();
  const blocker = page.locator(".blocker");
  await expect(blocker).toContainText("sign-in needs renewal");
  await expect(blocker).toContainText("not a repository permission problem");
  await expect(page.locator(".item-card.selected")).toContainText(
    "sign-in needs renewal",
  );
});

test("a usage limit can be sidestepped by continuing on another harness", async ({
  page,
  request,
}) => {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const auth = { Authorization: "Bearer browser-test-worker" };
  const post = async (
    path: string,
    data: unknown,
    extra: Record<string, string> = headers,
  ) => {
    const result = await request.post(path, { headers: extra, data });
    expect(result.ok(), await result.text()).toBeTruthy();
    return result.json();
  };
  const state = await (await request.get("/api/state")).json();
  const roles = state.settings[0].roles;
  for (const value of Object.values(roles) as { model: string }[])
    value.model = "synthetic-browser-model";
  roles.planning.harness = "codex";
  expect(
    (await request.patch("/api/settings", { headers, data: { roles } })).ok(),
  ).toBeTruthy();
  const project = await post("/api/projects", { name: "Limited work" });
  const repo = await connectRepository(request, project.id, "fixture/limited");
  const work = await post("/api/work-items", {
    projectId: project.id,
    description: "Outlast limits",
    repositoryId: repo.id,
    start: "plan",
  });
  const claimed = await post("/api/worker/claim", {}, auth);
  await post(
    `/api/worker/runs/${claimed.run.id}/complete`,
    {
      leaseToken: claimed.run.leaseToken,
      status: "paused",
      output: "You have hit your usage limit",
      stopReason: "quota",
      retryAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    auth,
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Limited work", exact: true }).click();
  await page.locator(".nav-item", { hasText: "Work items" }).click();
  await page.getByRole("button", { name: /Outlast limits/ }).click();
  const blocker = page.locator(".blocker");
  await expect(blocker).toContainText("usage limit reached");
  await blocker.getByText("Continue with another model").click();
  await expect(blocker.getByLabel("Harness")).toHaveValue("claude");
  await blocker.getByLabel("Model").selectOption("opus");
  await blocker.getByRole("button", { name: "Continue now" }).click();
  await expect(page.locator(".blocker")).toHaveCount(0);
  const after = await (await request.get("/api/state")).json();
  const runs = after.runs.filter(
    (run: { workItemId?: string }) => run.workItemId === work.id,
  );
  expect(runs).toHaveLength(2);
  expect(runs[0]).toMatchObject({ status: "failed", supersededBy: runs[1].id });
  expect(runs[1]).toMatchObject({
    status: "queued",
    harness: "claude",
    model: "opus",
  });
  expect(runs[1].sessionId).toBeUndefined();
  // Later planning turns keep the model until the owner switches back.
  const choices = page.locator(".model-choices");
  await expect(choices).toContainText("planning uses claude · opus");
  await choices.getByRole("button", { name: "Use Settings" }).click();
  await expect(choices).toHaveCount(0);
});

test("settings offer the reported models and reasoning levels of each harness", async ({
  page,
  request,
}) => {
  expect(
    (
      await request.post("/api/worker/harnesses", {
        headers: { Authorization: "Bearer browser-test-worker" },
        data: {
          catalogs: [
            {
              harness: "codex",
              version: "9.9.9",
              checkedAt: new Date().toISOString(),
              models: [
                {
                  id: "gpt-reported",
                  name: "GPT-Reported",
                  efforts: ["low", "medium"],
                  defaultEffort: "medium",
                },
              ],
            },
          ],
        },
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto("/");
  await page.locator(".nav-item", { hasText: "⚙" }).click();
  await expect(page.getByText("Codex 9.9.9")).toBeVisible();
  const planning = page.getByRole("group", { name: "Planning" });
  const harness = planning.getByLabel("Harness", { exact: true });
  const model = planning.getByLabel("Model", { exact: true });
  const effort = planning.getByLabel("Reasoning effort", { exact: true });
  await expect(harness).toHaveValue("codex");
  const saved = await model.inputValue();
  await model.selectOption("gpt-reported");
  await expect(effort).toHaveValue("medium");
  await expect(effort.locator("option")).toHaveText([
    "Low",
    "Medium (model default)",
  ]);
  await harness.selectOption("claude");
  await expect(model).toHaveValue("");
  await expect(model.locator("option[value='gpt-reported']")).toHaveCount(0);
  await model.selectOption("opus");
  await effort.selectOption("max");
  await expect(effort).toHaveValue("max");
  await harness.selectOption("codex");
  await expect(model).toHaveValue(saved);
  // A fallback is optional; the other harness is offered first.
  const review = page.getByRole("group", { name: "Review" });
  const fallback = review.getByLabel("Fallback model");
  await expect(fallback).toHaveValue("");
  const fallbacks = async () =>
    (await (await request.get("/api/state")).json()).settings[0].fallbacks;
  await fallback.selectOption("gpt-reported");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect
    .poll(async () => (await fallbacks())?.review)
    .toMatchObject({ harness: "codex", model: "gpt-reported" });
  await fallback.selectOption("");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect.poll(async () => (await fallbacks())?.review).toBeUndefined();
});

test("archive confirmation and read-only history persist across reloads", async ({
  page,
  request,
}) => {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const projectResponse = await request.post("/api/projects", {
    headers,
    data: { name: "Archive browser" },
  });
  expect(projectResponse.ok()).toBeTruthy();
  const project = await projectResponse.json();
  const workResponse = await request.post("/api/work-items", {
    headers,
    data: {
      projectId: project.id,
      title: "Obsolete draft",
      description: "Preserve this decision",
    },
  });
  expect(workResponse.ok()).toBeTruthy();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Archive browser", exact: true })
    .click();
  await page.locator(".nav-item", { hasText: "Work items" }).click();
  await page.getByRole("button", { name: /Obsolete draft/ }).click();
  await expect(
    page.getByRole("button", { name: "View archived work" }),
  ).toBeHidden();
  page.once("dialog", (dialog) => dialog.dismiss());
  await page.getByRole("button", { name: "Archive work item" }).click();
  await expect(page.locator(".item-card")).toContainText("Obsolete draft");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Archive work item" }).click();
  await expect(page.locator(".item-card")).toHaveCount(0);
  await page.getByLabel("More work item options").click();
  await page.getByRole("button", { name: "View archived work" }).click();
  await expect(
    page.getByRole("heading", { name: "Archived work" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Obsolete draft/ }).click();
  await expect(page.locator(".archived-history")).toContainText(
    "Preserve this decision",
  );
  await expect(page.locator(".archived-history")).toContainText("read-only");
  await expect(
    page.getByRole("button", { name: "Archive work item" }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".archived-history")).toBeVisible();
  await page.reload();
  await page
    .getByRole("button", { name: "Archive browser", exact: true })
    .click();
  await page.locator(".nav-item", { hasText: "Work items" }).click();
  await expect(page.locator(".item-card")).toHaveCount(0);
  await page.getByLabel("More work item options").click();
  await page.getByRole("button", { name: "View archived work" }).click();
  await expect(page.locator(".item-card")).toContainText("Obsolete draft");
  await page.getByRole("button", { name: "Back to work items" }).click();
  await expect(page.locator(".item-card")).toHaveCount(0);
});

test("unavailable archive reason is visible on mobile", async ({
  page,
  request,
}) => {
  const headers = { Origin: "http://127.0.0.1:4173" };
  const projectResponse = await request.post("/api/projects", {
    headers,
    data: { name: "Archive reason" },
  });
  expect(projectResponse.ok()).toBeTruthy();
  const project = await projectResponse.json();
  const originalResponse = await request.post("/api/work-items", {
    headers,
    data: {
      projectId: project.id,
      title: "Original work",
      description: "Keep this while dependent work is active",
    },
  });
  expect(originalResponse.ok()).toBeTruthy();
  const original = await originalResponse.json();
  const dependentResponse = await request.post("/api/work-items", {
    headers,
    data: {
      projectId: project.id,
      title: "Dependent work",
      description: "Needs the original work",
      dependsOn: [original.id],
    },
  });
  expect(dependentResponse.ok()).toBeTruthy();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Archive reason", exact: true })
    .click();
  await page.locator(".nav-item", { hasText: "Work items" }).click();
  await page.getByRole("button", { name: /Original work/ }).click();
  const archive = page.getByRole("button", { name: "Archive work item" });
  const reason = page.getByText("Required by Dependent work", { exact: true });
  await expect(archive).toBeDisabled();
  await expect(reason).toBeVisible();
  await expect(reason).toHaveAttribute("id", `archive-reason-${original.id}`);
  await expect(archive).toHaveAttribute(
    "aria-describedby",
    `archive-reason-${original.id}`,
  );
});
