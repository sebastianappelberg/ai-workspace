import { test, expect } from "./fixtures.ts";
import { LAUNCHER } from "./workbench-helpers.ts";

test("authentication failures offer diagnostics before requiring a new login", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const worker = { Authorization: "Bearer browser-worker" };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Authentication recovery" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Check authentication",
        requestId: "auth-recovery",
        model: { harness: "claude", model: "fixture-claude", effort: "high" },
      },
    })
  ).json();
  let selected: any;
  for (let i = 0; i < 10; i++) {
    const work = await (
      await request.post("/api/worker/claim", { headers: worker, data: {} })
    ).json();
    expect(work?.kind).toBe("turn");
    const job = work.job;
    if (job.session.id === session.id) {
      selected = job;
      break;
    }
    await request.post(`/api/worker/executions/${job.execution.id}/complete`, {
      headers: worker,
      data: {
        leaseToken: job.execution.leaseToken,
        status: "succeeded",
        output: "Fixture complete",
      },
    });
  }
  expect(selected).toBeTruthy();
  await request.post(
    `/api/worker/executions/${selected.execution.id}/complete`,
    {
      headers: worker,
      data: {
        leaseToken: selected.execution.leaseToken,
        status: "failed",
        error:
          "Failed to authenticate: OAuth session expired and could not be refreshed",
        output: "Authentication failed",
      },
    },
  );
  await page.goto("/");
  await expect(
    page.getByText(
      "claude authentication failed in a session. Check its diagnostics and retry; sign in again if the login cannot be renewed.",
      { exact: true },
    ),
  ).toBeVisible();
  await request.post("/api/sessions", {
    headers,
    data: {
      projectId: project.id,
      prompt: "Retry authentication",
      requestId: "auth-recovery-success",
      model: { harness: "claude", model: "fixture-claude", effort: "high" },
    },
  });
  const recovered = (
    await (
      await request.post("/api/worker/claim", { headers: worker, data: {} })
    ).json()
  ).job;
  expect(recovered.execution.harness).toBe("claude");
  await request.post(
    `/api/worker/executions/${recovered.execution.id}/complete`,
    {
      headers: worker,
      data: {
        leaseToken: recovered.execution.leaseToken,
        status: "succeeded",
        output: "Authentication recovered",
      },
    },
  );
  await expect(
    page.getByText(/claude authentication failed in a session/),
  ).toHaveCount(0);
});

test("a worker crash releases an abandoned turn and lets the owner resume without a worker", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Worker crash recovery" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Continue after a worker crash",
        requestId: "worker-crash",
      },
    })
  ).json();
  const leased = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("button", { name: "Stop", exact: true }),
  ).toBeVisible();
  expect(
    (
      await request.post("/api/test/expire-lease", {
        headers,
        data: { sessionId: session.id, deferRecovery: true },
      })
    ).ok(),
  ).toBe(true);
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  await expect(resume).toBeVisible();
  await expect(
    page
      .getByText("Worker lease expired; resume to reconcile saved results", {
        exact: false,
      })
      .first(),
  ).toBeVisible();
  await resume.click();
  await expect(resume).toHaveCount(0);
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  expect(view.session.status).toBe("queued");
  expect(view.session.writer).toBeNull();
  expect(view.executions.at(-1).id).toBe(leased.id);
  expect(view.executions.at(-1).status).toBe("queued");
});

test("failed and paused turns retain progress, show readable reasons, and retry the same execution", async ({
  baseURL,
  page,
  request,
}) => {
  const origin = baseURL!;
  const state = await (await request.get("/api/state")).json();
  for (const status of ["failed", "paused"] as const) {
    const response = await request.post("/api/sessions", {
      headers: { origin },
      data: {
        projectId: state.projects[0].id,
        prompt: `Recovery journey ${status}`,
        requestId: `recovery-${status}`,
        model: { harness: "claude", model: "fixture-claude", effort: "high" },
      },
    });
    expect(response.ok()).toBe(true);
    const session = await response.json();
    const before = await (
      await request.get(`/api/sessions/${session.id}`)
    ).json();
    const stopped = await request.post("/api/test/review-step", {
      headers: { origin },
      data: {
        sessionId: session.id,
        status,
        output: "",
        reply: "Changes saved. Checking browser coverage.",
        error:
          status === "failed"
            ? "Provider connection lost"
            : "Interrupted by owner or worker shutdown",
      },
    });
    expect(stopped.ok()).toBe(true);
    await page.goto("/");
    await page
      .getByRole("button", { name: session.title, exact: true })
      .first()
      .click();
    await expect(
      page
        .getByRole("article")
        .filter({ hasText: "Changes saved. Checking browser coverage." }),
    ).toBeVisible();
    await expect(page.locator(".inline-notice")).toContainText(
      status === "failed"
        ? "Provider connection lost"
        : "Interrupted by owner or worker shutdown",
    );
    await page
      .getByRole("button", {
        name: status === "failed" ? "Retry turn" : "Resume",
        exact: true,
      })
      .click();
    await expect
      .poll(
        async () =>
          (await (await request.get(`/api/sessions/${session.id}`)).json())
            .session.status,
      )
      .toBe("queued");
    const retry = await (
      await request.get(`/api/sessions/${session.id}`)
    ).json();
    expect(retry.executions).toHaveLength(1);
    expect(retry.executions[0].id).toBe(before.executions[0].id);
    const completed = await request.post("/api/test/review-step", {
      headers: { origin },
      data: { sessionId: session.id, output: "Done. Browser checks pass." },
    });
    expect(completed.ok()).toBe(true);
    await expect(
      page
        .getByRole("article")
        .filter({ hasText: "Done. Browser checks pass." }),
    ).toBeVisible();
    await expect(page.locator(".inline-notice")).toHaveCount(0);
  }
});

test("long provider errors wrap and scroll while retry stays visible on desktop and mobile", async ({
  baseURL,
  page,
  request,
}) => {
  const origin = baseURL!;
  const state = await (await request.get("/api/state")).json();
  const response = await request.post("/api/sessions", {
    headers: { origin },
    data: {
      projectId: state.projects[0].id,
      prompt: "Retry a long provider error",
      requestId: "long-error-layout",
    },
  });
  expect(response.ok()).toBe(true);
  const session = await response.json();
  const error =
    "Reached maximum number of turns (40)\n" +
    JSON.stringify({
      type: "result",
      detail: "x".repeat(4800),
      end: "Complete diagnostic retained",
    });
  const stopped = await request.post("/api/test/review-step", {
    headers: { origin },
    data: {
      sessionId: session.id,
      status: "failed",
      output: "",
      reply: "Changes saved.",
      error,
    },
  });
  expect(stopped.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  const retry = page.getByRole("button", { name: "Retry turn", exact: true });
  const message = page.locator(".inline-notice > span");
  await expect(message).toHaveText(error);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(retry).toBeInViewport({ ratio: 1 });
    const bounds = await retry.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    const overflow = await message.evaluate((element) => ({
      horizontal: element.scrollWidth - element.clientWidth,
      vertical: element.scrollHeight - element.clientHeight,
      height: element.clientHeight,
    }));
    expect(overflow.horizontal).toBeLessThanOrEqual(1);
    expect(overflow.vertical).toBeGreaterThan(0);
    expect(overflow.height).toBeLessThan(100);
  }
  await retry.click();
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .session.status,
    )
    .toBe("queued");
  const completed = await request.post("/api/test/review-step", {
    headers: { origin },
    data: { sessionId: session.id, output: "Retry completed." },
  });
  expect(completed.ok()).toBe(true);
  await expect(page.locator(".inline-notice")).toHaveCount(0);
});

test("quiet overview, visible project selection, and continuous queued conversation", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Workbench", level: 1 }),
  ).toBeVisible();
  // The shortcut hint is for desktops; phones never show it.
  const hint = page.locator(".overview-header .keyboard-hint");
  await expect(hint).toBeVisible();
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(hint).toBeHidden();
  await page.setViewportSize(viewport);
  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session" })
    .click();
  await page
    .getByLabel("Project", { exact: true })
    .selectOption({ label: "Garden" });
  const launcher = page.getByLabel(LAUNCHER, { exact: true });
  await launcher.fill("Could we experiment with a seasonal calendar?");
  // Work that matches no session is started where the owner chose.
  await expect(
    page.getByRole("option", {
      name: /Start in Garden: Could we experiment with a seasonal calendar\?/,
    }),
  ).toHaveAttribute("aria-selected", "true");
  await launcher.press("Enter");
  await expect(
    page.getByRole("heading", {
      name: "Could we experiment with a seasonal calendar?",
    }),
  ).toBeVisible();
  await page
    .getByLabel("Message", { exact: true })
    .fill("Implement a small experiment");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(
    page
      .getByRole("article")
      .filter({ hasText: "Implement a small experiment" }),
  ).toBeVisible();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue("");
});

test("session switching and reconnect preserve drafts and selected panel", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await page
    .getByLabel("Message", { exact: true })
    .fill("Draft feedback that should survive switching");
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.keyboard.press("Control+e");
  await page.getByLabel(LAUNCHER, { exact: true }).fill("writing");
  await page
    .getByRole("dialog")
    .getByRole("option", { name: /Think through a writing tool/ })
    .click();
  await page.getByLabel("Message", { exact: true }).fill("A separate draft");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
    "Draft feedback that should survive switching",
  );
  await expect(
    page.getByRole("tab", { name: "Context", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
    "Draft feedback that should survive switching",
  );
  await expect(
    page.getByRole("tab", { name: "Context", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("button", { name: /pin supporting panel/i }),
  ).toHaveCount(0);
});

test("manual modes persist from session creation, Shift+Tab keeps draft focus, and the session lock wins", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  const target = dialog.getByLabel("Project", { exact: true });
  // Project work starts in Plan; the Workspace, whose actions need Build, in Build.
  await target.selectOption({ label: "Workspace" });
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Build" }),
  ).toBeVisible();
  await target.selectOption({ label: "Garden" });
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  const prompt = dialog.getByLabel(LAUNCHER, { exact: true });
  await prompt.fill("Fix the sample app with manual modes");
  await prompt.press("Shift+Tab");
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Build" }),
  ).toBeVisible();
  await expect(prompt).toBeFocused();
  // Second Shift+Tab on a project target cycles to Orchestrate; Workspace falls back to Build.
  await prompt.press("Shift+Tab");
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Orchestrate" }),
  ).toBeVisible();
  await target.selectOption({ label: "Workspace" });
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Build" }),
  ).toBeVisible();
  await target.selectOption({ label: "Garden" });
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Orchestrate" }),
  ).toBeVisible();
  // Third Shift+Tab cycles back to Plan, which stays when switching to Workspace.
  await prompt.press("Shift+Tab");
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  await target.selectOption({ label: "Workspace" });
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  await target.selectOption({ label: "Garden" });
  await prompt.press("Enter");
  await expect(
    page.getByRole("heading", {
      name: "Fix the sample app with manual modes",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  const id = await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  );
  const initial = await (await request.get(`/api/sessions/${id}`)).json();
  expect(initial.executions[0].editable).toBe(false);
  expect(initial.messages[0].mode).toBe("plan");
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("Go ahead");
  await message.press("Shift+Tab");
  await expect(message).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Turn mode: Build" }),
  ).toBeVisible();
  await expect(message).toHaveValue("Go ahead");
  await message.press("Enter");
  await expect(message).toHaveValue("");
  const next = await (await request.get(`/api/sessions/${id}`)).json();
  const sent = next.messages.find(
    (m: { content: string }) => m.content === "Go ahead",
  );
  expect(sent.mode).toBe("build");
  expect(
    next.executions.find((e: { messageId: string }) => e.messageId === sent.id)
      .editable,
  ).toBe(true);
  await message.press("Shift+Tab");
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Turn mode: Plan" }).click();
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  const context = page.locator(".context-panel");
  const lock = context.getByRole("checkbox", { name: "Read-only lock" });
  await expect(lock).toBeHidden();
  await context.getByText("Advanced settings", { exact: true }).click();
  await lock.click();
  await expect(lock).toBeChecked();
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toHaveAttribute("title", /Advanced settings/);
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Take manual control", exact: true }),
  ).toBeDisabled();
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeDisabled();
  await context.getByText("Advanced settings", { exact: true }).click();
  await expect(lock).toBeChecked();
  await lock.click();
  await expect(lock).not.toBeChecked();
  await expect(
    page.getByRole("button", { name: "Turn mode: Build" }),
  ).toBeEnabled();
  const unlocked = await (await request.get(`/api/sessions/${id}`)).json();
  expect(unlocked.session.readOnly).toBe(false);
});

test("a queued session held by a restarting worker explains why, can be stopped and archived", async ({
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
        prompt: "Stuck in the queue",
        requestId: "stuck-queue",
      },
    })
  ).json();
  await request.post("/api/test/worker-status", {
    headers,
    data: { status: "draining" },
  });
  try {
    await page.goto("/");
    await expect(page.getByText("The worker is restarting")).toBeVisible();
    const link = page.getByRole("button", {
      name: "Stuck in the queue",
      exact: true,
    });
    // Waiting work is a hollow amber ring, never the green of running work.
    await expect(link.locator(".status-dot")).toHaveClass(/queued held/);
    await link.click();
    await expect(
      page.getByRole("status").getByText(/worker restarts with changed code/),
    ).toBeVisible();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Archive session" }).click();
    await expect(page.getByText("This session is archived.")).toBeVisible();
    const archived = await (
      await request.get(`/api/sessions/${session.id}`)
    ).json();
    expect(archived.session.status).toBe("paused");
  } finally {
    await request.post("/api/test/worker-status", {
      headers,
      data: { status: null },
    });
  }
});

test("sub-sessions sit under their parent in the sidebar and link back to it", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const worker = { Authorization: "Bearer browser-worker" };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Sub-session tree" },
    })
  ).json();
  const parent = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Build the importer in steps",
        requestId: "tree-parent",
        mode: "build",
      },
    })
  ).json();
  let job: any;
  for (let i = 0; i < 10 && !job; i++) {
    const work = await (
      await request.post("/api/worker/claim", { headers: worker, data: {} })
    ).json();
    expect(work?.kind).toBe("turn");
    if (work.job.session.id === parent.id) job = work.job;
    else
      await request.post(
        `/api/worker/executions/${work.job.execution.id}/complete`,
        {
          headers: worker,
          data: {
            leaseToken: work.job.execution.leaseToken,
            status: "succeeded",
            output: "Fixture complete",
          },
        },
      );
  }
  expect(job).toBeTruthy();
  // The parent's agent starts a sub-session through its session tool.
  const started = await request.post(
    `/api/worker/executions/${job.execution.id}/sessions`,
    {
      headers: worker,
      data: {
        leaseToken: job.execution.leaseToken,
        action: "start",
        input: { prompt: "Step one: parse the files" },
      },
    },
  );
  expect(started.ok()).toBe(true);
  // It awaits the sub-session, to continue once it stops.
  const awaited = await request.post(
    `/api/worker/executions/${job.execution.id}/sessions`,
    {
      headers: worker,
      data: {
        leaseToken: job.execution.leaseToken,
        action: "await",
        input: { sessionIds: [(await started.json()).result.sessionId] },
      },
    },
  );
  expect(awaited.ok()).toBe(true);
  await request.post(`/api/worker/executions/${job.execution.id}/complete`, {
    headers: worker,
    data: {
      leaseToken: job.execution.leaseToken,
      status: "succeeded",
      output: "Started step one",
    },
  });
  // The sub-session's turn ends with a question, which ends the await.
  const child = await (
    await request.post("/api/worker/claim", { headers: worker, data: {} })
  ).json();
  expect(child.job.session.parentId).toBe(parent.id);
  await request.post(
    `/api/worker/executions/${child.job.execution.id}/complete`,
    {
      headers: worker,
      data: {
        leaseToken: child.job.execution.leaseToken,
        status: "succeeded",
        output: "The parser plan is ready.\n\nShould it skip bad rows?",
        question: true,
      },
    },
  );
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Projects and sessions" });
  const parentRow = nav.getByRole("button", {
    name: "Build the importer in steps",
    exact: true,
  });
  const childRow = nav.getByRole("button", {
    name: "Step one: parse the files, sub-session",
  });
  await expect(childRow).toBeVisible();
  // Indented under its parent, right after it.
  const [parentBox, childBox] = [
    (await parentRow.boundingBox())!,
    (await childRow.boundingBox())!,
  ];
  expect(childBox.y).toBeGreaterThan(parentBox.y);
  expect(
    await childRow.evaluate((el) => getComputedStyle(el).paddingLeft),
  ).not.toBe(
    await parentRow.evaluate((el) => getComputedStyle(el).paddingLeft),
  );
  // The parent's toggle folds its sub-sessions away, and the fold persists.
  await nav
    .getByRole("button", {
      name: "Hide sub-sessions of Build the importer in steps",
    })
    .click();
  await expect(childRow).toBeHidden();
  const show = nav.getByRole("button", {
    name: "Show 1 sub-session of Build the importer in steps",
  });
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(show).toBeVisible();
  await expect(childRow).toBeHidden();
  await show.click();
  await expect(childRow).toBeVisible();
  await childRow.click();
  // The parent's agent wrote the prompt: it isn't shown as the owner's.
  const prompt = page.locator("article.message.user").first();
  await expect(prompt.locator(".message-label")).toContainText(
    "Parent session",
  );
  await expect(prompt).not.toHaveClass(/own/);
  await page
    .getByRole("button", { name: "↳ Build the importer in steps" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Build the importer in steps" }),
  ).toBeVisible();
  // The parent's continuation shows each awaited sub-session at a glance,
  // not the reply's text.
  const report = page.locator("article.message").filter({
    hasText: "Awaited sub-sessions",
  });
  await expect(report).toContainText("Has questions");
  await expect(report).toContainText("The parser plan is ready.");
  await expect(report).not.toContainText("Should it skip bad rows?");
  await expect(report).not.toContainText("Report back:");
  await expect(report).not.toHaveClass(/own/);
  await report
    .getByRole("button", { name: /Step one: parse the files/ })
    .click();
  await expect(
    page.getByRole("heading", { name: "Step one: parse the files" }),
  ).toBeVisible();
});

test("orchestrate sessions default to Artifacts, toggle only Orchestrate and Plan, and hide edit/runtime controls", async ({
  page,
  request,
}) => {
  await page.goto("/");
  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Project", { exact: true })
    .selectOption({ label: "Garden" });
  const prompt = dialog.getByLabel(LAUNCHER, { exact: true });
  await prompt.fill("Orchestrate the garden redesign");
  await prompt.press("Shift+Tab");
  await prompt.press("Shift+Tab");
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Orchestrate" }),
  ).toBeVisible();
  await prompt.press("Enter");
  await expect(
    page.getByRole("heading", {
      name: "Orchestrate the garden redesign",
      exact: true,
    }),
  ).toBeVisible();
  const id = await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  );
  const view = await (await request.get(`/api/sessions/${id}`)).json();
  expect(view.session.orchestrate).toBe(true);
  expect(view.executions[0].editable).toBe(false);
  expect(view.executions[0].mode).toBe("orchestrate");

  await expect(page.locator(".orchestrate-badge")).toHaveText("Orchestrate");
  await expect(
    page.getByRole("tab", { name: "Artifacts", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  for (const hidden of ["Preview", "Changes", "Terminal"])
    await expect(
      page.getByRole("tab", { name: hidden, exact: true }),
    ).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Merge/ })).toHaveCount(0);

  // Mode toggle cycles strictly between Orchestrate and Plan.
  await page.getByRole("button", { name: "Turn mode: Orchestrate" }).click();
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Turn mode: Plan" }).click();
  await expect(
    page.getByRole("button", { name: "Turn mode: Orchestrate" }),
  ).toBeVisible();

  // Files is read-only (no Take control or New file buttons).
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Take control", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "New file", exact: true }),
  ).toHaveCount(0);

  // Context hides runtime environment and project data.
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  const context = page.locator(".context-panel");
  await expect(
    context.getByText("Session environment", { exact: true }),
  ).toHaveCount(0);
  await expect(context.getByText("Project data", { exact: true })).toHaveCount(
    0,
  );
});

test("Plan-only sessions default to Artifacts, hide edit/runtime/delivery controls, and reveal them once a Build turn starts", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const worker = { Authorization: "Bearer browser-worker" };
  await page.goto("/");
  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Project", { exact: true })
    .selectOption({ label: "Garden" });
  const prompt = dialog.getByLabel(LAUNCHER, { exact: true });
  await prompt.fill("Plan the garden layout");
  await expect(
    dialog.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  await prompt.press("Enter");
  await expect(
    page.getByRole("heading", {
      name: "Plan the garden layout",
      exact: true,
    }),
  ).toBeVisible();
  const id = await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  );
  expect(id).toBeTruthy();

  // Plan-only state before any runtime or Build turn.
  await expect(
    page.getByRole("tab", { name: "Artifacts", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  for (const visible of ["Artifacts", "Files", "Activity", "Context"])
    await expect(
      page.getByRole("tab", { name: visible, exact: true }),
    ).toBeVisible();
  for (const hidden of ["Preview", "Changes", "Terminal"])
    await expect(
      page.getByRole("tab", { name: hidden, exact: true }),
    ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Merge to main", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".review-menu")).toHaveCount(0);
  await expect(
    page
      .locator(".session-menu")
      .getByRole("button", { name: "Review this", exact: true }),
  ).toHaveCount(0);

  // Context hides runtime controls and keeps planning/settings controls.
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  const context = page.locator(".context-panel");
  for (const hidden of [
    "Session environment",
    "Startup timings",
    "Resource use",
    "Project data",
  ])
    await expect(context.getByText(hidden, { exact: true })).toHaveCount(0);
  for (const visible of [
    "Advanced settings",
    "Project instructions",
    "Documents",
    "Diagnostics and logs",
    "Project setup",
  ])
    await expect(context.getByText(visible, { exact: true })).toBeVisible();
  await context.getByText("Advanced settings", { exact: true }).click();
  await expect(
    context.getByRole("checkbox", { name: "Read-only lock" }),
  ).toBeVisible();

  // Complete the Plan turn with a sleeping checkout and matching revisions.
  const leased = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: id },
    })
  ).json();
  const evidence = await request.post(
    `/api/worker/executions/${leased.id}/evidence`,
    {
      headers: worker,
      data: {
        leaseToken: leased.leaseToken,
        environment: {
          status: "sleeping",
          services: [],
          revision: "a".repeat(40),
          baseRevision: "a".repeat(40),
        },
      },
    },
  );
  expect(evidence.ok()).toBe(true);
  const completed = await request.post(
    `/api/worker/executions/${leased.id}/complete`,
    {
      headers: worker,
      data: {
        leaseToken: leased.leaseToken,
        status: "succeeded",
        output: "Plan ready.",
      },
    },
  );
  expect(completed.ok()).toBe(true);

  // Still Plan-only; Files is read-only once the checkout exists.
  await expect(
    page.getByRole("tab", { name: "Preview", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  const find = page.getByLabel("Find a file", { exact: true });
  await expect(find).toBeVisible();
  await expect(
    page.getByText("Find a file above to inspect it."),
  ).toBeVisible();
  await expect(page.getByText("Take control to edit.")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Take control", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "New file", exact: true }),
  ).toHaveCount(0);
  await find.fill("README.md");
  await page.getByRole("option", { name: "README.md", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Garden");
  await expect(
    page.getByRole("button", { name: "Save file", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Reload", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator(".files-panel .panel-toolbar").last(),
  ).toContainText("README.md");
  await expect(
    page.locator(".files-panel .panel-toolbar").last(),
  ).not.toContainText("Saved ·");

  // Switching to Build and sending a turn reveals all Build panels and controls.
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("Implement the plan");
  await message.press("Shift+Tab");
  await expect(
    page.getByRole("button", { name: "Turn mode: Build" }),
  ).toBeVisible();
  await message.press("Enter");
  for (const visible of [
    "Preview",
    "Artifacts",
    "Changes",
    "Files",
    "Terminal",
    "Activity",
    "Context",
  ])
    await expect(
      page.getByRole("tab", { name: visible, exact: true }),
    ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Merge to main", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Take control", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "New file", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save file", exact: true }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await expect(
    context.getByText("Session environment", { exact: true }),
  ).toBeVisible();
  await expect(
    context.getByText("Project data", { exact: true }),
  ).toBeVisible();

  // Mode toggle now cycles strictly between Build and Plan (no Orchestrate).
  await message.press("Shift+Tab");
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  await message.press("Shift+Tab");
  await expect(
    page.getByRole("button", { name: "Turn mode: Build" }),
  ).toBeVisible();

  // Switching back to Plan and sending a question keeps all Build controls visible.
  await message.press("Shift+Tab");
  await expect(
    page.getByRole("button", { name: "Turn mode: Plan" }),
  ).toBeVisible();
  await message.fill("Any edge cases?");
  await message.press("Enter");
  await expect(
    page.getByRole("article").filter({ hasText: "Any edge cases?" }),
  ).toBeVisible();
  for (const visible of ["Preview", "Changes", "Terminal"])
    await expect(
      page.getByRole("tab", { name: visible, exact: true }),
    ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Merge to main", exact: true }),
  ).toBeVisible();
  await expect(
    context.getByText("Session environment", { exact: true }),
  ).toBeVisible();
  await expect(
    context.getByText("Project data", { exact: true }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Take control", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "New file", exact: true }),
  ).toBeVisible();
});
