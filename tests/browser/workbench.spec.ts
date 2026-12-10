import { test, expect } from "./fixtures.ts";
import type { APIRequestContext, Locator, Page, Route } from "@playwright/test";
import { runnerProtocol, type Job } from "../../contract/runner-protocol.ts";
// The launcher's one box finds sessions and describes new work.
const LAUNCHER = "Find a session or describe new work";
/** A re-review's rated verdict, accounting for the open ids (rated again: not fixed). */
const rated = (findings: Record<string, string>, open: string[]) => ({
  passed: !Object.keys(findings).length,
  findings: [],
  items: Object.entries(findings).map(([id, text]) => ({
    id,
    severity: "P1",
    introduced: true,
    text,
  })),
  prior: open.map((id) => ({
    id,
    status: id in findings ? "not-fixed" : "fixed",
  })),
});

/**
 * Waits until the workspace shows its projects. The app handles shortcuts from
 * its first render, before its state loads, but a key pressed right after
 * navigation can arrive before that render and be lost.
 */
async function loaded(page: Page) {
  await expect(page.locator(".project-group").first()).toBeAttached();
}
async function openLauncher(page: Page) {
  await loaded(page);
  await page.keyboard.press("Control+e");
}
/**
 * Scrolls to `top`, by default the bottom, and waits for the scroll event,
 * which the browser sends with the next frame. The app judges the reader's
 * position from that event, so an action in the same frame would be judged
 * against the layout after it.
 */
async function scrollTo(scroller: Locator, top?: number) {
  await scroller.evaluate(
    (el, top) =>
      new Promise((done) => {
        el.addEventListener("scroll", done, { once: true });
        el.scrollTop = top ?? el.scrollHeight;
      }),
    top,
  );
}

/**
 * Drags one finger from `from` to `to` in eight steps, as a phone sends it,
 * and lifts it unless told to hold.
 */
async function touchSwipe(
  page: Page,
  from: [number, number],
  to: [number, number],
  release = true,
) {
  const cdp = await page.context().newCDPSession(page);
  const point = ([x, y]: [number, number]) => [{ x, y }];
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: point(from),
  });
  for (let i = 1; i <= 8; i++)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: point([
        from[0] + ((to[0] - from[0]) * i) / 8,
        from[1] + ((to[1] - from[1]) * i) / 8,
      ]),
    });
  if (release)
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  return cdp;
}

/**
 * Lands a second finger at `at` while the first, held after `touchSwipe`,
 * stays at `held`, then lifts both.
 */
async function secondFinger(
  cdp: Awaited<ReturnType<typeof touchSwipe>>,
  held: [number, number],
  at: [number, number],
) {
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      { x: held[0], y: held[1], id: 0 },
      { x: at[0], y: at[1], id: 1 },
    ],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function connectRepositoryAccount(
  request: APIRequestContext,
  origin: string,
) {
  const headers = { origin };
  await request.post("/api/github/connect", { headers });
  for (const step of ["code", "authorized"])
    await request.post("/api/test/github", { headers, data: { step } });
  await expect
    .poll(async () => {
      await request.post("/api/test/github", {
        headers,
        data: { step: "verified" },
      });
      return (await (await request.get("/api/state")).json()).github.status;
    })
    .toBe("connected");
}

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

test("terminal keeps the bottom prompt visible and accepts pasted input after resizing", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Terminal sizing" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Check terminal sizing",
        requestId: "terminal-sizing",
      },
    })
  ).json();
  let rows = 0;
  const inputs: string[] = [];
  await page.routeWebSocket(
    `**/api/sessions/${session.id}/terminal`,
    (socket) => {
      socket.onMessage((data) => {
        const message = JSON.parse(String(data));
        if (message.rows) {
          rows = message.rows;
          socket.send(
            "\x1b[2J\x1b[H" +
              Array.from(
                { length: rows - 1 },
                (_, i) => `Output line ${i + 1}`,
              ).join("\r\n") +
              "\r\n$ ",
          );
        }
        if (message.input) {
          inputs.push(message.input);
          socket.send(message.input);
        }
      });
    },
  );
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await page
    .getByRole("button", { name: "Take manual control", exact: true })
    .click();
  const controlled = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(controlled.environment.status).toBe("ready");
  const screen = page.locator(".shell .xterm-screen");
  await expect(screen).toBeVisible();
  const visible = async () => {
    await expect.poll(() => rows).toBeGreaterThan(1);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const shell = document
            .querySelector(".shell")!
            .getBoundingClientRect();
          const screen = document
            .querySelector(".shell .xterm-screen")!
            .getBoundingClientRect();
          return (
            screen.bottom <= shell.bottom - 14 && screen.bottom <= innerHeight
          );
        }),
      )
      .toBe(true);
  };
  await visible();
  await page.setViewportSize({ width: 1100, height: 420 });
  await visible();
  await page.setViewportSize({ width: 390, height: 600 });
  await page
    .locator(".mobile-tabs")
    .getByRole("tab", { name: "Terminal", exact: true })
    .click();
  await visible();
  await screen.click();
  const paste = "echo terminal-paste-check";
  await page
    .locator(".shell .xterm-helper-textarea")
    .evaluate((element, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      element.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, paste);
  await expect.poll(() => inputs.join("")).toContain(paste);
  await visible();
  // An environment with a rebuild command has not been prepared yet. Owner
  // control must still be releasable after inspecting or repairing its shell.
  const current = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  const configured = {
    ...current.environment.definition,
    refresh: "npm run build",
  };
  const configuration = await request.patch(
    `/api/sessions/${session.id}/environment`,
    {
      headers,
      data: { definition: configured },
    },
  );
  expect(configuration.ok()).toBe(true);
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await page
    .getByRole("button", { name: "Release control", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Take manual control", exact: true }),
  ).toBeVisible();
  const released = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(released.session.writer).toBeNull();
  expect(released.environment.status).not.toBe("ready");
});

test("terminal shows why a shell is unavailable and retries only failures that can pass", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Terminal reasons" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Check terminal reasons",
        requestId: "terminal-reasons",
      },
    })
  ).json();
  let connections = 0;
  await page.routeWebSocket(
    `**/api/sessions/${session.id}/terminal`,
    (socket) => {
      connections++;
      if (connections === 1)
        socket.close({ code: 4500, reason: "The shell exited (code 1)" });
      else
        socket.close({
          code: 4403,
          reason: "Disable the read-only lock to use the terminal",
        });
    },
  );
  // Time runs normally until the test jumps it past any retry.
  await page.clock.install();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Terminal", exact: true }).click();
  await page
    .getByRole("button", { name: "Take manual control", exact: true })
    .click();
  const rows = page.locator(".shell .xterm-rows");
  await expect(rows).toContainText(
    "The shell exited (code 1). Reconnecting to shell…",
  );
  await expect(rows).toContainText(
    "Shell unavailable: Disable the read-only lock to use the terminal.",
  );
  // Retries back off to at most 15 seconds; a scheduled one would fire now and
  // reach the route within moments.
  await page.clock.fastForward(30_000);
  await page.waitForTimeout(500);
  expect(connections).toBe(2);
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

test("a merge whose repair lost its worker lease shows why Merge to main is unavailable and recovers by resume or cancel", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Interrupted delivery" },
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
  for (const legacy of [false, true]) {
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          sourceId: "repo",
          prompt: legacy ? "Stuck repair" : "Interrupted repair",
          requestId: `interrupted-${legacy}`,
        },
      })
    ).json();
    const step = async (data: object = {}) => {
      const response = await request.post("/api/test/review-step", {
        headers,
        data: { sessionId: session.id, ...data },
      });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    await step();
    await page.goto("/");
    await page
      .getByRole("button", { name: session.title, exact: true })
      .first()
      .click();
    const merge = page.getByRole("button", {
      name: "Merge to main",
      exact: true,
    });
    await merge.click();
    const bar = page.locator(".delivery-bar");
    await expect(bar).toContainText("integrating");
    expect((await step({ conflictPaths: [] })).kind).toBe("integration");
    expect(
      (await step({ review: { passed: false, findings: ["Fix regression"] } }))
        .kind,
    ).toBe("review");
    await expect(bar).toContainText("repairing");
    expect(
      (
        await request.post("/api/test/lease", {
          headers,
          data: { sessionId: session.id },
        })
      ).ok(),
    ).toBe(true);
    const expired = await request.post("/api/test/expire-lease", {
      headers,
      data: { sessionId: session.id, legacy },
    });
    expect((await expired.json()).kind).toBe("repair");
    await expect(merge).toBeDisabled();
    await expect(merge).toHaveAttribute(
      "title",
      /resume, retry or cancel it above the message box/,
    );
    const card = page.locator(".stopped-delivery");
    const resume = card.getByRole("button", {
      name: "Resume repair",
      exact: true,
    });
    await expect(resume).toBeVisible();
    await expect(
      card.getByRole("button", { name: "Retry merge", exact: true }),
    ).toBeVisible();
    const cancel = card.getByRole("button", {
      name: "Cancel",
      exact: true,
    });
    await expect(cancel).toBeEnabled();
    await expect(card).toContainText("The repair step was interrupted");
    await expect(bar).toContainText("blocked");
    if (legacy) {
      // The application now reconciles even an old interrupted delivery.
      await cancel.click();
      await expect(bar).toContainText("closed");
      await expect(card).toHaveCount(0);
      await expect(merge).toBeEnabled();
    } else {
      await resume.click();
      await expect(bar).toContainText("repairing");
      await expect(resume).toHaveCount(0);
      expect((await step({ revision: "b".repeat(40) })).kind).toBe("repair");
      expect(
        (
          await step({
            revision: "b".repeat(40),
            review: rated({}, ["L1"]),
          })
        ).kind,
      ).toBe("review");
      await expect(bar).toContainText("ready");
    }
  }
});

test("Retry merge repairs the findings the last review left open, after the automatic retry could not", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Retried delivery" },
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
        prompt: "Retry with open findings",
        requestId: "retry-findings",
      },
    })
  ).json();
  const step = async (data: object = {}) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id, ...data },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).kind;
  };
  const failing = {
    passed: false,
    findings: ["app.ts:1: wrong filter", "app.test.ts: missing case"],
  };
  // Each re-review rates both open findings again.
  const again = rated({ L1: failing.findings[0], L2: failing.findings[1] }, [
    "L1",
    "L2",
  ]);
  await step();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Merge to main", exact: true })
    .click();
  const bar = page.locator(".delivery-bar");
  await expect(bar).toContainText("integrating");
  expect(await step({ conflictPaths: [] })).toBe("integration");
  expect(await step({ review: failing })).toBe("review");
  expect(await step()).toBe("repair");
  expect(await step({ status: "failed", error: "Reviewer crashed" })).toBe(
    "review",
  );
  // The merge retries the failed step once by itself, and nothing asks the
  // owner to act.
  const card = page.locator(".stopped-delivery");
  await expect(bar).toContainText("integrating");
  await expect(card).toHaveCount(0);
  // A worker that is running: otherwise the line says it is offline instead.
  await request.post("/api/test/worker-status", {
    headers,
    data: { status: "ready" },
  });
  await expect(page.locator(".agent-progress")).toContainText(
    "Retrying automatically",
  );
  await request.post("/api/test/worker-status", {
    headers,
    data: { status: null },
  });
  expect(await step({ conflictPaths: [], revision: "b".repeat(40) })).toBe(
    "integration",
  );
  expect(await step({ revision: "b".repeat(40), review: again })).toBe(
    "review",
  );
  await expect(bar).toContainText("blocked");
  await expect(card).toContainText("Merge to main stopped");
  await expect(card).toContainText("reported L1, L2 not fixed");
  await expect(bar.getByRole("button")).toHaveCount(0);
  await card.getByRole("button", { name: "Details", exact: true }).click();
  await expect(card).toContainText("app.test.ts: missing case");
  await card.getByRole("button", { name: "Retry merge", exact: true }).click();
  await expect(bar).toContainText("integrating");
  await expect(card).toHaveCount(0);
  // Integrate, then repair the open findings; no review in between.
  expect(await step({ conflictPaths: [], revision: "b".repeat(40) })).toBe(
    "integration",
  );
  await expect(bar).toContainText("repairing");
  const queued = (
    await (await request.get(`/api/sessions/${session.id}`)).json()
  ).executions.filter((e: any) => e.status === "queued");
  expect(queued.map((e: any) => e.kind)).toEqual(["repair"]);
  expect(await step({ revision: "e".repeat(40) })).toBe("repair");
  await expect(bar).toContainText("reviewing");
  expect(
    await step({
      revision: "e".repeat(40),
      review: rated({}, ["L1", "L2"]),
    }),
  ).toBe("review");
  await expect(bar).toContainText("ready");
  const delivery = (
    await (await request.get(`/api/sessions/${session.id}`)).json()
  ).delivery;
  expect(delivery.reviewedRevision).toBe("e".repeat(40));
  expect(delivery.findings).toEqual([]);
  expect(delivery.repairs).toBe(0);
});

test("a stopped merge shows above the message box, on a phone and in the overview, and the merge key retries it", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Stopped merge" },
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
        prompt: "Stop and retry",
        requestId: "stopped-merge",
      },
    })
  ).json();
  const step = async (data: object = {}) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id, ...data },
    });
    expect(response.ok()).toBe(true);
  };
  const failing = { passed: false, findings: ["app.ts:1: wrong filter"] };
  // Each re-review rates the open finding again.
  const again = rated({ L1: failing.findings[0] }, ["L1"]);
  await step();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Merge to main", exact: true })
    .click();
  await expect(page.locator(".delivery-bar")).toContainText("integrating");
  await step({ conflictPaths: [] });
  await step({ review: failing });
  await step();
  await step({ status: "failed", error: "Reviewer crashed" });
  // A worker that is running: otherwise the line says it is offline instead.
  await request.post("/api/test/worker-status", {
    headers,
    data: { status: "ready" },
  });
  await expect(page.locator(".agent-progress")).toContainText(
    "Retrying automatically",
  );
  await request.post("/api/test/worker-status", {
    headers,
    data: { status: null },
  });
  await step({ conflictPaths: [], revision: "b".repeat(40) });
  await step({ revision: "b".repeat(40), review: again });

  const card = page.locator(".stopped-delivery");
  await expect(card).toContainText("reported L1 not fixed");
  await expect(card).toHaveAttribute("role", "alert");
  // A review the session ended on reads as blocked, not ready to review.
  await expect(page.locator(".status-pill")).toHaveClass(/blocked/);

  // The overview names it, since the session's own status would not.
  await page.getByRole("button", { name: "Workbench", exact: true }).click();
  await expect(page.locator(".attention")).toContainText("Merge stopped");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();

  // On a phone it is there without leaving the conversation.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeVisible();
  const box = (await card.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1280, height: 720 });

  // The key that started the merge retries it, from the message box too.
  const message = page.getByLabel("Message", { exact: true });
  await message.focus();
  await page.keyboard.press("Control+Shift+Enter");
  await expect(page.locator(".toast")).toContainText("Retrying the merge");
  await expect(page.locator(".delivery-bar")).toContainText("integrating");
  await expect(card).toHaveCount(0);

  // A failed step offers one way back: the card's, not a second "Retry turn".
  await step({ status: "failed", error: "Provider returned nothing" });
  await expect(card).toContainText("Provider returned nothing");
  await expect(page.locator(".status-pill")).toHaveClass(/blocked/);
  await expect(
    page.getByRole("button", { name: "Retry turn", exact: true }),
  ).toHaveCount(0);
  await expect(
    card.getByRole("button", { name: "Retry merge", exact: true }),
  ).toBeEnabled();
});

test("Merge to main reuses a passing review, pauses for conflict decisions, and publishes the reviewed result", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Main delivery" },
    })
  ).json();
  const configured = await request.patch(`/api/projects/${project.id}`, {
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
  expect(configured.ok()).toBe(true);
  for (const conflict of [false, true]) {
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          sourceId: "repo",
          prompt: conflict ? "Resolve main conflict" : "Merge reviewed changes",
          requestId: `main-${conflict}`,
        },
      })
    ).json();
    const step = async (data: object = {}) => {
      const response = await request.post("/api/test/review-step", {
        headers,
        data: { sessionId: session.id, ...data },
      });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    await step();
    await page.goto("/");
    await page
      .getByRole("button", { name: session.title, exact: true })
      .first()
      .click();
    await page.getByLabel("Review actions", { exact: true }).click();
    await page
      .getByRole("button", { name: "Review and fix", exact: true })
      .click();
    // The standalone review judges the main the integration then reports
    // (c…), so the merge can validly reuse it.
    await step({
      review: { passed: true, findings: [] },
      baseRevision: "c".repeat(40),
    });
    const view = await (
      await request.get(`/api/sessions/${session.id}`)
    ).json();
    const review = view.artifacts
      .filter((a: any) => a.kind === "review")
      .at(-1);
    expect(review.baseRevision).toBe("c".repeat(40));
    const merge = page.getByRole("button", {
      name: "Merge to main",
      exact: true,
    });
    await expect(merge).toBeEnabled();
    await merge.click();
    await expect(page.locator(".delivery-bar")).toContainText("integrating");
    await expect(merge).toBeDisabled();
    if (conflict) {
      await step({
        question: true,
        output: "Should the conflict preserve both behaviors?",
        conflictPaths: ["code.ts"],
      });
      await expect(page.locator(".delivery-bar")).toContainText(
        "awaiting input",
      );
      expect(
        (
          await request.post("/api/test/main-push", {
            headers,
            data: { sessionId: session.id },
          })
        ).status(),
      ).toBe(409);
      // Sessions start in Plan; only a Build reply continues the merge.
      await page.getByRole("button", { name: "Turn mode: Plan" }).click();
      await page
        .getByLabel("Message", { exact: true })
        .fill("Keep both behaviors and continue");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      expect(
        (await step({ revision: "b".repeat(40), conflictPaths: [] })).kind,
      ).toBe("integration");
      await expect(page.locator(".delivery-bar")).toContainText("reviewing");
      expect(
        (
          await step({
            revision: "b".repeat(40),
            review: { passed: false, findings: ["Fix regression"] },
          })
        ).kind,
      ).toBe("review");
      expect((await step({ revision: "b".repeat(40) })).kind).toBe("repair");
      expect(
        (
          await step({
            revision: "b".repeat(40),
            review: rated({}, ["L1"]),
          })
        ).kind,
      ).toBe("review");
    } else {
      await step({ reusedReviewId: review.id, conflictPaths: [] });
      await expect(page.locator(".delivery-bar")).toContainText(
        "Previous independent review reused",
      );
      const ready = await (
        await request.get(`/api/sessions/${session.id}`)
      ).json();
      expect(
        ready.executions.filter((e: any) => e.kind === "review"),
      ).toHaveLength(1);
    }
    await expect(page.locator(".delivery-bar")).toContainText("ready");
    const pushed = await request.post("/api/test/main-push", {
      headers,
      data: { sessionId: session.id },
    });
    expect(pushed.ok()).toBe(true);
    await expect(page.locator(".delivery-bar")).toContainText("merged");
    await expect(
      page.getByRole("link", { name: "View merge" }),
    ).toHaveAttribute(
      "href",
      /github\.com\/fixture\/app\/compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40}$/,
    );
    expect(
      (await (await request.get(`/api/sessions/${session.id}`)).json()).delivery
        .prNumber,
    ).toBeUndefined();
    // The worker follows GitHub Actions on the pushed commit; nothing else runs.
    const ciBar = page.locator(".delivery-bar .ci-after-merge");
    // Before any run is seen it is only looking, not following anything.
    await expect(ciBar).toContainText(
      "Checking for GitHub Actions runs after merge",
    );
    await expect(ciBar).not.toContainText("Following CI");
    const runUrl = "https://github.com/fixture/app/actions/runs/7";
    expect(
      (
        await request.post("/api/test/main-ci", {
          headers,
          data: {
            sessionId: session.id,
            workflows: "present",
            runs: [{ name: "Release", url: runUrl, status: "in_progress" }],
          },
        })
      ).ok(),
    ).toBe(true);
    await expect(ciBar).toContainText("Following CI after merge");
    await expect(ciBar.getByRole("link", { name: "View run" })).toHaveAttribute(
      "href",
      runUrl,
    );
    expect(
      (
        await request.post("/api/test/main-ci", {
          headers,
          data: {
            sessionId: session.id,
            status: "failed",
            completedAt: new Date().toISOString(),
            runs: [
              {
                name: "Release",
                url: runUrl,
                status: "completed",
                conclusion: "failure",
              },
            ],
            failures: [
              {
                workflow: "Release",
                job: "release",
                steps: ["Publish to npm"],
                url: runUrl,
                annotations: ["failure: Process completed with exit code 1."],
                log: "npm error code ENEEDAUTH",
              },
            ],
          },
        })
      ).ok(),
    ).toBe(true);
    await expect(ciBar).toContainText(
      "CI failed after merge: Release / release / Publish to npm",
    );
    await expect(ciBar.getByRole("link", { name: "View run" })).toHaveAttribute(
      "href",
      runUrl,
    );
    const afterCi = await (
      await request.get(`/api/sessions/${session.id}`)
    ).json();
    expect(afterCi.delivery.status).toBe("merged");
    expect(
      afterCi.executions.filter((e: any) => e.status === "queued"),
    ).toHaveLength(0);
    await expect(merge).toBeDisabled();
    await expect(merge).toHaveAttribute("title", /Already on main/);
    await expect(
      page.getByText("This session is archived.", { exact: true }),
    ).toBeVisible();
    // Sending from an archived session restores it, with no separate step.
    await page.getByLabel("Message", { exact: true }).fill("Keep going");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(
      page.getByText("This session is archived.", { exact: true }),
    ).toHaveCount(0);
    await step({ revision: "d".repeat(40) });
    await expect(page.locator(".delivery-bar")).toContainText(
      "New changes since this merge.",
    );
    await expect(merge).toBeEnabled();
  }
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

test("GitHub connection gives immediate feedback, selects the code, and streams completion", async ({
  baseURL,
  page,
  request,
}) => {
  let releaseConnect!: () => void;
  const connectResponse = new Promise<void>((resolve) => {
    releaseConnect = resolve;
  });
  await page.route("**/api/github/connect", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    await connectResponse;
    await route.fulfill({ response });
  });
  const advance = async (step: string) => {
    const response = await request.post("/api/test/github", {
      headers: { origin: baseURL! },
      data: { step },
    });
    expect(response.ok()).toBe(true);
  };
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  try {
    await dialog.getByRole("button", { name: "Connect GitHub" }).click();
    await expect(dialog.getByRole("status")).toHaveText(
      "Requesting authorization code…",
      { timeout: 1000 },
    );
    await expect(
      dialog.getByRole("button", { name: "Please wait…" }),
    ).toBeDisabled();
    releaseConnect();
    await expect(
      dialog.getByRole("button", { name: "Cancel connection" }),
    ).toBeVisible();
    await advance("code");
    const code = dialog.getByLabel("GitHub authorization code");
    await expect(code).toHaveValue("ABCD-1234", { timeout: 3000 });
    await code.click();
    expect(
      await code.evaluate((input: HTMLInputElement) => ({
        start: input.selectionStart,
        end: input.selectionEnd,
        length: input.value.length,
      })),
    ).toEqual({ start: 0, end: 9, length: 9 });
    await advance("authorized");
    await expect(dialog.getByRole("status")).toHaveText(
      "Verifying GitHub connection…",
      { timeout: 3000 },
    );
    await advance("verified");
    await expect(dialog.getByRole("status")).toHaveText(
      "Connected as fixture-owner",
      { timeout: 3000 },
    );
    await dialog.getByRole("button", { name: "Disconnect GitHub" }).click();
    await expect(
      dialog.getByRole("button", { name: "Connect GitHub" }),
    ).toBeVisible();
  } finally {
    releaseConnect();
  }
});
test("a GitHub connection without the workflow permission asks the owner to reconnect", async ({
  baseURL,
  page,
  request,
}) => {
  const advance = async (step: string) => {
    const response = await request.post("/api/test/github", {
      headers: { origin: baseURL! },
      data: { step },
    });
    expect(response.ok()).toBe(true);
  };
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Connect GitHub" }).click();
  await expect(
    dialog.getByRole("button", { name: "Cancel connection" }),
  ).toBeVisible();
  await advance("code");
  await expect(dialog.getByLabel("GitHub authorization code")).toHaveValue(
    "ABCD-1234",
    { timeout: 3000 },
  );
  await advance("authorized");
  await expect(dialog.getByRole("status")).toHaveText(
    "Verifying GitHub connection…",
    { timeout: 3000 },
  );
  await advance("verified-without-workflow");
  await expect(dialog.getByRole("status")).toHaveText(
    "Connected as fixture-owner. Reconnect GitHub (Disconnect, then Connect) to allow pushing changes to workflow files under .github/workflows/.",
    { timeout: 3000 },
  );
  // The connection still works for everything else.
  await expect(
    dialog.getByRole("button", { name: "Disconnect GitHub" }),
  ).toBeVisible();
});
test("a connected GitHub account's repositories create a project from the keyboard", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const site = await (
    await request.post("/api/projects", { headers, data: { name: "Site" } })
  ).json();
  await request.patch(`/api/projects/${site.id}`, {
    headers,
    data: {
      sources: [
        {
          id: "site",
          name: "fixture-owner/website",
          profile: "git_source",
          remote: "https://github.com/fixture-owner/website",
        },
      ],
    },
  });
  expect(
    (await request.get("/api/github/repositories")).status(),
    "listing needs a connected account",
  ).toBe(409);
  const connected = await request.post("/api/github/connect", { headers });
  expect(connected.ok()).toBe(true);
  try {
    for (const step of ["code", "authorized"])
      await request.post("/api/test/github", { headers, data: { step } });
    await expect
      .poll(async () => {
        await request.post("/api/test/github", {
          headers,
          data: { step: "verified" },
        });
        return (await (await request.get("/api/state")).json()).github.status;
      })
      .toBe("connected");
    await page.goto("/");
    await page
      .getByRole("button", { name: /^(Add|Create) project$/ })
      .first()
      .click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByRole("heading", { name: "Create a project" }),
    ).toBeVisible();
    const search = dialog.getByLabel("GitHub repository");
    await expect(search).toBeFocused();
    const list = dialog.getByRole("listbox", {
      name: "Repositories for fixture-owner",
    });
    const option = (name: string) =>
      list.getByRole("option", { name: new RegExp(`^${name}`) });
    // Every repository is listed, most recently pushed first.
    await expect(list.getByRole("option")).toHaveCount(3);
    await expect(option("fixture-owner/website")).toContainText("In Site");
    await expect(option("fixture-owner/orchard")).toContainText("Private");
    // Filtering never resizes the list.
    const height = async () => (await list.boundingBox())!.height;
    const full = await height();
    const row = (await option("fixture/app").boundingBox())!.height;
    expect(full, "the list is five rows tall").toBe(5 * row + 2);
    await search.fill("orch");
    await expect(list.getByRole("option")).toHaveCount(1);
    expect(await height()).toBe(full);
    await search.fill("nothing-like-this");
    await expect(list).toContainText("No matching repository");
    expect(await height()).toBe(full);
    // Escape clears the search and keeps the dialog open.
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect(dialog).toBeVisible();
    await expect(list.getByRole("option")).toHaveCount(3);
    // The arrows move through the list; Enter adds the highlighted repository.
    await search.press("ArrowDown");
    await search.press("ArrowDown");
    await search.press("ArrowUp");
    await expect(search).toHaveAttribute(
      "aria-activedescendant",
      (await option("fixture-owner/orchard").getAttribute("id"))!,
    );
    await search.press("Enter");
    await expect(dialog.locator(".repository")).toHaveText(
      "fixture-owner/orchard",
    );
    await expect(dialog.getByLabel("Name")).toHaveValue("orchard");
    await expect(option("fixture-owner/orchard")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(list.getByRole("option")).toHaveCount(3);
    await search.press("Enter");
    await expect(dialog).toHaveCount(0);
    // A new project opens on its page.
    await expect(page.locator(".project-page-title")).toContainText("orchard");
    await expect(page.locator(".project-page-title")).toContainText(
      "fixture-owner/orchard",
    );
  } finally {
    await request.delete("/api/github/connect", { headers });
  }
});
test("separate-origin embedded preview supports interaction and authenticated WebSockets", async ({
  page,
  browser,
}) => {
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  await page
    .getByRole("button", { name: "Start environment", exact: true })
    .click();
  const frame = page.frameLocator("iframe");
  await expect(
    frame.getByRole("heading", { name: "Interactive preview" }),
  ).toBeVisible();
  await expect(frame.locator("#socket")).toHaveText(
    "Preview WebSocket connected",
  );
  await frame.getByRole("button", { name: "Add note" }).click();
  await expect(frame.locator("#notes")).toHaveText("1");
  const host = new URL(
    (await page.locator("iframe").getAttribute("src")) as string,
  ).origin;
  const anonymous = await browser.newContext();
  const anonymousPage = await anonymous.newPage();
  expect((await anonymousPage.goto(host))!.status()).toBe(403);
  await anonymous.close();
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
test("returning to a session shows it while its view reloads", async ({
  page,
}) => {
  await page.goto("/");
  const garden = page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first();
  const writing = page
    .getByRole("button", { name: "Think through a writing tool", exact: true })
    .first();
  const heading = page.locator(".session-header h1");
  // Pausing on a session loads its view before the click.
  const sessionView = /\/api\/sessions\/[^/?]+$/;
  const prefetched = page.waitForResponse((r) => sessionView.test(r.url()));
  await garden.hover();
  await prefetched;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(sessionView, async (route) => {
    await held;
    await route.continue();
  });
  await garden.click();
  await expect(heading).toHaveText("Explore a better garden planner");
  await writing.click();
  await expect(page.getByText("Opening session…")).toBeVisible();
  await garden.click();
  await expect(heading).toHaveText("Explore a better garden planner");
  release();
  await writing.click();
  await expect(heading).toHaveText("Think through a writing tool");
});
test("a missing remembered session returns to the overview and clears the stale selection", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(() => {
    localStorage.setItem("selected-session", "missing-session");
    localStorage.setItem(
      "recent-sessions",
      JSON.stringify(["missing-session", "another-session"]),
    );
    localStorage.setItem(
      "session:missing-session",
      JSON.stringify({ draft: "Keep this draft" }),
    );
  });
  const missingRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/sessions/missing-session"))
      missingRequests.push(request.url());
  });
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Workbench", level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("Opening session…")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem("selected-session")),
  ).toBeNull();
  expect(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem("recent-sessions")!),
    ),
  ).toEqual(["another-session"]);
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem("session:missing-session")!).draft,
    ),
  ).toBe("Keep this draft");
  const previousRequests = missingRequests.length;
  expect(previousRequests).toBeGreaterThan(0);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Workbench", level: 1 }),
  ).toBeVisible();
  expect(missingRequests).toHaveLength(previousRequests);
});

test("a late missing-session response does not close a newly selected session", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("selected-session", "missing-session"),
  );
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/sessions/missing-session", async (route) => {
    await held;
    await route.fulfill({ status: 404, json: { error: "Session not found" } });
  });
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const heading = page.locator(".session-header h1");
  await expect(heading).toHaveText("Explore a better garden planner");
  const missing = page.waitForResponse((response) =>
    response.url().endsWith("/api/sessions/missing-session"),
  );
  release();
  await missing;
  await expect(heading).toHaveText("Explore a better garden planner");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a temporary restored-session failure preserves its selection and draft", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const garden = state.sessions.find(
    (session: { title: string }) =>
      session.title === "Explore a better garden planner",
  );
  await page.addInitScript((id) => {
    localStorage.setItem("selected-session", id);
    localStorage.setItem(
      `session:${id}`,
      JSON.stringify({ draft: "Continue after reconnecting" }),
    );
  }, garden.id);
  await page.route(`**/api/sessions/${garden.id}`, (route) =>
    route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }),
  );
  await page.goto("/");
  await expect(page.getByRole("alert")).toHaveText("Temporarily unavailable");
  expect(
    await page.evaluate(() => localStorage.getItem("selected-session")),
  ).toBe(garden.id);
  await page.unroute(`**/api/sessions/${garden.id}`);
  await page.reload();
  await expect(page.locator(".session-header h1")).toHaveText(
    "Explore a better garden planner",
  );
  await expect(page.getByLabel("Message", { exact: true })).toHaveValue(
    "Continue after reconnecting",
  );
});

test("a restored session waits for the workspace state before opening", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const garden = state.sessions.find(
    (s: { title: string }) => s.title === "Explore a better garden planner",
  );
  await page.addInitScript((id) => {
    localStorage.setItem("selected-session", id);
  }, garden.id);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/state", async (route) => {
    await held;
    await route.continue();
  });
  const viewed = page.waitForResponse((r) =>
    r.url().endsWith(`/api/sessions/${garden.id}`),
  );
  await page.goto("/");
  await viewed;
  await expect(page.getByText("Opening session…")).toBeVisible();
  release();
  await expect(page.locator(".session-header h1")).toHaveText(
    "Explore a better garden planner",
  );
  expect(errors).toEqual([]);
});
test("background progress preserves ordering, focus and the default panel", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const project = state.projects.find((p: any) => p.name === "Garden");
  const created = await request.post("/api/sessions", {
    headers,
    data: {
      projectId: project.id,
      prompt: "Background results stay on Preview",
      requestId: "background-progress-panel",
    },
  });
  expect(created.ok()).toBe(true);
  const session = await created.json();
  const leased = await request.post("/api/test/lease", {
    headers,
    data: { sessionId: session.id },
  });
  expect(leased.ok()).toBe(true);
  const execution = await leased.json();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  const initial = await page.locator(".session-link").allTextContents();
  await page.getByLabel("Message", { exact: true }).focus();
  await request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: execution.leaseToken,
      progress: "Background test",
      reply: "Exploring the experiment",
    },
  });
  const evidence = await request.post(
    `/api/worker/executions/${execution.id}/evidence`,
    {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: execution.leaseToken,
        systemArtifact: {
          stream: "test",
          kind: "test",
          name: "Test evidence",
          content: "Exit code: 1\nA test failed",
          mime: "text/plain",
        },
      },
    },
  );
  expect(evidence.ok()).toBe(true);
  await request.post(`/api/worker/executions/${execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: execution.leaseToken,
      status: "succeeded",
      output: "Completed",
    },
  });
  const result = page
    .getByLabel("Published results")
    .getByRole("button", { name: "Test evidence", exact: true });
  await expect(result).toBeVisible();
  await expect(page.getByLabel("Message", { exact: true })).toBeFocused();
  await expect(
    page.getByRole("tab", { name: "Preview", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  expect(await page.locator(".session-link").allTextContents()).toEqual(
    initial,
  );
  await result.click();
  await expect(
    page.getByRole("tab", { name: "Artifacts", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".artifact-content")).toContainText(
    "A test failed",
  );
});
test("manual editor creates checkpoints and retains an unsaved file draft", async ({
  page,
  request,
  baseURL,
}) => {
  const state = await (await request.get("/api/state")).json();
  const session = state.sessions.find(
    (s: any) => s.title === "Explore a better garden planner",
  );
  const prepared = await request.post(
    `/api/sessions/${session.id}/environment/prepare`,
    { headers: { origin: baseURL! } },
  );
  expect(prepared.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Release", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Find a file", { exact: true }).fill("readme");
  await page.getByRole("option", { name: "README.md", exact: true }).click();
  await expect(page.getByLabel("Find a file", { exact: true })).toHaveValue(
    "README.md",
  );
  const editor = page.locator(".cm-content");
  await expect(editor).toContainText("Garden");
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" An owner edit");
  await page.getByRole("button", { name: "Save file" }).click();
  await expect(page.getByText("Saved · README.md")).toBeVisible();
  await page.getByRole("button", { name: "Release", exact: true }).click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByText(/Code checkpoints/).click();
  await expect(page.getByText("Before manual editing")).toBeVisible();
  // The checkpoint after editing is named by the change it commits.
  await expect(page.getByText("Update README.md")).toBeVisible();
});
/**
 * Opens the garden session's README in the Files panel, in control of it,
 * and returns the session and its README's stored edit.
 */
async function openGardenReadme(
  page: Page,
  request: APIRequestContext,
  origin: string,
) {
  // Counts the answers the app has read, once everything that runs on reading
  // one, in the same task, has run.
  await page.addInitScript(() => {
    const read: Record<string, number> = ((window as any).answersRead = {}),
      send = window.fetch;
    window.fetch = async (input, init) => {
      const answer = await send(input, init),
        key = `${init?.method ?? "GET"} ${String(input)}`,
        text = answer.text.bind(answer);
      answer.text = () =>
        text().then((body) => {
          setTimeout(() => (read[key] = (read[key] ?? 0) + 1));
          return body;
        });
      return answer;
    };
  });
  const state = await (await request.get("/api/state")).json();
  const session = state.sessions.find(
    (s: any) => s.title === "Explore a better garden planner",
  );
  const prepared = await request.post(
    `/api/sessions/${session.id}/environment/prepare`,
    { headers: { origin } },
  );
  expect(prepared.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await page.getByRole("button", { name: "Take control", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Release", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Find a file", { exact: true }).fill("readme");
  await page.getByRole("option", { name: "README.md", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("Garden");
  const stored = () =>
    page.evaluate(
      (key) => localStorage.getItem(key),
      `file:${session.id}:README.md`,
    );
  return { session, stored };
}
/**
 * Holds the next `method` request to the session's file `path` until
 * released. `handled` resolves once the app has applied its answer and
 * rendered what followed.
 */
async function holdFile(
  page: Page,
  sessionId: string,
  method: "GET" | "PUT",
  path: string,
) {
  const url = `/api/sessions/${sessionId}${path}`,
    key = `${method} ${url}`;
  let release!: () => void,
    arrived!: () => void,
    held = true;
  const releasing = new Promise<void>((resolve) => (release = resolve)),
    arriving = new Promise<void>((resolve) => (arrived = resolve));
  // Only the held request waits: a reopened panel reads the file at once.
  await page.route(`**${url}`, async (route) => {
    if (route.request().method() !== method || !held) return route.fallback();
    held = false;
    arrived();
    await releasing;
    await route.fallback();
  });
  const read = () =>
    page.evaluate((key) => (window as any).answersRead[key] ?? 0, key);
  return {
    arrived: arriving,
    async handle() {
      const before = await read();
      release();
      await expect.poll(read).toBeGreaterThan(before);
      // The editor follows a new content in an effect after the next render.
      await page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() => requestAnimationFrame(done)),
          ),
      );
      await page.unrouteAll({ behavior: "wait" });
    },
  };
}
/** Types at the end of the open file. */
async function typeAtEnd(page: Page, text: string) {
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}
test("an edit typed during a file save stays stored and unsaved", async ({
  page,
  request,
  baseURL,
}) => {
  const { session, stored } = await openGardenReadme(page, request, baseURL!);
  await typeAtEnd(page, " Saved edit");
  const saving = await holdFile(page, session.id, "PUT", "/file");
  await page.getByRole("button", { name: "Save file" }).click();
  await saving.arrived;
  await typeAtEnd(page, " Later edit");
  await saving.handle();
  // The saved content is the server's; the later edit stays unsaved on top.
  await expect(page.locator(".cm-content")).toContainText(
    "Saved edit Later edit",
  );
  await expect(page.getByText("Unsaved draft · README.md")).toBeVisible();
  expect(await stored()).toMatch(/ Saved edit Later edit$/);
  const file = await (
    await request.get(`/api/sessions/${session.id}/file?path=README.md`)
  ).json();
  expect(file.content).toMatch(/ Saved edit$/);
  await page.reload();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText(
    "Saved edit Later edit",
  );
  await expect(page.getByText("Unsaved draft · README.md")).toBeVisible();
});
for (const closed of [false, true])
  test(`a late file reload keeps a newer edit typed ${closed ? "in a reopened" : "in the same"} Files panel`, async ({
    page,
    request,
    baseURL,
  }) => {
    const { session, stored } = await openGardenReadme(page, request, baseURL!);
    await typeAtEnd(page, " Shown edit");
    const reloading = await holdFile(
      page,
      session.id,
      "GET",
      "/file?path=README.md",
    );
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await reloading.arrived;
    if (closed) {
      await page.getByRole("tab", { name: "Changes", exact: true }).click();
      await page.getByRole("tab", { name: "Files", exact: true }).click();
      await expect(page.locator(".cm-content")).toContainText("Shown edit");
    }
    await typeAtEnd(page, " Newer edit");
    expect(await stored()).toMatch(/ Shown edit Newer edit$/);
    await reloading.handle();
    await expect(page.locator(".cm-content")).toContainText(
      "Shown edit Newer edit",
    );
    expect(await stored()).toMatch(/ Shown edit Newer edit$/);
    await page.reload();
    await page.getByRole("tab", { name: "Files", exact: true }).click();
    await expect(page.locator(".cm-content")).toContainText(
      "Shown edit Newer edit",
    );
  });
test("narrow screen tabs and keyboard switcher keep both workbench panels usable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await openLauncher(page);
  await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
  await page.getByLabel(LAUNCHER, { exact: true }).press("Enter");
  await expect(
    page.getByRole("button", { name: /pin supporting panel/i }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  await page
    .locator(".mobile-tabs")
    .getByRole("tab", { name: "Artifacts", exact: true })
    .click();
  await expect(
    page.getByLabel("Supporting panel", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Merge to main", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Session actions", { exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Review this", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .locator(".mobile-tabs")
    .getByRole("tab", { name: "Conversation" })
    .click();
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  // The sidebar is a drawer on narrow screens, opened from the header.
  const nav = page.getByRole("navigation", { name: "Projects and sessions" });
  await expect(nav).toBeHidden();
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await expect(nav).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(nav).toBeHidden();
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await nav
    .getByRole("button", { name: "Think through a writing tool", exact: true })
    .click();
  await expect(nav).toBeHidden();
  await expect(
    page.getByRole("heading", { name: "Think through a writing tool" }),
  ).toBeVisible();
  // Workbench at the top of the drawer goes home and closes the drawer, even
  // from the home page itself.
  const home = page.getByRole("heading", { name: "Workbench", level: 1 });
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await page.getByRole("button", { name: "Workbench", exact: true }).click();
    await expect(nav).toBeHidden();
    await expect(home).toBeVisible();
  }
});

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

test("review model can be chosen per session and runs independent reviews on it", async ({
  page,
  request,
  baseURL,
}) => {
  const beforeState = await (await request.get("/api/state")).json();
  await page.goto("/");
  await page
    .locator(".overview-header")
    .getByRole("button", { name: "Start a session" })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Project", { exact: true })
    .selectOption({ label: "Garden" });
  await dialog
    .getByLabel(LAUNCHER, { exact: true })
    .fill("Check per-session review model");
  await dialog.getByRole("button", { name: /Model settings:/ }).click();
  const launchReview = dialog.getByRole("region", { name: "Review model" });
  await launchReview
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("claude");
  await launchReview
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("fixture-claude-fast");
  await dialog.getByRole("option", { name: /Start in Garden/ }).click();
  await expect(
    page.getByRole("heading", {
      name: "Check per-session review model",
      exact: true,
    }),
  ).toBeVisible();

  const initialState = await (await request.get("/api/state")).json();
  const session = initialState.sessions.find(
    (s: { title: string }) => s.title === "Check per-session review model",
  );
  expect(session.reviewModel).toEqual({
    harness: "claude",
    model: "fixture-claude-fast",
    effort: "low",
  });
  await request.post("/api/test/review-step", {
    headers: { origin: baseURL! },
    data: { sessionId: session.id },
  });

  // Opening the review menu shows the session's review model and jumps to the switcher.
  await page.locator(".review-menu > summary").click();
  const reviewModelButton = page.getByRole("button", {
    name: "Review model: Claude · Haiku 4.5 · low",
  });
  await expect(reviewModelButton).toBeVisible();
  await reviewModelButton.click();
  const sessionReview = page
    .locator(".session-model")
    .getByRole("region", { name: "Review model" });
  await expect(
    sessionReview.getByRole("combobox", { name: "Model", exact: true }),
  ).toHaveValue("fixture-claude-fast");
  // Delaying the review-model PATCH gates actions that start a fresh review until
  // the new provider is saved on the server, so a review cannot queue on Claude.
  let releasePatch!: () => void;
  let patchSeen!: () => void;
  const patchPending = new Promise<void>((resolve) => {
    patchSeen = resolve;
  });
  const holdPatch = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let held = false;
  const sessionUrl = `**/api/sessions/${session.id}`;
  await page.route(sessionUrl, async (route) => {
    if (route.request().method() === "PATCH" && !held) {
      held = true;
      patchSeen();
      await holdPatch;
    }
    await route.continue();
  });
  await sessionReview
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("codex");
  await patchPending;

  // Typed review requests cannot overtake the pending save (Send disabled, Enter ignored).
  const composer = page.locator(".composer");
  const messageBox = composer.getByLabel("Message", { exact: true });
  await messageBox.fill("Review this change");
  await expect(composer.getByRole("button", { name: "Send" })).toBeDisabled();
  await messageBox.press("Enter");
  await expect(
    page.getByRole("article").filter({ hasText: "Review this change" }),
  ).toHaveCount(0);

  // Switching away and back preserves the pending-save guard across Workbench remounts.
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Explore a better garden planner",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: "Check per-session review model",
      exact: true,
    })
    .first()
    .click();
  await expect(
    page.getByRole("heading", {
      name: "Check per-session review model",
      exact: true,
    }),
  ).toBeVisible();
  await expect(composer.getByRole("button", { name: "Send" })).toBeDisabled();

  await page.locator(".review-menu > summary").click();
  await expect(
    page.getByRole("button", { name: "Review this", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Review and fix", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Open a draft PR", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Merge to main" }),
  ).toBeDisabled();
  await page
    .getByRole("button", {
      name: "Review model: Claude · Haiku 4.5 · low",
    })
    .click();
  await expect(
    sessionReview.getByRole("combobox", { name: "Provider", exact: true }),
  ).toHaveValue("codex");
  await expect(
    sessionReview.getByRole("combobox", { name: "Provider", exact: true }),
  ).toBeDisabled();

  releasePatch();
  await expect(
    sessionReview.getByRole("combobox", { name: "Provider", exact: true }),
  ).toBeEnabled();
  await page.unroute(sessionUrl);
  await messageBox.fill("");

  await sessionReview
    .getByRole("combobox", { name: "Model", exact: true })
    .selectOption("fixture-codex-fast");
  await expect(
    sessionReview.getByRole("combobox", { name: "Effort", exact: true }),
  ).toHaveValue("low");

  // Triggering an independent review runs it on the session's updated review model.
  await page.locator(".review-menu > summary").click();
  await expect(
    page.getByRole("button", { name: "Review this", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Review this", exact: true }).click();
  await expect(
    page.getByText("Review this change independently.", { exact: true }),
  ).toBeVisible();
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  const reviewExec = view.executions.find(
    (e: { kind: string }) => e.kind === "review",
  );
  expect(reviewExec).toMatchObject({
    harness: "codex",
    model: "fixture-codex-fast",
    effort: "low",
  });
  // Global Settings review model was untouched.
  const afterState = await (await request.get("/api/state")).json();
  expect(afterState.settings.review).toEqual(beforeState.settings.review);

  // A paused session also gates composer Resume while a review-model save is pending.
  await request.post("/api/test/review-step", {
    headers: { origin: baseURL! },
    data: {
      sessionId: session.id,
      status: "paused",
      error: "Paused for review-model save check",
    },
  });
  const resumeButton = composer.getByRole("button", {
    name: "Resume",
    exact: true,
  });
  await expect(resumeButton).toBeVisible();
  let releaseResumePatch!: () => void;
  let resumePatchSeen!: () => void;
  const resumePatchPending = new Promise<void>((resolve) => {
    resumePatchSeen = resolve;
  });
  const holdResumePatch = new Promise<void>((resolve) => {
    releaseResumePatch = resolve;
  });
  let heldResume = false;
  await page.route(sessionUrl, async (route) => {
    if (route.request().method() === "PATCH" && !heldResume) {
      heldResume = true;
      resumePatchSeen();
      await holdResumePatch;
    }
    await route.continue();
  });
  await sessionReview
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("claude");
  await resumePatchPending;
  await expect(resumeButton).toBeDisabled();
  releaseResumePatch();
  await expect(resumeButton).toBeEnabled();
  await page.unroute(sessionUrl);

  // Releasing manual control from the Files panel is also gated while a review-model save is pending.
  const takeControl = await request.post(
    `/api/sessions/${session.id}/control`,
    {
      headers: { origin: baseURL! },
    },
  );
  expect(takeControl.status()).toBe(200);
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  const filesRelease = page
    .locator(".files-panel")
    .getByRole("button", { name: "Release", exact: true });
  await expect(filesRelease).toBeVisible();

  let releaseFilesPatch!: () => void;
  let filesPatchSeen!: () => void;
  const filesPatchPending = new Promise<void>((resolve) => {
    filesPatchSeen = resolve;
  });
  const holdFilesPatch = new Promise<void>((resolve) => {
    releaseFilesPatch = resolve;
  });
  let heldFiles = false;
  await page.route(sessionUrl, async (route) => {
    if (route.request().method() === "PATCH" && !heldFiles) {
      heldFiles = true;
      filesPatchSeen();
      await holdFilesPatch;
    }
    await route.continue();
  });
  await sessionReview
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("codex");
  await filesPatchPending;
  await expect(filesRelease).toBeDisabled();
  releaseFilesPatch();
  await expect(filesRelease).toBeEnabled();
  await page.unroute(sessionUrl);
});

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

test.describe("touch input", () => {
  test.use({ hasTouch: true });

  for (const width of [390, 1024]) {
    test(`Return inserts newlines and buttons submit at ${width}px`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/");
      await openLauncher(page);
      const dialog = page.getByRole("dialog");
      const prompt = dialog.getByRole("combobox", { name: LAUNCHER });
      await expect(prompt).toHaveCSS("font-size", "16px");
      await expect(dialog.getByLabel("Project", { exact: true })).toHaveCSS(
        "font-size",
        "16px",
      );
      await prompt.fill(`Touch prompt ${width}`);
      await prompt.press("Enter");
      await page.keyboard.type("Second line");
      await expect(prompt).toHaveValue(`Touch prompt ${width}\nSecond line`);
      await expect(dialog).toBeVisible();
      await dialog.getByRole("option", { name: /Start in Workspace:/ }).click();
      await expect(dialog).not.toBeVisible();
      const state = await (await request.get("/api/state")).json();
      const session = state.sessions.find((s: { title: string }) =>
        s.title.includes(`Touch prompt ${width}`),
      );
      expect(session).toBeTruthy();
      const details = () =>
        request.get(`/api/sessions/${session.id}`).then((r) => r.json());
      const before = await details();
      expect(before.messages.at(-1).content).toBe(
        `Touch prompt ${width}\nSecond line`,
      );
      const message = page.getByLabel("Message", { exact: true });
      await expect(message).toHaveCSS("font-size", "16px");
      await message.fill("First line");
      await message.press("Enter");
      await page.keyboard.type("Second line");
      await expect(message).toHaveValue("First line\nSecond line");
      expect((await details()).messages.length).toBe(before.messages.length);
      await page
        .locator(".composer")
        .getByRole("button", { name: /^(Send|Queue)$/ })
        .click();
      await expect(message).toHaveValue("");
      // A phone hands focus to the conversation so the composer collapses and
      // the keyboard closes; wider screens keep typing.
      if (width <= 600)
        await expect(page.locator(".conversation-scroll")).toBeFocused();
      else await expect(message).toBeFocused();
      const after = await details();
      expect(after.messages.length).toBe(before.messages.length + 1);
      expect(after.messages.at(-1).content).toBe("First line\nSecond line");
    });
  }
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

test.describe("phone composer", () => {
  test.use({ hasTouch: true });

  test("closing leaves the composer at the bottom when Safari's keyboard reports go missing", async ({
    page,
  }) => {
    // Stands in for Safari's keyboard: only the test decides what is reported.
    await page.addInitScript(() => {
      const scale = window.visualViewport!.scale,
        viewport = new EventTarget();
      let keyboard = 0;
      Object.defineProperties(viewport, {
        height: { get: () => window.innerHeight - keyboard },
        offsetTop: { get: () => 0 },
        scale: { get: () => scale },
      });
      Object.defineProperty(window, "visualViewport", {
        get: () => viewport,
      });
      Object.assign(window, {
        keyboard(height: number, report: boolean) {
          keyboard = height;
          if (report) viewport.dispatchEvent(new Event("resize"));
        },
      });
    });
    const setKeyboard = (height: number, report = true) =>
      page.evaluate(
        ([height, report]) =>
          (
            window as unknown as {
              keyboard: (height: number, report: boolean) => void;
            }
          ).keyboard(height as number, report as boolean),
        [height, report] as const,
      );
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    const composer = page.locator(".composer");
    const message = page.getByLabel("Message", { exact: true });
    const conversation = page.locator(".conversation-scroll");
    const below = async () =>
      700 -
      (await composer.boundingBox())!.y -
      (await composer.boundingBox())!.height;
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    const resting = await below();

    // The closing keyboard reports a part-way size and never the final one.
    await message.tap();
    await setKeyboard(300);
    await expect.poll(below).toBeGreaterThan(300);
    await conversation.evaluate((el: HTMLElement) => el.focus());
    await expect(composer).toHaveClass(/collapsed/);
    await setKeyboard(120);
    await setKeyboard(0, false);
    await expect.poll(below).toBe(resting);

    // While the message is in use, sliding the page is Safari's to do, even
    // before it reports the keyboard.
    await page.addStyleTag({ content: "html { min-height: 200vh }" });
    await message.tap();
    await page.evaluate(() => window.scrollTo(0, 200));
    await message.evaluate((el) => {
      el.blur();
      el.focus();
    });
    await page.waitForTimeout(700);
    expect(await page.evaluate(() => window.scrollY)).toBe(200);

    // The page is left slid up after the keyboard went, and returns by itself.
    await setKeyboard(300);
    await conversation.evaluate((el: HTMLElement) => el.focus());
    await setKeyboard(0);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect.poll(below).toBe(resting);
  });

  test("collapses to one line away from the message and keeps its main button", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    const composer = page.locator(".composer");
    const message = page.getByLabel("Message", { exact: true });
    const mode = composer.getByRole("button", { name: /^Turn mode:/ });
    const send = composer.getByRole("button", { name: /^(Send|Queue)$/ });
    const height = async () => (await composer.boundingBox())!.height;
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    await expect(mode).toBeHidden();
    await expect(send).toBeHidden();
    expect(await height()).toBeLessThan(60);
    const preview = composer.locator(".composer-preview");
    await expect(preview).toHaveText("Discuss an idea or ask for a change…");
    await expect(preview).toHaveCSS("text-overflow", "ellipsis");
    // It sits on the bar's one line, not below it.
    expect((await preview.boundingBox())!.height).toBeLessThan(40);

    // Opening the composer keeps a long conversation on its newest message.
    const conversation = page.locator(".conversation-scroll");
    await conversation.evaluate((el) =>
      el.prepend(
        Object.assign(document.createElement("div"), {
          style: "height: 2000px",
        }),
      ),
    );
    await scrollTo(conversation);
    await message.tap();
    await expect(composer).not.toHaveClass(/collapsed/);
    await expect(message).toBeFocused();
    const expanded = await height();
    expect(expanded).toBeGreaterThan(80);
    await expect
      .poll(() =>
        conversation.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2,
        ),
      )
      .toBe(true);
    await expect(preview).toHaveCount(0);
    // On a narrower phone the placeholder wraps; typing must not shrink the box.
    await page.setViewportSize({ width: 300, height: 700 });
    const messageHeight = async () => (await message.boundingBox())!.height;
    await expect.poll(messageHeight).toBeGreaterThan(50);
    const empty = await messageHeight();
    await message.fill("a");
    expect(await messageHeight()).toBe(empty);
    await message.fill("");
    expect(await messageHeight()).toBe(empty);
    await page.setViewportSize({ width: 390, height: 700 });
    await expect.poll(messageHeight).toBeLessThan(empty);
    // Switching the mode before typing keeps the composer open for the draft.
    const before = await mode.getAttribute("aria-label");
    await mode.tap();
    await expect(mode).not.toHaveAttribute("aria-label", before!);
    await expect(message).toBeFocused();
    await expect(composer).not.toHaveClass(/collapsed/);

    await message.fill("One\nTwo\nThree\nFour\nFive\nSix");
    await expect.poll(messageHeight).toBe(70);

    // A draft collapses too, beside the button that sends it.
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    await expect(send).toBeVisible();
    await expect(mode).toBeHidden();
    expect(await height()).toBeLessThan(60);
    // One line of it, ending in an ellipsis because there is more.
    await expect(preview).toHaveText("One Two Three Four Five Six");
    expect(
      await preview.evaluate((el) => el.scrollWidth > el.clientWidth),
    ).toBe(true);
    // Opening it again puts the caret after the draft, wherever the tap lands.
    await message.tap({ position: { x: 8, y: 8 } });
    await expect(composer).not.toHaveClass(/collapsed/);
    await expect(message).toBeFocused();
    expect(
      await message.evaluate((el: HTMLTextAreaElement) => [
        el.selectionStart,
        el.selectionEnd,
        el.value.length,
      ]),
    ).toEqual([27, 27, 27]);
    await message.evaluate((el) => el.blur());
    await expect(composer).toHaveClass(/collapsed/);
    const state = await (await request.get("/api/state")).json();
    const session = state.sessions.find(
      (s: { title: string }) => s.title === "Explore a better garden planner",
    );
    const messages = async () =>
      (await (await request.get(`/api/sessions/${session.id}`)).json())
        .messages;
    const count = (await messages()).length;
    await send.tap();
    await expect(message).toHaveValue("");
    await expect(composer).toHaveClass(/collapsed/);
    expect((await messages()).length).toBe(count + 1);
    expect((await messages()).at(-1).content).toBe(
      "One\nTwo\nThree\nFour\nFive\nSix",
    );
    // Sending from the open composer hands focus to the conversation, which
    // collapses the composer and closes the touch keyboard.
    await message.tap();
    await message.fill("A follow-up");
    await expect(composer).not.toHaveClass(/collapsed/);
    await send.tap();
    await expect(message).toHaveValue("");
    await expect(conversation).toBeFocused();
    await expect(composer).toHaveClass(/collapsed/);
    expect((await messages()).at(-1).content).toBe("A follow-up");
    // A send that fails keeps the draft and the keyboard to retry.
    const failing = `**/api/sessions/${session.id}/messages`;
    await page.route(failing, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 503, json: { error: "Try again" } })
        : route.fallback(),
    );
    await message.tap();
    await message.fill("Not sent");
    const refused = page.waitForResponse(
      (r) => r.url().endsWith("/messages") && r.request().method() === "POST",
    );
    await send.tap();
    await refused;
    await page.waitForTimeout(200);
    await expect(message).toBeFocused();
    await expect(message).toHaveValue("Not sent");
    await expect(composer).not.toHaveClass(/collapsed/);
    await page.unroute(failing);
    await message.fill("");
    await message.evaluate((el) => el.blur());
    // The queued turn can be stopped without opening the composer.
    await composer.getByRole("button", { name: "Stop", exact: true }).tap();
    await expect(
      composer.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
    await expect(composer).toHaveClass(/collapsed/);
  });
});

test.describe("phone new session", () => {
  test.use({ hasTouch: true });

  test("starts new work in an empty conversation that keeps its draft and goes back", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    const heading = page.getByRole("heading", {
      name: "Explore a better garden planner",
    });
    await expect(heading).toBeVisible();
    // On a phone the drawer lists sessions; a project's + starts new work there.
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    const startIn = async (name: string) => {
      await page.getByRole("button", { name: "Open menu", exact: true }).tap();
      await expect(
        nav.getByRole("button", { name: "Search or start", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "New session", exact: true }),
      ).toHaveCount(0);
      await nav
        .getByRole("button", { name: `New session in ${name}`, exact: true })
        .tap();
      await expect(nav).toBeHidden();
    };
    await startIn("Workspace");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const draft = page.getByRole("region", { name: "New session" });
    const message = draft.getByLabel("Message", { exact: true });
    const start = draft.getByRole("button", { name: "Start", exact: true });
    const header = page.locator(".new-session .session-header");
    await expect(message).toBeFocused();
    await expect(start).toBeDisabled();
    // The header names where the work starts; there is no project picker.
    await expect(header).toContainText("Workspace");
    await expect(header.getByRole("heading")).toHaveText("New session");
    await expect(page.getByLabel("Project", { exact: true })).toHaveCount(0);
    await expect(draft).toContainText(
      "Workspace sees every project and the session you were viewing.",
    );
    await expect(
      draft.getByRole("button", { name: /^Turn mode: Build/ }),
    ).toBeVisible();
    await startIn("Garden");
    await expect(header).toContainText("Garden");
    await expect(draft).not.toContainText("Workspace sees every project");
    await expect(
      draft.getByRole("button", { name: /^Turn mode: Plan/ }),
    ).toBeVisible();
    // Return adds a line on a touch keyboard; Start sends.
    await message.fill("Plan a herb spiral");
    await message.press("Enter");
    await page.keyboard.type("with a pond");
    await expect(message).toHaveValue("Plan a herb spiral\nwith a pond");
    await expect(
      page.getByRole("region", { name: "New session" }),
    ).toBeVisible();
    // Looking at another project's page keeps the draft for later.
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await nav.getByRole("button", { name: "Notebook", exact: true }).tap();
    await expect(
      page.getByRole("heading", { name: "Notebook", level: 1 }),
    ).toBeVisible();
    await expect(draft).toHaveCount(0);
    await startIn("Garden");
    await expect(header).toContainText("Garden");
    await expect(message).toHaveValue("Plan a herb spiral\nwith a pond");
    // Closing goes back to where the owner was, and the draft waits for
    // next time.
    await page
      .getByRole("button", { name: "Close new session", exact: true })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Notebook", level: 1 }),
    ).toBeVisible();
    await page.goBack();
    await expect(heading).toBeVisible();
    await page.reload();
    await startIn("Garden");
    await expect(message).toHaveValue("Plan a herb spiral\nwith a pond");
    await expect(header).toContainText("Garden");
    // The view fits the phone, with Start above the fold.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    const bounds = (await start.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
    await start.tap();
    await expect(
      page.getByRole("heading", { name: /Plan a herb spiral/ }),
    ).toBeVisible();
    await expect(draft).toHaveCount(0);
    const state = await (await request.get("/api/state")).json();
    const session = state.sessions.find((s: { title: string }) =>
      s.title.startsWith("Plan a herb spiral"),
    );
    const details = await (
      await request.get(`/api/sessions/${session.id}`)
    ).json();
    expect(details.messages.at(-1).content).toBe(
      "Plan a herb spiral\nwith a pond",
    );
    expect(details.messages.at(-1).mode).toBe("plan");
    expect(session.projectId).toBe(
      state.projects.find((p: { name: string }) => p.name === "Garden").id,
    );
    // A started session leaves no draft behind.
    await startIn("Garden");
    await expect(message).toHaveValue("");
    // Widening the window hands new work to the launcher.
    await message.fill("Keep this in hand");
    await page.setViewportSize({ width: 1280, height: 844 });
    await expect(
      page
        .getByRole("dialog")
        .getByRole("combobox", { name: LAUNCHER, exact: true }),
    ).toHaveValue("Keep this in hand");
  });

  test("while the keyboard is up the workspace fills the visible area and keeps its header", async ({
    page,
  }) => {
    // Safari reports the keyboard through the visual viewport only.
    await page.addInitScript(() => {
      const visible = Object.assign(new EventTarget(), {
        height: innerHeight,
        width: innerWidth,
        offsetTop: 0,
        offsetLeft: 0,
        pageTop: 0,
        pageLeft: 0,
        scale: 1,
      });
      Object.defineProperty(window, "visualViewport", { value: visible });
      (window as any).keyboard = (height: number, offsetTop: number) => {
        Object.assign(visible, { height, offsetTop });
        visible.dispatchEvent(new Event("resize"));
      };
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await page
      .getByRole("button", { name: "New session in Garden", exact: true })
      .tap();
    const workspace = page.locator(".workspace");
    const header = page.locator(".new-session .session-header");
    const message = page.getByLabel("Message", { exact: true });
    await expect(message).toBeFocused();
    await page.evaluate(() => (window as any).keyboard(480, 300));
    await expect(page.locator("html")).toHaveClass(/keyboard-open/);
    await expect
      .poll(async () => await workspace.boundingBox())
      .toMatchObject({ y: 300, height: 480 });
    const top = (await header.boundingBox())!;
    expect(top.y).toBe(300);
    const box = (await message.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(780);
    // A long draft scrolls inside its box and keeps Start above the keyboard.
    await message.fill(
      Array.from({ length: 40 }, (_, i) => `Line ${i}`).join("\n"),
    );
    await page.evaluate(() => (window as any).keyboard(400, 0));
    await expect
      .poll(async () => await workspace.boundingBox())
      .toMatchObject({ y: 0, height: 400 });
    const start = page.getByRole("button", { name: "Start", exact: true });
    const bounds = (await start.boundingBox())!;
    expect(bounds.y).toBeGreaterThanOrEqual(
      (await header.boundingBox())!.height,
    );
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(400);
    const field = (await message.boundingBox())!;
    expect(field.height).toBeGreaterThanOrEqual(25);
    expect(field.y + field.height).toBeLessThanOrEqual(bounds.y);
    expect(
      await message.evaluate((el) => el.scrollHeight > el.clientHeight),
    ).toBe(true);
    await message.fill("");
    // Zooming in shrinks the visible area too, but is not the keyboard.
    await page.evaluate(() => {
      const visible = window.visualViewport as any;
      visible.scale = 2;
      (window as any).keyboard(422, 0);
    });
    await expect(page.locator("html")).not.toHaveClass(/keyboard-open/);
    await page.evaluate(() => {
      (window.visualViewport as any).scale = 1;
      (window as any).keyboard(844, 0);
    });
    await expect(page.locator("html")).not.toHaveClass(/keyboard-open/);
    await expect
      .poll(async () => (await workspace.boundingBox())?.height)
      .toBe(844);
  });

  test("a form's first field shows above the keyboard it raises, even low on a page", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const visible = Object.assign(new EventTarget(), {
        height: innerHeight,
        width: innerWidth,
        offsetTop: 0,
        offsetLeft: 0,
        pageTop: 0,
        pageLeft: 0,
        scale: 1,
      });
      Object.defineProperty(window, "visualViewport", { value: visible });
      (window as any).keyboard = (height: number, offsetTop: number) => {
        Object.assign(visible, { height, offsetTop });
        visible.dispatchEvent(new Event("resize"));
      };
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page
      .locator(".project-card", { hasText: "Garden" })
      .getByRole("button", { name: "Open Garden" })
      .tap();
    await page.getByRole("tab", { name: "Operations", exact: true }).tap();
    const panel = page.getByRole("tabpanel");
    await panel.getByRole("button", { name: "New automation" }).tap();
    const name = panel
      .getByRole("form", { name: "New automation" })
      .getByLabel("Name");
    await expect(name).toBeFocused();
    // Safari slides the page up by the keyboard's height; the workspace is
    // pinned to what stays visible, so the field must come into it.
    await page.evaluate(() => (window as any).keyboard(400, 300));
    await expect(page.locator("html")).toHaveClass(/keyboard-open/);
    await expect
      .poll(async () => {
        const box = (await name.boundingBox())!;
        return box.y >= 300 && box.y + box.height <= 700;
      })
      .toBe(true);
  });

  test("a sideways swipe opens and closes the drawer, unless something under it scrolls sideways", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Explore a better garden planner" }),
    ).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const swipe = async (
      from: [number, number],
      to: [number, number],
      release = true,
    ) => {
      const point = ([x, y]: [number, number]) => [{ x, y }];
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: point(from),
      });
      for (let i = 1; i <= 8; i++)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: point([
            from[0] + ((to[0] - from[0]) * i) / 8,
            from[1] + ((to[1] - from[1]) * i) / 8,
          ]),
        });
      if (release)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
    };
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    const dimming = () =>
      page
        .locator(".nav-backdrop")
        .evaluate((el) => Number(getComputedStyle(el).opacity));
    await expect(nav).toBeHidden();
    // Mostly upward is a scroll, not a swipe.
    await swipe([100, 500], [160, 300]);
    await expect(nav).toBeHidden();
    // A swipe right from the middle of the conversation opens it, dimming
    // the page as far as the drawer follows the finger. Focus moves into the
    // drawer without ringing a button, even from a focused field.
    await page.locator(".composer textarea").focus();
    await swipe([100, 400], [250, 400], false);
    expect(await dimming()).toBeCloseTo(0.5, 1);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(nav).toBeVisible();
    await expect(page.locator(".sidebar")).toBeFocused();
    expect(
      await page.evaluate(
        () => getComputedStyle(document.activeElement!).outlineStyle,
      ),
    ).toBe("none");
    await expect(page.locator(".sidebar")).not.toHaveClass(/dragging/);
    await expect.poll(dimming).toBe(1);
    // A swipe left on the drawer closes it.
    await swipe([250, 400], [20, 400]);
    await expect(nav).toBeHidden();
    await expect.poll(dimming).toBe(0);
    // Content that scrolls sideways keeps the swipe for itself.
    await page.locator(".conversation-scroll").evaluate((el) => {
      const pre = document.createElement("pre");
      pre.className = "wide-fixture";
      pre.style.cssText =
        "overflow-x: auto; white-space: pre; height: 200px; margin: 0";
      pre.textContent = "x".repeat(400);
      el.prepend(pre);
      el.scrollTop = 0;
    });
    const wide = (await page.locator(".wide-fixture").boundingBox())!;
    await swipe([wide.x + 40, wide.y + 100], [wide.x + 300, wide.y + 100]);
    await expect(nav).toBeHidden();
  });

  /** Opens the garden session on a phone, returning how many history
   *  entries there were before. */
  async function openGarden(page: Page) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    const before = await page.evaluate(() => history.length);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Explore a better garden planner" }),
    ).toBeVisible();
    return before;
  }

  test("a swipe from the screen's edge is left to the system's Back", async ({
    page,
  }) => {
    // In a browser, Safari and Android go back from the edges.
    const before = await openGarden(page);
    await expect
      .poll(() => page.evaluate(() => history.length))
      .toBeGreaterThan(before);
    const nav = page.getByRole("navigation", { name: "Projects and sessions" });
    await touchSwipe(page, [5, 400], [250, 400]);
    await expect(nav).toBeHidden();
    await touchSwipe(page, [385, 400], [150, 400]);
    await expect(nav).toBeHidden();
    // A second finger interrupts a swipe, which goes back where it was.
    const cdp = await touchSwipe(page, [60, 400], [200, 400], false);
    await expect(page.locator(".sidebar")).toHaveClass(/dragging/);
    await secondFinger(cdp, [200, 400], [300, 600]);
    await expect(page.locator(".sidebar")).not.toHaveClass(/dragging/);
    await expect(nav).toBeHidden();
    await touchSwipe(page, [60, 400], [250, 400]);
    await expect(nav).toBeVisible();
  });

  test("the iPhone app keeps no history, so a swipe from the edge opens the drawer", async ({
    page,
  }) => {
    // With no entry to go back to, iOS offers no Back swipe in the app.
    await page.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, "standalone", {
        get: () => true,
      }),
    );
    const before = await openGarden(page);
    const artifacts = page.getByRole("tab", { name: "Artifacts", exact: true });
    await artifacts.tap();
    await expect(artifacts).toHaveAttribute("aria-selected", "true");
    expect(await page.evaluate(() => history.length)).toBe(before);
    expect(
      await page.evaluate(() => history.state?.place?.session),
    ).toBeTruthy();
    await touchSwipe(page, [5, 400], [250, 400]);
    await expect(
      page.getByRole("navigation", { name: "Projects and sessions" }),
    ).toBeVisible();
  });

  test("on a phone a swipe right in Settings goes back to its categories and then out of it", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await loaded(page);
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await page.getByRole("button", { name: "Settings", exact: true }).tap();
    const dialog = page.getByRole("dialog");
    const list = dialog.getByRole("tablist", { name: "Settings categories" });
    const back = dialog.getByRole("button", { name: "Settings", exact: true });
    const openAccounts = async () => {
      await dialog.getByRole("tab", { name: "Accounts" }).tap();
      await expect(list).toBeHidden();
      await expect(back).toBeVisible();
    };
    // Swipes start on the category's text, clear of its fields.
    const text = async () => {
      const box = (await dialog
        .locator(".settings-panel h3:visible")
        .first()
        .boundingBox())!;
      return [box.x + 20, box.y + box.height / 2] as [number, number];
    };
    const settingsTitle = page.locator(".settings-dialog > header h2");
    const titleBox = (await settingsTitle.boundingBox())!;
    await openAccounts();
    // A category is a page of its own, whose header hides Settings' own. Its
    // way back reads as that title, in the same place, with a chevron.
    await expect(settingsTitle).toBeHidden();
    const backBox = (await back.boundingBox())!;
    expect(backBox.x + backBox.width).toBeCloseTo(
      titleBox.x + titleBox.width,
      0,
    );
    expect(backBox.y + backBox.height / 2).toBeCloseTo(
      titleBox.y + titleBox.height / 2,
      0,
    );
    // The category, header and all, follows the finger over the list
    // beneath, which comes in from the left, dimmed; and let go slowly
    // short of the way, it springs back.
    let [x, y] = await text();
    const cdp = await touchSwipe(page, [x, y], [x + 100, y], false);
    await expect(list).toBeVisible();
    await expect(settingsTitle).toBeVisible();
    expect((await back.boundingBox())!.x - backBox.x).toBeCloseTo(100, 0);
    expect(await list.evaluate((el) => el.style.transform)).toMatch(
      /^translateX\(-\d/,
    );
    const dim = Number(
      await dialog.locator(".settings-dim").evaluate((el) => el.style.opacity),
    );
    expect(dim).toBeGreaterThan(0);
    expect(dim).toBeLessThan(1);
    await page.waitForTimeout(500);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(list).toBeHidden();
    await expect(back).toBeVisible();
    await expect(settingsTitle).toBeHidden();
    // A second finger interrupts it, and it slides back into place.
    const held = await touchSwipe(page, [x, y], [x + 120, y], false);
    await expect(list).toBeVisible();
    await secondFinger(held, [x + 120, y], [x, y + 200]);
    await expect(list).toBeHidden();
    await expect
      .poll(() =>
        dialog.locator(".settings-panel").evaluate((el) => el.style.transform),
      )
      .toBe("");
    expect(
      await dialog
        .locator(".settings-nav")
        .evaluate((el) => el.style.transform),
    ).toBe("");
    await expect(dialog.locator(".settings-form")).not.toHaveClass(
      /swiping-back/,
    );
    // Farther, it goes back to the list.
    await touchSwipe(page, [x, y], [x + 250, y]);
    await expect(back).toBeHidden();
    await expect(list).toBeVisible();
    // Android's Back, which cancels the dialog, steps back before closing.
    await openAccounts();
    const androidBack = () =>
      dialog.evaluate((el) =>
        el.dispatchEvent(new Event("cancel", { cancelable: true })),
      );
    await androidBack();
    await expect(list).toBeVisible();
    await expect(dialog).toBeVisible();
    await androidBack();
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Open menu", exact: true }).tap();
    await page.getByRole("button", { name: "Settings", exact: true }).tap();
    await expect(list).toBeVisible();
    // On the list, a swipe takes Settings away.
    await touchSwipe(page, [100, 300], [350, 300]);
    await expect(dialog).toBeHidden();
  });

  test("dragging in the open drawer scrolls its list, never the page behind it", async ({
    page,
  }) => {
    // Short enough that the session list overflows the drawer.
    await page.setViewportSize({ width: 390, height: 420 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Explore a better garden planner" }),
    ).toBeVisible();
    const conversation = page.locator(".conversation-scroll");
    // Long enough to scroll, and scrolled partway so it could go either way.
    const reading = await conversation.evaluate((el) => {
      const tall = document.createElement("div");
      tall.style.height = "3000px";
      el.append(tall);
      el.scrollTop = 1000;
      return el.scrollTop;
    });
    expect(reading).toBe(1000);
    await page.getByRole("button", { name: "Open menu" }).tap();
    const list = page.getByRole("navigation", {
      name: "Projects and sessions",
    });
    await expect(list).toBeVisible();
    await expect(page.locator(".nav-backdrop")).toHaveClass(/open/);
    // Behind the open drawer the page takes no focus, and nothing in it scrolls.
    await expect(page.locator("main")).toHaveAttribute("inert");
    await expect(conversation).toHaveCSS("overflow-y", "hidden");
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
      true,
    );
    // The drawer itself never scrolls: its list is the one scroll area.
    expect(
      await page
        .locator(".sidebar")
        .evaluate((el) => el.scrollHeight <= el.clientHeight),
    ).toBe(true);
    const cdp = await page.context().newCDPSession(page);
    // Whether the page cancelled a drag's moves, so the browser scrolled nothing.
    await page.evaluate(() =>
      addEventListener("touchmove", (e) => {
        if (e.defaultPrevented) document.body.dataset.held = "";
      }),
    );
    // A finger drag straight up or down, left to settle any fling. It tells
    // whether the page held the drag still.
    const drag = async (x: number, y: number, distance: number) => {
      await page.evaluate(() => delete document.body.dataset.held);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y }],
      });
      for (let i = 1; i <= 10; i++)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: y + (distance * i) / 10 }],
        });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await page.waitForTimeout(400);
      return page.evaluate(() => "held" in document.body.dataset);
    };
    // Measure once the drawer has slid fully in.
    await expect
      .poll(async () => (await page.locator(".sidebar").boundingBox())?.x)
      .toBe(0);
    const box = (await list.boundingBox())!;
    // At its top the list can't follow a drag down, so that is held still.
    expect(await drag(box.x + 60, box.y + 20, 200)).toBe(true);
    // Up on the list scrolls the list to its end, and on past the end the
    // drag is held instead of moving the page behind.
    const end = (el: Element) =>
      el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    expect(await drag(box.x + 60, box.y + box.height - 20, -200)).toBe(false);
    expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await list.evaluate(end)).toBe(true);
    expect(await drag(box.x + 60, box.y + box.height - 20, -200)).toBe(true);
    expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
    // Down on the list scrolls it back.
    expect(await drag(box.x + 60, box.y + 20, 200)).toBe(false);
    expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
    // Anywhere else, on the drawer's heading and footer or on the dimmed page
    // beside it, the drag is held still.
    const heading = (await page.locator(".sidebar-heading").boundingBox())!;
    const footer = (await page.locator(".sidebar footer").boundingBox())!;
    const elsewhere = async () => {
      expect(
        await drag(heading.x + 60, heading.y + heading.height / 2, 150),
      ).toBe(true);
      expect(await drag(footer.x + 60, footer.y + 10, -100)).toBe(true);
      expect(await drag(370, 300, -150)).toBe(true);
      expect(await drag(370, 100, 150)).toBe(true);
    };
    await elsewhere();
    expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
    await expect(list).toBeVisible();
    // Closed, the page is usable again and scrolls on from where it was.
    await page.locator(".nav-backdrop").tap({ position: { x: 370, y: 200 } });
    await expect(list).toBeHidden();
    await expect(page.locator("main")).not.toHaveAttribute("inert");
    await expect(conversation).toHaveCSS("overflow-y", "auto");
    expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
    expect(await drag(200, 300, -150)).toBe(false);
    expect(await conversation.evaluate((el) => el.scrollTop)).toBeGreaterThan(
      reading,
    );
    // The home page, which scrolls as a whole, holds still behind the drawer
    // the same way.
    await page.getByRole("button", { name: "Open menu" }).tap();
    await page.getByRole("button", { name: "Workbench", exact: true }).tap();
    await expect(
      page.getByRole("heading", { name: "Workbench", level: 1 }),
    ).toBeVisible();
    const main = page.locator("main");
    expect(await main.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(
      true,
    );
    await page.getByRole("button", { name: "Open menu" }).tap();
    await expect
      .poll(async () => (await page.locator(".sidebar").boundingBox())?.x)
      .toBe(0);
    await expect(main).toHaveCSS("overflow-y", "hidden");
    await elsewhere();
    expect(await main.evaluate((el) => el.scrollTop)).toBe(0);
    // On a taller screen the list fits without scrolling, so a drag on it
    // either way is held too.
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await list.evaluate((el) => el.scrollHeight <= el.clientHeight),
    ).toBe(true);
    const fits = (await list.boundingBox())!;
    expect(await drag(fits.x + 60, fits.y + fits.height / 2, -150)).toBe(true);
    expect(await drag(fits.x + 60, fits.y + fits.height / 2, 150)).toBe(true);
    expect(await main.evaluate((el) => el.scrollTop)).toBe(0);
  });
});

test.describe("compact screens", () => {
  test.use({ hasTouch: true });

  test("a phone continues an archived session by sending from its message box", async ({
    baseURL,
    page,
    request,
  }) => {
    const headers = { origin: baseURL! };
    const project = await (
      await request.post("/api/projects", {
        headers,
        data: { name: "Archived on a phone" },
      })
    ).json();
    const created = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          prompt: "Finished work to continue",
          requestId: `archived-phone-${Date.now()}`,
          mode: "plan",
        },
      })
    ).json();
    // Archiving a running or queued turn is refused, so stop it first.
    await request.post(`/api/sessions/${created.id}/interrupt`, { headers });
    expect(
      (
        await request.post(`/api/sessions/${created.id}/archive`, { headers })
      ).ok(),
    ).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    // What the merge notice links to.
    await page.goto(`/?session=${created.id}`);
    await expect(
      page.getByText("This session is archived.", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Sending a message restores it."),
    ).toBeVisible();
    // Resume needs a restored session, so the message box doesn't offer it.
    await expect(
      page.locator(".composer").getByRole("button", { name: "Resume" }),
    ).toHaveCount(0);
    const message = page.getByLabel("Message", { exact: true });
    await message.tap();
    await message.fill("Go ahead with the next part");
    await page.getByRole("button", { name: "Send", exact: true }).tap();
    await expect(
      page.getByText("This session is archived.", { exact: true }),
    ).toHaveCount(0);
    const view = await (
      await request.get(`/api/sessions/${created.id}`)
    ).json();
    expect(view.session.archivedAt).toBeUndefined();
    expect(
      view.messages.some(
        (m: { content: string }) => m.content === "Go ahead with the next part",
      ),
    ).toBe(true);
  });

  test("phones keep the session header to one row and switch views from one tab row", async ({
    page,
  }) => {
    // Like Safari, pressing a button does not focus it: focus leaves for the
    // page, so menus must not close on that blur before the click lands.
    await page.addInitScript(() =>
      document.addEventListener(
        "mousedown",
        (event) => {
          if ((event.target as Element).closest?.("button"))
            (document.activeElement as HTMLElement | null)?.blur();
        },
        true,
      ),
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await openLauncher(page);
    await page.getByLabel(LAUNCHER, { exact: true }).fill("garden");
    await page
      .getByRole("option", { name: /Explore a better garden planner/ })
      .tap();
    // Upright, then on its side.
    for (const [width, height] of [
      [390, 844],
      [844, 390],
    ]) {
      await page.setViewportSize({ width, height });
      await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
      // Merge and Archive stay beside the title; the rest moves to the menu.
      const title = page.locator(".session-header h1");
      const menu = page.getByLabel("Session actions", { exact: true });
      const kept = [
        page.getByRole("button", { name: "Merge to main", exact: true }),
        page.getByRole("button", { name: "Archive session", exact: true }),
        menu,
      ];
      const line = (await title.boundingBox())!;
      for (const control of kept) {
        await expect(control).toBeVisible();
        const box = (await control.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(32);
        expect(box.y).toBeLessThan(line.y + line.height);
        expect(box.y + box.height).toBeGreaterThan(line.y);
      }
      expect(
        (await page.locator(".session-header").boundingBox())!.height,
      ).toBeLessThan(56);
      await expect(page.locator(".heading-status .status-dot")).toBeVisible();
      await expect(
        page.getByLabel("Review actions", { exact: true }),
      ).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Project settings" }),
      ).toBeHidden();
      await menu.click();
      for (const name of [
        "Review this",
        "Review and fix",
        "Open a draft PR",
        "Project settings",
      ])
        await expect(
          page.getByRole("button", { name, exact: true }),
        ).toBeVisible();
      await expect(
        page.getByRole("button", { name: /^Model: / }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(
        page.getByRole("button", { name: "Review this", exact: true }),
      ).toBeHidden();
      // Its choices act, then close the menu.
      const model = page.getByRole("button", { name: /^Model: / });
      await menu.click();
      await model.click();
      await expect(page.locator(".session-model")).toBeVisible();
      await expect(model).toBeHidden();
      await menu.click();
      await model.click();
      await expect(page.locator(".session-model")).toBeHidden();
      await menu.click();
      await page
        .getByRole("button", { name: "Project settings", exact: true })
        .click();
      // It opens the project's page on its settings; Back returns here.
      await expect(
        page.getByRole("tab", { name: "Settings", exact: true }),
      ).toHaveAttribute("aria-selected", "true");
      await page.goBack();
      await expect(menu).toBeVisible();
      // A press outside the menu closes it.
      await menu.click();
      await expect(model).toBeVisible();
      await title.click();
      await expect(model).toBeHidden();
      // One row of views: the panel tabs scroll beside Conversation.
      const tabs = page.locator(".mobile-tabs");
      const context = tabs.getByRole("tab", { name: "Context", exact: true });
      await context.click();
      await expect(context).toHaveAttribute("aria-selected", "true");
      await expect(context).toBeInViewport({ ratio: 1 });
      await expect(
        page.getByLabel("Supporting panel", { exact: true }),
      ).toBeVisible();
      await expect(page.locator(".panel-tabs")).toBeHidden();
      const conversation = tabs.getByRole("tab", { name: "Conversation" });
      await expect(conversation).toBeInViewport({ ratio: 1 });
      await conversation.click();
      await expect(conversation).toHaveAttribute("aria-selected", "true");
      await expect(context).toHaveAttribute("aria-selected", "false");
      await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
  });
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

test("divider drags in the pointer direction and compact sidebar preferences survive reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  const divider = page.getByRole("separator", {
    name: "Resize workbench panels",
  });
  const before = (await divider.boundingBox())!;
  await page.mouse.move(before.x + before.width / 2, before.y + 100);
  await page.mouse.down();
  await page.mouse.move(before.x + before.width / 2 + 100, before.y + 100, {
    steps: 10,
  });
  await page.mouse.up();
  const moved = (await divider.boundingBox())!;
  expect(moved.x - before.x).toBeGreaterThan(90);
  await divider.press("ArrowLeft");
  expect((await divider.boundingBox())!.x).toBeLessThan(moved.x);
  const savedWidth = await divider.getAttribute("aria-valuenow");
  // Wide screens keep the docked sidebar; the drawer menu is phone-only.
  await expect(
    page.getByRole("button", { name: "Open menu", exact: true }),
  ).toBeHidden();
  const initialSidebar = (await page.locator(".sidebar").boundingBox())!;
  await expect(
    page.getByRole("button", { name: "View subscription quota" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  const collapsed = (await page.locator(".sidebar").boundingBox())!;
  await expect(
    page.getByRole("button", { name: "View subscription quota" }),
  ).toBeHidden();
  expect(collapsed.width).toBeLessThan(initialSidebar.width / 2);
  await expect(
    page.getByRole("button", { name: "Search or start", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Expand sidebar" }),
  ).toBeVisible();
  await expect(divider).toHaveAttribute("aria-valuenow", savedWidth!);
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  expect((await page.locator(".sidebar").boundingBox())!.width).toBe(
    initialSidebar.width,
  );
});

test("a project's health dot stays beside its name in every state, at any name length, and collapsed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Health comes from production connections, which the fixture has none of.
  let health = "attention";
  let name = "Garden";
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json();
    const garden = state.projects.find(
      (p: { name: string }) => p.name === "Garden",
    );
    garden.name = name;
    state.operationsHealth = { [garden.id]: health };
    await route.fulfill({ response, json: state });
  });
  const anyDot = page.locator(".operations-dot");
  const row = page.locator(".project-label").filter({ has: anyDot });
  const dot = row.locator(".operations-dot");
  const label = row.locator("button").first();
  const plain = page.locator(".project-label").filter({ hasText: "Notebook" });
  const expectBeside = async (text: Locator) => {
    const d = (await dot.boundingBox())!;
    const t = (await text.boundingBox())!;
    const b = (await label.boundingBox())!;
    expect(Math.abs(d.y + d.height / 2 - (t.y + t.height / 2))).toBeLessThan(3);
    expect(d.x).toBeGreaterThanOrEqual(t.x + t.width);
    // Inside the label, which clips whatever overflows it.
    expect(d.x + d.width).toBeLessThanOrEqual(b.x + b.width);
  };

  const backgrounds = new Set<string>();
  for (const [state, words] of [
    ["ok", "Production healthy"],
    ["stale", "Production data is stale"],
    ["attention", "Production needs attention"],
  ]) {
    health = state;
    await page.goto("/");
    await expect(dot).toHaveAttribute("aria-label", words);
    await expectBeside(label.locator(".sidebar-text"));
    // A dot adds nothing to the height of its project's row.
    expect((await row.boundingBox())!.height).toBe(
      (await plain.boundingBox())!.height,
    );
    backgrounds.add(
      await dot.evaluate((el) => getComputedStyle(el).backgroundColor),
    );
  }
  expect(backgrounds.size).toBe(3);

  // The project card shows the same dot beside the same name.
  const card = page.locator(".project-card").filter({ has: anyDot });
  const d = (await card.locator(".operations-dot").boundingBox())!;
  const t = (await card.locator(".project-card-open").boundingBox())!;
  expect(Math.abs(d.y + d.height / 2 - (t.y + t.height / 2))).toBeLessThan(3);

  // A long name gives way to the dot rather than pushing it out of sight.
  name = "A production service with a really rather long project name";
  await page.reload();
  await expect(dot).toBeVisible();
  await expect(label.locator(".sidebar-text")).toHaveText(name);
  await expectBeside(label.locator(".sidebar-text"));
  expect(
    await label
      .locator(".sidebar-text")
      .evaluate((el) => el.scrollWidth > el.clientWidth),
  ).toBe(true);
  // Only the name gives way: the new-session button keeps its size and place.
  const add = (await row.locator("button").last().boundingBox())!;
  const plainAdd = (await plain.locator("button").last().boundingBox())!;
  expect([add.x, add.width]).toEqual([plainAdd.x, plainAdd.width]);

  // So too on its project card, where a phone leaves the name the least room.
  await page.setViewportSize({ width: 390, height: 844 });
  const cardName = card.locator(".project-card-open");
  await expect(cardName).toHaveText(name);
  expect(await cardName.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
    true,
  );
  const cardDot = (await card.locator(".operations-dot").boundingBox())!;
  const nameBox = (await cardName.boundingBox())!;
  const heading = (await card.locator("h3").boundingBox())!;
  const arrow = (await card.locator("header > .ui-icon").boundingBox())!;
  expect(cardDot.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
  // Inside its heading and clear of the arrow.
  expect(cardDot.x + cardDot.width).toBeLessThanOrEqual(
    heading.x + heading.width,
  );
  expect(cardDot.x + cardDot.width).toBeLessThan(arrow.x);
  expect(
    Math.abs(cardDot.y + cardDot.height / 2 - (nameBox.y + nameBox.height / 2)),
  ).toBeLessThan(3);
  expect((await card.locator(".project-icon").boundingBox())!.width).toBe(30);
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(label.locator(".project-initial")).toBeVisible();
  await expectBeside(label.locator(".project-initial"));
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
  // A mode the owner picks stays when the target changes.
  await prompt.press("Shift+Tab");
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

test("navigation uses visible SVG icons with consistent sizing and a panel icon for collapse", async ({
  page,
}) => {
  await page.goto("/");
  for (const name of ["Search or start", "Settings", "Collapse sidebar"]) {
    const button = page.getByRole("button", { name, exact: true });
    const bounds = (await button.locator("svg").boundingBox())!;
    expect(bounds.width).toBeGreaterThanOrEqual(20);
    expect(bounds.height).toBeGreaterThanOrEqual(20);
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(32);
  }
  await expect(
    page.locator(".sidebar-toggle svg.lucide-panel-left-close"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(
    page.locator(".sidebar-toggle svg.lucide-panel-left-open"),
  ).toBeVisible();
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
  const summary = page.locator(".quota-summary > span");
  await expect(summary.nth(1)).toHaveText("64% left");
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
  await expect(page.locator(".quota-summary")).toContainText(
    "Snapshot out of date",
  );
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
  // One aligned row per window: label, remaining, time to reset.
  const summary = page.locator(".quota-summary > span");
  await expect(summary).toHaveCount(6);
  await expect(summary.nth(0)).toHaveText("5h");
  await expect(summary.nth(1)).toHaveText("64% left");
  await expect(summary.nth(2)).toHaveText(/^resets (1h|59m)$/);
  await expect(summary.nth(3)).toHaveText("Week");
  await expect(summary.nth(4)).toHaveText("62% left");
  await expect(summary.nth(5)).toHaveText(/^resets (1d|23h 59m)$/);
  // Measure columns in one frame so the mobile drawer's animation cannot
  // move the entire panel between the two row measurements.
  const left = await summary.evaluateAll((spans) =>
    spans.map((span) => span.getBoundingClientRect().x),
  );
  expect(left[3]).toBe(left[0]);
  expect(left[5]).toBe(left[2]);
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

test("Antigravity quota shows each model group's 5-hour and weekly windows, and the sidebar summarizes the first", async ({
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
        {
          id: "claude-and-gpt-models",
          name: "Claude and GPT models",
          windows: [
            { usedPercent: 0, windowMinutes: 300 },
            { usedPercent: 0, windowMinutes: 10080 },
          ],
        },
      ],
    },
  });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await loaded(page);
  await expect(page.locator(".quota-launch")).toContainText(
    "Antigravity quota",
  );
  const summary = page.locator(".quota-summary > span");
  await expect(summary).toHaveCount(6);
  await expect(summary.nth(0)).toHaveText("5h");
  await expect(summary.nth(1)).toHaveText("16% left");
  await expect(summary.nth(2)).toHaveText(/^resets (3h|2h 59m)$/);
  await expect(summary.nth(3)).toHaveText("Week");
  await expect(summary.nth(4)).toHaveText("66% left");
  await page.getByRole("button", { name: "View subscription quota" }).click();
  const card = page
    .getByRole("dialog")
    .getByRole("region", { name: "Antigravity quota" });
  await expect(card.getByRole("heading", { level: 4 })).toHaveText([
    "Gemini Models",
    "Claude and GPT models",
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

test("on-demand review and fix allows one repair, separates notes, and can be repeated without a PR", async ({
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
      prompt: "Review cycle browser journey",
      requestId: "review-browser-session",
    },
  });
  expect(created.ok()).toBe(true);
  const session = await created.json();
  const step = async (review?: {
    passed: boolean;
    findings: string[];
    items?: {
      id: string;
      severity: string;
      introduced: boolean;
      text: string;
    }[];
    notes?: string[];
  }) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id, review },
    });
    expect(response.ok()).toBe(true);
    return response.json();
  };
  await step();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Review cycle browser journey", exact: true })
    .click();
  const reviewMenu = page.getByLabel("Review actions", { exact: true });
  const reviewFix = page.getByRole("button", {
    name: "Review and fix",
    exact: true,
  });
  await reviewMenu.click();
  await reviewFix.click();
  await reviewMenu.click();
  await expect(reviewFix).toBeDisabled();
  await page.keyboard.press("Escape");
  const initial = await step({
    passed: false,
    findings: ["app.ts:10: broken filter"],
    notes: ["Validation passed"],
  });
  expect(initial.kind).toBe("review");
  expect(initial.editable).toBe(false);
  expect((await step()).kind).toBe("repair");
  await step({
    passed: false,
    findings: ["app.ts:10: remaining defect"],
    notes: ["One optional improvement"],
  });
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await reviewMenu.click();
  await expect(reviewFix).toBeEnabled();
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  expect(view.delivery).toBeUndefined();
  expect(
    view.executions.filter((e: { kind: string }) => e.kind === "repair"),
  ).toHaveLength(1);
  expect(
    view.executions.filter((e: { status: string }) => e.status === "queued"),
  ).toHaveLength(0);
  await reviewFix.click();
  await reviewMenu.click();
  await expect(reviewFix).toBeDisabled();
  await page.keyboard.press("Escape");
  // A verdict as the host derives it from rated items: P2 doesn't block.
  await step({
    passed: true,
    findings: [],
    items: [
      {
        id: "F1",
        severity: "P2",
        introduced: true,
        text: "app.ts:12: slow filter",
      },
    ],
    notes: ["All checks passed; optional owner decision remains"],
  });
  await expect(
    page.getByRole("tab", { name: "Changes", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page
    .getByLabel("Published results")
    .last()
    .getByRole("button", { name: /^Independent review(?: v\d+)?$/ })
    .click();
  const supporting = page.getByLabel("Supporting panel", { exact: true });
  await expect(
    supporting.getByText("Independent review passed", { exact: true }),
  ).toBeVisible();
  // Items below the bar stay visible instead of vanishing.
  await expect(
    supporting.getByText("Recorded, not blocking", { exact: true }),
  ).toBeVisible();
  await expect(
    supporting.getByText("F1 (P2): app.ts:12: slow filter", { exact: true }),
  ).toBeVisible();
  await supporting
    .getByText("Review notes and validation", { exact: true })
    .click();
  await expect(
    supporting.getByText("All checks passed; optional owner decision remains", {
      exact: true,
    }),
  ).toBeVisible();
  await page.getByLabel("Review actions", { exact: true }).click();
  await page
    .getByRole("button", { name: "Open a draft PR", exact: true })
    .click();
  await step(); // Missing verdict stops without editing, and retries by itself.
  await step(); // Missing again: now it waits for the owner.
  const retry = page.getByRole("button", {
    name: "Review and retry PR",
    exact: true,
  });
  await expect(retry).toBeEnabled();
  await retry.click();
  await step({ passed: true, findings: [], notes: ["No blocking findings"] });
  await expect(
    page.locator(".delivery-bar").getByText("ready", { exact: true }),
  ).toBeVisible();
  const delivered = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(delivered.delivery.repairs).toBe(0);
  expect(delivered.delivery.maxRepairs).toBe(3);
});

test("file tools hide ignored build output, support searching, and release without an extra resume", async ({
  baseURL,
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  const garden = state.sessions.find(
    (s: any) => s.title === "Explore a better garden planner",
  );
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .click();
  await page.getByRole("tab", { name: "Files", exact: true }).click();
  // A session's checkout exists once its environment was first prepared.
  if (
    (await (await request.get(`/api/sessions/${garden.id}`)).json()).environment
      .status === "new"
  ) {
    await expect(
      page.getByText("This session is not prepared yet."),
    ).toBeVisible();
    await request.post(`/api/sessions/${garden.id}/environment/prepare`, {
      headers: { origin: baseURL! },
    });
  }
  // The search opens its results on focus, with the ignored-files filter.
  const find = page.getByLabel("Find a file", { exact: true });
  const ignored = page.getByRole("option", {
    name: "tmp/build-cache.txt",
    exact: true,
  });
  await find.focus();
  await expect(
    page.getByRole("option", { name: "README.md", exact: true }),
  ).toBeVisible();
  await expect(ignored).toHaveCount(0);
  await page.getByLabel("Show ignored files", { exact: true }).check();
  await expect(ignored).toHaveCount(1);
  await find.fill("README");
  await expect(ignored).toHaveCount(0);
  await page.getByLabel("Show ignored files", { exact: true }).uncheck();
  // Arrow keys and Enter open a result; the field then shows its path.
  await find.press("ArrowDown");
  await find.press("ArrowUp");
  await find.press("Enter");
  await expect(find).toHaveValue("README.md");
  await expect(
    page.getByRole("listbox", { name: "Session files" }),
  ).toHaveCount(0);
  await expect(page.locator(".cm-content")).toBeVisible();
  await page.getByRole("button", { name: "Take control", exact: true }).click();
  await page.getByRole("button", { name: "Release", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Resume", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
test("preview rebuild refreshes the already open iframe and PR descriptions are editable without publishing code", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const response = await request.post("/api/sessions", {
    headers,
    data: {
      projectId: state.projects[0].id,
      prompt: "Preview and description browser journey",
      requestId: "preview-description",
    },
  });
  const session = await response.json();
  await request.post("/api/test/review-step", {
    headers,
    data: { sessionId: session.id },
  });
  const before = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  await request.patch(`/api/sessions/${session.id}/environment`, {
    headers,
    data: {
      definition: {
        ...before.environment.definition,
        refresh: "fixture rebuild",
      },
    },
  });
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await page.goto("/");
  await page.getByRole("button", { name: session.title, exact: true }).click();
  const frame = page.frameLocator('iframe[title="Live application preview"]');
  await expect(frame.locator("#revision")).toHaveText("Preview revision 0");
  await page
    .getByRole("button", { name: "Reload preview", exact: true })
    .click();
  await expect(frame.locator("#revision")).toHaveText("Preview revision 0");
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeHidden();
  // Preview toolbar controls match the session header's control height and type size.
  const chip = (selector: string) =>
    page.locator(selector).evaluateAll((elements) =>
      elements.map((element) => {
        const style = getComputedStyle(element);
        return `${element.getBoundingClientRect().height}px ${style.fontSize}`;
      }),
    );
  const [header] = await chip(".session-tools > button");
  const toolbar = await chip(
    ".preview-panel .panel-toolbar > :is(button, a), .preview-panel .panel-toolbar > .select > select, .preview-actions > summary",
  );
  expect(toolbar.length).toBeGreaterThanOrEqual(4);
  for (const control of toolbar) expect(control).toBe(header);
  const actions = page.getByLabel("Preview actions", { exact: true });
  await actions.click();
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeVisible();
  await actions.press("Escape");
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeHidden();
  await actions.click();
  await page
    .getByRole("button", { name: "Rebuild preview", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Rebuild preview", exact: true }),
  ).toBeHidden();
  await expect(frame.locator("#revision")).toHaveText("Preview revision 1");
  // An open session follows a definition whose preview port changed.
  const rebuilt = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  await request.patch(`/api/sessions/${session.id}/environment`, {
    headers,
    data: { definition: { ...rebuilt.environment.definition, ports: [3080] } },
  });
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await expect(page.getByLabel("Preview port", { exact: true })).toHaveValue(
    "3080",
  );
  await actions.click();
  await page
    .getByRole("button", { name: "Rebuild preview", exact: true })
    .click();
  await expect(frame.locator("#revision")).toHaveText("Preview revision 2");
  const requested = await request.post(`/api/sessions/${session.id}/delivery`, {
    headers,
  });
  const delivery = await requested.json();
  await request.post("/api/test/review-step", {
    headers,
    data: {
      sessionId: session.id,
      review: {
        passed: true,
        findings: [],
        summary: "Add an online event filter excluding hybrids.",
        validation: ["Targeted filter checks passed"],
      },
    },
  });
  const worker = { Authorization: "Bearer browser-worker" };
  const { leaseToken } = await (
    await request.post(`/api/worker/deliveries/${delivery.id}/claim`, {
      headers: worker,
    })
  ).json();
  await request.post(`/api/worker/deliveries/${delivery.id}`, {
    headers: worker,
    data: {
      leaseToken,
      status: "draft",
      revision: "a".repeat(40),
      prNumber: 3,
      prUrl: "https://github.com/owner/app/pull/3",
    },
  });
  const bar = page.locator(".delivery-bar");
  await bar.locator("summary").click();
  const summary = bar.getByRole("textbox", { name: "PR summary", exact: true });
  await expect(summary).toHaveValue(
    "Add an online event filter excluding hybrids.",
  );
  await summary.fill("Self-contained summary with the resulting behavior.");
  await bar
    .getByRole("button", { name: "Update PR summary", exact: true })
    .click();
  await expect(
    bar.getByRole("button", { name: "Updating summary…", exact: true }),
  ).toBeDisabled();
  const pending = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(pending.delivery.summary).toBe(
    "Self-contained summary with the resulting behavior.",
  );
  expect(pending.delivery.descriptionUpdateRequested).toBe(true);
  expect(pending.delivery.status).toBe("draft");
});
test("activity panel streams the harness's full processing and opens from the progress line", async ({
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
      prompt: "Activity browser journey",
      requestId: "activity-browser-session",
    },
  });
  const session = await created.json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const heartbeat = (data: object) =>
    request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: { leaseToken: execution.leaseToken, ...data },
    });
  await heartbeat({
    progress: "Using Bash",
    activity: [
      {
        kind: "thinking",
        title: "Check the tests",
        detail: "Check the tests\nfirst",
      },
      {
        kind: "tool",
        title: "Bash · npm test",
        detail: '{\n  "command": "npm test"\n}',
      },
    ],
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Activity browser journey", exact: true })
    .click();
  await page
    .getByRole("status")
    .getByRole("button", { name: "Show activity", exact: true })
    .click();
  await expect(
    page.getByRole("tab", { name: "Activity", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  const panel = page.locator(".activity-panel");
  await expect(panel.getByText("Bash · npm test")).toBeVisible();
  await expect(panel.getByText('"command": "npm test"')).not.toBeVisible();
  await panel.getByText("Bash · npm test").click();
  await expect(panel.getByText('"command": "npm test"')).toBeVisible();
  await heartbeat({
    activity: [
      { kind: "error", title: "1 failing", detail: "1 failing\nexpected 2" },
    ],
  });
  await expect(panel.getByText("1 failing", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Expand all", exact: true }).click();
  await expect(panel.getByText("expected 2", { exact: false })).toBeVisible();
  // Finished turns show the tokens they used, here and in the session's context.
  const usage = (peakContext: number, opening: number) => ({
    input: 1200,
    cacheRead: 45_000,
    cacheWrite: 2000,
    output: 3100,
    reasoning: 400,
    calls: 12,
    peakContext,
    opening: { prompt: opening, cacheRead: Math.round(opening * 0.93) },
  });
  const complete = (leased: { id: string; leaseToken: string }, data: object) =>
    request.post(`/api/worker/executions/${leased.id}/complete`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: leased.leaseToken,
        status: "succeeded",
        output: "Done",
        sessionId: "native-conversation",
        ...data,
      },
    });
  const turnOne = [
    { name: "Workbench instructions", tokens: 1000, items: 1 },
    { name: "Bash results", tokens: 10_000, items: 9 },
    { name: "Context files results", tokens: 3000, items: 1 },
  ];
  const completed = await complete(execution, {
    usage: usage(49_000, 30_000),
    context: {
      bytes: 12_000,
      promptBytes: 4000,
      resumed: false,
      messages: 2,
      artifacts: 1,
      sections: [
        { name: "artifacts", bytes: 8000 },
        { name: "diagnostics", bytes: 3000 },
      ],
      largest: [{ name: "artifacts: test “npm test”", bytes: 6000 }],
      conversation: {
        system: 5000,
        parts: turnOne.map((p) => ({ ...p, when: "current" })),
        largest: [{ name: "Bash · npm test", when: "current", tokens: 6000 }],
      },
    },
  });
  expect(completed.ok()).toBe(true);
  await expect(
    panel.getByText(
      "48k in · 93% cached · 3.1k out · 12 calls · peak 49k · start Fresh · 93%",
    ),
  ).toBeVisible();
  // A follow-up resumes the same native conversation, whose log now holds both turns.
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Now the docs", requestId: "activity-follow-up" },
  });
  expect(sent.ok()).toBe(true);
  const followUp = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const resumed = await complete(followUp, {
    usage: usage(80_000, 60_000),
    context: {
      bytes: 6000,
      promptBytes: 4000,
      resumed: true,
      messages: 1,
      artifacts: 0,
      sections: [{ name: "messages", bytes: 3000 }],
      conversation: {
        system: 5000,
        parts: [
          ...turnOne.map((p) => ({ ...p, when: "earlier" })),
          {
            name: "Workbench instructions",
            when: "current",
            tokens: 1000,
            items: 1,
          },
          { name: "Read results", when: "current", tokens: 5000, items: 2 },
          { name: "Agent tool calls", when: "current", tokens: 2000, items: 3 },
        ],
        largest: [
          { name: "Bash · npm test", when: "earlier", tokens: 6000 },
          { name: "Read · /repo/a.ts", when: "current", tokens: 4000 },
        ],
      },
    },
  });
  expect(resumed.ok()).toBe(true);
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByText("Token usage", { exact: true }).click();
  const rows = page.locator(".usage-table tbody tr");
  await expect(rows).toHaveCount(2);
  for (const cell of ["1. turn", "Fresh · 93%", "48k", "93%", "12 KB"])
    await expect(
      rows.first().getByRole("cell", { name: cell, exact: true }),
    ).toBeVisible();
  const breakdown = page.locator(".context-breakdown");
  await expect(
    breakdown.getByText("Largest request: 80k tokens."),
  ).toBeVisible();
  const part = (list: string, name: string) =>
    breakdown
      .getByRole("list", { name: list, exact: true })
      .getByRole("listitem")
      .filter({ hasText: name });
  await expect(
    part("Sent with every request", "Harness system prompt"),
  ).toContainText("≈5k");
  const earlier = "Earlier in this conversation: 1 turn";
  await expect(part(earlier, "Bash results (×9)")).toContainText("≈10k");
  await expect(part(earlier, "Workbench instructions (×1)")).toBeVisible();
  await expect(part("This turn", "Read results (×2)")).toContainText("≈5k");
  await expect(part("This turn", "Agent tool calls")).toContainText("≈2k");
  // The log has no tool definitions; they stay with the estimates' error.
  await expect(
    part("Not in the conversation log", "Tool definitions and estimate error"),
  ).toContainText("≈53k");
  await expect(
    part("Largest items in the conversation", "Read · /repo/a.ts · this turn"),
  ).toContainText("≈4k");
  await expect(
    breakdown.getByText(
      "context.json: ≈1.5k tokens if read in full; this turn did not read it.",
    ),
  ).toBeVisible();
  // Earlier turns can be chosen too.
  await breakdown
    .getByRole("combobox", { name: "Breakdown turn" })
    .selectOption({ label: "1. turn" });
  await expect(
    breakdown.getByText("Largest request: 49k tokens."),
  ).toBeVisible();
  await expect(part("This turn", "Bash results (×9)")).toContainText("≈10k");
  await expect(
    part("Largest items", "artifacts: test “npm test”"),
  ).toBeVisible();
  await expect(
    breakdown.getByText("context.json: ≈3k tokens if read in full."),
  ).toBeVisible();
});
test("artifacts group deliverables and evidence, follow new versions and link from replies", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Plan project" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Plan an online filter",
        requestId: "plan-session",
      },
    })
  ).json();
  const step = async (data: object) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id, ...data },
    });
    expect(response.ok()).toBe(true);
  };
  const plan = (content: string) => ({
    kind: "plan",
    name: "Plan",
    content,
    mime: "text/markdown",
  });
  await step({
    output: "Here is the plan.",
    artifacts: [
      plan("## Online filter\n\nFirst plan"),
      {
        kind: "test",
        name: "npm test",
        content: "Exit code: 0\nok",
        mime: "text/plain",
      },
    ],
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Artifacts", exact: true }).click();
  const panel = page.locator(".artifacts-panel");
  await expect(
    panel.getByRole("group", { name: "Deliverables" }).getByRole("button"),
  ).toHaveText(/Plan/);
  await expect(
    panel.getByRole("group", { name: "Evidence" }).getByRole("button"),
  ).toContainText("Passed");
  await panel
    .getByRole("group", { name: "Deliverables" })
    .getByRole("button")
    .click();
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  const before = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  const firstPlan = before.artifacts.find((a: any) => a.kind === "plan");
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Add a sort order too", mode: "plan", requestId: "more" },
  });
  expect(sent.ok()).toBe(true);
  await step({
    output: "Updated the plan.",
    artifacts: [
      {
        ...plan("## Online filter\n\nSecond plan"),
        artifactId: firstPlan.artifactId,
        name: "Filtering plan",
      },
    ],
  });
  await expect(panel.locator(".artifact-content")).toContainText("Second plan");
  const version = panel.getByRole("combobox", { name: "Version" });
  await expect(version.locator("option")).toHaveCount(2);
  // Newest first: the second option is v1.
  await version.selectOption({ index: 1 });
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  // Each reply links the version its turn published.
  const links = page.getByLabel("Published results");
  await expect(links).toHaveCount(2);
  await links.last().getByRole("button", { name: "Filtering plan v2" }).click();
  await expect(panel.locator(".artifact-content")).toContainText("Second plan");
  await expect(
    panel.getByRole("heading", { name: "Filtering plan", exact: true }),
  ).toBeVisible();
  await links
    .first()
    .getByRole("button", { name: "Plan", exact: true })
    .click();
  await expect(
    panel.getByRole("heading", { name: "Plan", exact: true }),
  ).toBeVisible();
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  // A chosen historical version remains selected when its artifact is revised.
  await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: {
      content: "Extend the existing plan",
      mode: "plan",
      requestId: "third",
    },
  });
  await step({
    output: "Extended again.",
    artifacts: [
      {
        ...plan("Third plan"),
        artifactId: firstPlan.artifactId,
        name: "Filtering plan",
      },
    ],
  });
  await expect(version.locator("option")).toHaveCount(3);
  await expect(panel.locator(".artifact-content")).toContainText("First plan");
  await version.selectOption({ index: 0 });
  await expect(panel.locator(".artifact-content")).toContainText("Third plan");
  // Explicit creation may deliberately reuse the same title without grouping.
  await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: {
      content: "Create a separate rollout plan",
      mode: "plan",
      requestId: "separate",
    },
  });
  await step({
    output: "Separate plan.",
    artifacts: [{ ...plan("Independent rollout"), name: "Filtering plan" }],
  });
  const sameTitle = panel
    .getByRole("group", { name: "Deliverables" })
    .getByRole("button", { name: /Filtering plan/ });
  await expect(sameTitle).toHaveCount(2);
  await sameTitle.first().click();
  await expect(panel.locator(".artifact-content")).toContainText(
    "Independent rollout",
  );
  await sameTitle.last().click();
  await expect(panel.locator(".artifact-content")).toContainText("Third plan");
});
test("screenshots and long results load when shown, not with the session view", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Screenshot project" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Review the screens",
        requestId: "screenshot-session",
      },
    })
  ).json();
  // A 1×1 PNG, padded past a megabyte as a real screenshot would be.
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const screenshot = Buffer.concat([pixel, Buffer.alloc(1_000_000)]);
  const step = await request.post("/api/test/review-step", {
    headers,
    data: {
      sessionId: session.id,
      output: "Here are the screens.",
      artifacts: [
        {
          kind: "screenshot",
          name: "Overview screen",
          content: screenshot.toString("base64"),
          mime: "image/png",
        },
        {
          kind: "document",
          name: "Long review",
          content:
            "# Review\n\n" + "A detail.\n".repeat(3000) + "\nClosing note",
          mime: "text/markdown",
        },
      ],
    },
  });
  expect(step.ok()).toBe(true);
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  const shot = view.artifacts.find((a: any) => a.kind === "screenshot");
  expect(
    view.artifacts
      .filter((a: any) => a.kind !== "review")
      .map((a: any) => [a.name, a.content === undefined]),
  ).toEqual([
    ["Overview screen", true],
    ["Long review", true],
  ]);
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Artifacts", exact: true }).click();
  const panel = page.locator(".artifacts-panel");
  const deliverables = panel.getByRole("group", { name: "Deliverables" });
  await deliverables.getByRole("button", { name: "Long review" }).click();
  await expect(panel.locator(".artifact-content")).toContainText(
    "Closing note",
  );
  await deliverables.getByRole("button", { name: "Overview screen" }).click();
  const image = panel.getByRole("img", { name: "Overview screen" });
  await expect(image).toHaveAttribute(
    "src",
    `/api/artifacts/${shot.id}/content`,
  );
  await expect
    .poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth))
    .toBe(1);
});
test("Changes groups the live diff by file and highlights wrapped edits", async ({
  page,
}) => {
  const longLine = "veryLongSettingName".repeat(10);
  let content = [
    "diff --git a/src/settings.ts b/src/settings.ts",
    "--- a/src/settings.ts",
    "+++ b/src/settings.ts",
    "@@ -1,2 +1,2 @@",
    " const settings = {",
    `-  ${longLine}: 30,`,
    `+  ${longLine}: 60,`,
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1 +1,3 @@",
    " start();",
    "+watch();",
    "+report();",
    "diff --git a/old notes.md b/new notes.md",
    "similarity index 100%",
    "rename from old notes.md",
    "rename to new notes.md",
    "New file: docs/example.md",
  ].join("\n");
  await page.route("**/api/sessions/*/diff", (route) =>
    route.fulfill({ json: { content } }),
  );
  await page.goto("/");
  await page
    .getByRole("button", {
      name: "Explore a better garden planner",
      exact: true,
    })
    .first()
    .click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const panel = page.locator(".changes-panel");
  await expect(panel.getByText("4 changed files")).toBeVisible();
  const totals = panel.getByLabel("3 lines added, 1 removed in total");
  await expect(totals).toHaveText("+3−1");
  const settings = panel
    .locator("details")
    .filter({ has: page.getByText("src/settings.ts", { exact: true }) });
  await expect(settings.locator("summary")).toContainText("+1−1");
  const right = async (locator: typeof totals) =>
    (await locator.evaluate((el) => el.getBoundingClientRect().right)) | 0;
  expect(await right(totals)).toBe(
    await right(settings.locator(".diff-counts")),
  );
  const added = settings.locator(".diff-row.added");
  const removed = settings.locator(".diff-row.removed");
  await expect(added).toContainText(`+  ${longLine}: 60,`);
  await expect(removed).toContainText(`−  ${longLine}: 30,`);
  const context = settings.locator(".diff-row.context");
  expect(await added.evaluate((el) => el.clientHeight)).toBeGreaterThan(
    await context.evaluate((el) => el.clientHeight),
  );
  expect(
    await added.evaluate((el) => getComputedStyle(el).backgroundColor),
  ).not.toBe(
    await removed.evaluate((el) => getComputedStyle(el).backgroundColor),
  );
  await expect(panel.getByText("docs/example.md").locator("..")).toHaveText(
    "docs/example.mdNew file",
  );
  const rename = panel.locator("summary").filter({ hasText: "new notes.md" });
  await expect(panel.getByText("rename from old notes.md")).toBeHidden();
  await rename.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByText("rename from old notes.md")).toBeVisible();
  content += "\nNew file: README.md";
  await panel.getByRole("button", { name: "Refresh" }).click();
  await expect(panel.getByText("5 changed files")).toBeVisible();
  await expect(panel.getByText("rename from old notes.md")).toBeVisible();
});
test("Changes shows the running change summary and notes when code moved past it", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Summary project" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Add an online filter",
        requestId: "summary-session",
      },
    })
  ).json();
  const step = async (data: object) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId: session.id, ...data },
    });
    expect(response.ok()).toBe(true);
  };
  await step({
    checkpoints: [{ revision: "a".repeat(40), label: "Add online filter" }],
    artifacts: [
      {
        kind: "summary",
        name: "Session summary",
        content: "## Online filter\n\n- Adds an **Online** toggle to the list",
        mime: "text/markdown",
        revision: "a".repeat(40),
      },
    ],
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const summary = page.getByRole("region", { name: "Change summary" });
  await expect(
    summary.getByRole("heading", { name: "Online filter" }),
  ).toBeVisible();
  await expect(summary).toContainText("Updated after “Add online filter”");
  await expect(summary).toContainText("v1");
  await expect(summary).not.toContainText("out of date");
  // The diff is read live from the session, not from a stored artifact.
  await expect(page.locator(".changes-panel .diff")).toHaveText(
    "+ A garden change",
  );
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Rename the toggle", mode: "build", requestId: "rename" },
  });
  expect(sent.ok()).toBe(true);
  await step({
    checkpoints: [{ revision: "b".repeat(40), label: "Rename toggle" }],
    revision: "b".repeat(40),
  });
  await expect(summary).toContainText(
    "Summary may be out of date — code changed since it was written.",
  );
});
test("project data saves, resets and opens the preview in its own tab", async ({
  baseURL,
  browser,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Signed-in app" },
    })
  ).json();
  await request.patch(`/api/projects/${project.id}`, {
    headers,
    data: {
      definition: {
        ...project.definition,
        volumes: [{ name: "home", mount: "/data" }],
        seed: "node seed.js",
      },
    },
  });
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Sign in once and keep the data",
        requestId: "project-data",
      },
    })
  ).json();
  expect(
    (
      await request.post("/api/test/review-step", {
        headers,
        data: { sessionId: session.id },
      })
    ).ok(),
  ).toBe(true);
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  await page
    .getByRole("button", { name: "Start environment", exact: true })
    .click();
  // One link opens the session's own address, entered through the workbench
  // so the owner never handles a sign-in link.
  await expect(page.getByRole("link", { name: "Open in tab" })).toHaveAttribute(
    "href",
    `/api/sessions/${session.id}/preview/open?port=${project.definition.ports[0]}`,
  );
  await expect(
    page.getByRole("link", { name: "Open", exact: true }),
  ).toHaveCount(0);
  // Visitors get a share link to the same address, without the owner's identity.
  await page.getByLabel("Preview actions", { exact: true }).click();
  await page
    .getByRole("button", { name: "Copy share link", exact: true })
    .click();
  await expect(page.getByLabel("Share link")).toHaveValue(
    new RegExp(
      `^http://s-${session.id}[.]localhost:[0-9]+/__auth[?]token=[a-f0-9]{64}$`,
    ),
  );
  const share = await page.getByLabel("Share link").inputValue();
  await page.getByLabel("Preview actions", { exact: true }).press("Escape");
  // The tab arrives at the session's own address already admitted, and the
  // application learns from the workbench that this is its owner.
  const popup = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open in tab" }).click();
  const tab = await popup;
  await expect(
    tab.getByRole("heading", { name: "Interactive preview" }),
  ).toBeVisible();
  expect(new URL(tab.url()).hostname).toBe(`s-${session.id}.localhost`);
  await expect(tab.locator("#socket")).toHaveText(
    "Preview WebSocket connected",
  );
  await tab.goto(new URL("/whoami", tab.url()).href);
  await expect(tab.locator("body")).toHaveText("owner");
  await tab.close();
  // A visitor with the share link gets in, without the owner's identity;
  // without it, a browser is sent to the workbench, which turns it away.
  const visitor = await browser.newContext();
  const guest = await visitor.newPage();
  await guest.goto(share);
  await expect(
    guest.getByRole("heading", { name: "Interactive preview" }),
  ).toBeVisible();
  await guest.goto(new URL("/whoami", guest.url()).href);
  await expect(guest.locator("body")).toHaveText("visitor");
  await visitor.close();
  const stranger = await browser.newContext();
  const outsider = await stranger.newPage();
  await outsider.goto(new URL("/", share).href);
  expect(new URL(outsider.url()).origin).toBe(new URL(baseURL!).origin);
  await expect(outsider.locator("body")).toContainText("Sign in");
  await stranger.close();
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByText("Project data", { exact: true }).click();
  await expect(
    page.getByText(/start with empty data volumes and run the seed command/),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Save as project data", exact: true })
    .click();
  await expect(page.getByText(/from this session\./)).toBeVisible();
  await page
    .getByRole("button", { name: "Reset to project data", exact: true })
    .click();
  await expect
    .poll(async () => (await request.get("/api/test/data-resets")).json())
    .toContain(session.id);
});
test("a project without a preview shows its results instead, reports resource use and can be re-tuned", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Command-line tool" },
    })
  ).json();
  expect(project.tuned).toBeUndefined();
  await request.patch(`/api/projects/${project.id}`, {
    headers,
    data: {
      definition: {
        ...project.definition,
        setup: "npm ci",
        start: "",
        test: "npm test",
        testOnTurn: true,
        ports: [],
      },
    },
  });
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Add a --json flag",
        requestId: "cli-session",
      },
    })
  ).json();
  const diagnostics = await (
    await request.get(`/api/sessions/${session.id}/diagnostics`)
  ).json();
  await page.route(`**/api/sessions/${session.id}/diagnostics`, (route) =>
    route.fulfill({
      json: {
        ...diagnostics,
        worker: {
          ...diagnostics.worker,
          resources: {
            checkedAt: new Date().toISOString(),
            host: {
              cpus: 8,
              load: [0.5, 0.4, 0.3],
              memoryTotalBytes: 16 * 1024 ** 3,
              memoryAvailableBytes: 9 * 1024 ** 3,
            },
            sessions: [
              {
                sessionId: session.id,
                cpuPercent: 12.5,
                memoryBytes: 512 * 1024 ** 2,
                containers: [
                  {
                    role: "runtime",
                    cpuPercent: 12.5,
                    memoryBytes: 512 * 1024 ** 2,
                    memoryLimitBytes: 2 * 1024 ** 3,
                  },
                ],
              },
            ],
          },
        },
      },
    }),
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  // Nothing to preview: results open in Artifacts.
  await expect(
    page.getByRole("tab", { name: "Artifacts", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  await expect(
    page.getByText("No preview for this project.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Configure start command" }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Open terminal", exact: true })
    .click();
  await expect(
    page.getByRole("tab", { name: "Terminal", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByText("Resource use", { exact: true }).click();
  await expect(
    page.getByText("This session: 12.5% CPU · 512 MB memory."),
  ).toBeVisible();
  await expect(page.getByRole("cell", { name: "runtime" })).toBeVisible();
  await expect(page.getByText(/Host: 8 CPUs/)).toBeVisible();
  // The owner's edit settled the definition; Re-tune hands it back.
  await page.getByRole("button", { name: "Project settings" }).click();
  await page.getByText("Environment definition", { exact: true }).click();
  await expect(page.getByText(/^Edited by you/)).toBeVisible();
  await page
    .getByRole("button", { name: "Re-tune environment", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await (await request.get("/api/state")).json()).projects.find(
          (p: { id: string }) => p.id === project.id,
        ).tuned,
    )
    .toBeUndefined();
  await expect(
    page.getByText("Not tuned yet: the next Build turn tunes it."),
  ).toBeVisible();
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
      .getByText("Preview", { exact: true })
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
  // The local launcher has no Update now button, so only the header can say it.
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const { host: _host, ...state } = await response.json();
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
  await reply(60);
  await page.goto("/");
  await page
    .getByRole("button", { name: "Scroll browser journey", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Paragraph 60", { exact: true }),
  ).toBeVisible();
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
  await page.waitForTimeout(300);
  expect(await conversation.evaluate((el) => el.scrollTop)).toBe(reading);
  // At the bottom, new content keeps the latest reply in view.
  await conversation.evaluate((el) => (el.scrollTop = el.scrollHeight));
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
  await page.waitForTimeout(300);
  expect(await conversation.evaluate((el) => el.scrollTop)).toBe(mobileReading);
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

test("a starting or failed preview keeps the session usable and opens when readiness arrives", async ({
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
        prompt: "Independent preview readiness",
        requestId: "preview-readiness",
      },
    })
  ).json();
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  // Preparing runs in the background; the view is taken once it is ready.
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .environment.status,
    )
    .toBe("ready");
  const view = await (await request.get(`/api/sessions/${session.id}`)).json();
  let preview = {
    status: "starting",
    attempt: "browser-preview",
    error: undefined as string | undefined,
  };
  await page.route(`**/api/sessions/${session.id}`, (route) =>
    route.fulfill({
      json: {
        ...view,
        environment: {
          ...view.environment,
          preview,
          startup: {
            startedAt: new Date().toISOString(),
            workspaceMs: 10,
            steps: [{ name: "Running setup", elapsedMs: 2 }],
          },
        },
      },
    }),
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  await expect(
    page.getByText("Your preview is starting.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("You can keep working while the application starts."),
  ).toBeVisible();
  await expect(
    page.locator('iframe[title="Live application preview"]'),
  ).toHaveCount(0);
  const input = page.getByLabel("Message", { exact: true });
  await input.fill("Continue implementing while the preview starts");
  preview = { ...preview, status: "ready" };
  await request.post("/api/test/lease", {
    headers,
    data: { sessionId: session.id },
  });
  await expect(
    page.locator('iframe[title="Live application preview"]'),
  ).toBeVisible();
  await expect(input).toHaveValue(
    "Continue implementing while the preview starts",
  );
  preview = {
    ...preview,
    status: "failed",
    error: "Preview process exited before port 5173 opened.",
  };
  // The worker's preview report announces the change for the session.
  await request.post("/api/test/session-event", {
    headers,
    data: { sessionId: session.id, type: "environment.preview.updated" },
  });
  await expect(page.getByText(preview.error!, { exact: true })).toBeVisible();
  await expect(
    page.locator('iframe[title="Live application preview"]'),
  ).toHaveCount(0);
  await expect(input).toHaveValue(
    "Continue implementing while the preview starts",
  );
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByText("Startup timings", { exact: true }).click();
  await expect(
    page.getByRole("cell", { name: "Running setup", exact: true }),
  ).toBeVisible();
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

test("a failed load at startup or after an event is retried until it succeeds", async ({
  page,
  request,
  baseURL,
}) => {
  const state = await (await request.get("/api/state")).json();
  const session = state.sessions[0];
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  // The first state the workbench answers with is a restarting proxy's.
  let failState = true;
  await page.route("**/api/state", (route) => {
    if (!failState) return route.continue();
    failState = false;
    return route.fulfill({ status: 502, body: "" });
  });
  await page.goto("/");
  await loaded(page);
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  // The banner the failed read put up goes once its retry succeeds.
  await expect(page.locator(".error-banner")).toHaveCount(0);
  // An event for the open session asks for its view, which fails once.
  const views: number[] = [];
  let failView = true;
  await page.route(`**/api/sessions/${session.id}`, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    views.push(failView ? 502 : 200);
    if (!failView) return route.continue();
    failView = false;
    return route.fulfill({ status: 502, body: "" });
  });
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: session.id, type: "session.updated" },
  });
  await expect.poll(() => views).toEqual([502, 200]);
});

test("an open session reloads nothing while its event stream stays quiet", async ({
  page,
  request,
}) => {
  const state = await (await request.get("/api/state")).json();
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    state.sessions[0].id,
  );
  await page.clock.install();
  await page.goto("/");
  await expect(page.getByLabel("Message", { exact: true })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const reloads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (
      r.method() === "GET" &&
      (path === "/api/state" || /^\/api\/sessions\/[^/]+$/.test(path))
    )
      reloads.push(path);
  });
  // The old fallback reloaded the state and the open view every 20 seconds.
  await page.clock.fastForward("00:40");
  await page.waitForTimeout(500);
  expect(reloads).toEqual([]);
});

test("a phone loads a ready preview only while its Preview tab shows", async ({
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
        prompt: "Phone preview on demand",
        requestId: "phone-preview",
      },
    })
  ).json();
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .environment.status,
    )
    .toBe("ready");
  let addresses = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/${session.id}/preview`))
      addresses++;
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  const tabs = page.locator(".mobile-tabs"),
    frame = page.locator('iframe[title="Live application preview"]'),
    message = page.getByLabel("Message", { exact: true });
  // Portrait and landscape phones both show the session as tabs.
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 812, height: 375 },
  ]) {
    addresses = 0;
    await page.setViewportSize(viewport);
    await page.goto("/");
    await expect(message).toBeVisible();
    await tabs.getByRole("tab", { name: "Preview", exact: true }).click();
    await expect(frame).toBeVisible();
    expect(addresses).toBe(1);
    // Back on the conversation, the remembered Preview panel stops loading.
    await tabs.getByRole("tab", { name: "Conversation" }).click();
    await expect(frame).toHaveCount(0);
    await page.reload();
    await expect(message).toBeVisible();
    await expect(frame).toHaveCount(0);
    expect(addresses).toBe(1);
    await tabs.getByRole("tab", { name: "Preview", exact: true }).click();
    await expect(frame).toBeVisible();
    expect(addresses).toBe(2);
    await tabs.getByRole("tab", { name: "Conversation" }).click();
  }
  // An address that arrives after the owner went back to the conversation
  // shows nothing there.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let delayed = true;
  await page.route(`**/api/sessions/${session.id}/preview`, async (route) => {
    if (!delayed) return route.continue();
    delayed = false;
    await held;
    await route.continue();
  });
  await tabs.getByRole("tab", { name: "Preview", exact: true }).click();
  await expect.poll(() => addresses).toBe(3);
  await tabs.getByRole("tab", { name: "Conversation" }).click();
  release();
  await page.waitForResponse(`**/api/sessions/${session.id}/preview`);
  await page.waitForTimeout(200);
  await expect(frame).toHaveCount(0);
});

test("a failed preview reload keeps the page shown and says why", async ({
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
        prompt: "Preview reload fails",
        requestId: "preview-reload-fails",
      },
    })
  ).json();
  await request.post(`/api/sessions/${session.id}/environment/prepare`, {
    headers,
  });
  await expect
    .poll(
      async () =>
        (await (await request.get(`/api/sessions/${session.id}`)).json())
          .environment.status,
    )
    .toBe("ready");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  await page.getByRole("tab", { name: "Preview", exact: true }).click();
  const frame = page.locator('iframe[title="Live application preview"]');
  await expect(frame).toBeVisible();
  const shown = await frame.getAttribute("src");
  // The page keeps what it holds, here a mark set inside it.
  const handle = await frame.elementHandle();
  await handle!.evaluate((node: HTMLIFrameElement) =>
    node.setAttribute("data-kept", "yes"),
  );
  let fail = true;
  await page.route(`**/api/sessions/${session.id}/preview`, (route) => {
    if (!fail) return route.continue();
    fail = false;
    return route.fulfill({ status: 502, body: "" });
  });
  await page.getByRole("button", { name: "Reload preview" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not reload the preview",
  );
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute("src", shown!);
  await expect(frame).toHaveAttribute("data-kept", "yes");
  // Reloading again replaces it and clears the error.
  await page.getByRole("button", { name: "Reload preview" }).click();
  await expect(frame).not.toHaveAttribute("src", shown!);
  await expect(page.getByText("Could not reload the preview")).toHaveCount(0);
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
test("the pinned Workspace starts sessions, answers launcher questions about the viewed session, and its actions open, undo and apply", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const worker = { Authorization: "Bearer browser-worker" };
  const orchard = await (
    await request.post("/api/projects", { headers, data: { name: "Orchard" } })
  ).json();
  await request.post("/api/sessions", {
    headers,
    data: {
      projectId: orchard.id,
      prompt: "Plan the apple rows",
      requestId: "orchard-rows",
    },
  });
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Projects and sessions" });
  await expect(nav.locator(".project-group").first()).toContainText(
    "Workspace",
  );
  // The Workspace has no repository, environment or archive.
  await nav
    .getByTitle("Workspace: sessions that see and act on every project")
    .click();
  await expect(
    page.getByRole("heading", { name: "Workspace", level: 1 }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("tabpanel");
  await expect(settings.getByLabel("Workspace instructions")).toBeVisible();
  await expect(settings.getByLabel("GitHub repository")).toHaveCount(0);
  await expect(
    settings.getByText("Environment definition", { exact: true }),
  ).toHaveCount(0);
  await expect(
    settings.getByRole("button", { name: "Archive project" }),
  ).toHaveCount(0);
  const dialog = page.getByRole("dialog");
  // New work starts in the project used last: here, the latest session's.
  await page
    .getByRole("button", { name: "Search or start", exact: true })
    .click();
  const target = dialog.getByLabel("Project", { exact: true });
  await expect(target.locator("option:checked")).toHaveText("Orchard");
  // "@" picks another project.
  const box = dialog.getByRole("combobox", { name: LAUNCHER, exact: true });
  await box.fill("@work");
  await expect(
    dialog.getByRole("option", { name: /Start in Workspace/ }),
  ).toHaveAttribute("aria-selected", "true");
  await box.press("Enter");
  await expect(target.locator("option:checked")).toHaveText("Workspace");
  await expect(box).toHaveValue("");
  await expect(box).toBeFocused();
  await page.keyboard.press("Escape");
  // The launcher asks the Workspace about the session being viewed.
  await nav.getByRole("button", { name: "Plan the apple rows" }).click();
  await expect(
    page.getByRole("heading", { name: "Plan the apple rows", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Control+e");
  await box.fill("Why is this preview blank?");
  await expect(
    dialog.getByRole("option", {
      name: /Start in Orchard: Why is this preview blank\?/,
    }),
  ).toHaveAttribute("aria-selected", "true");
  const ask = dialog.getByRole("option", {
    name: /Start in Workspace: Why is this preview blank\?/,
  });
  await box.press("ArrowDown");
  await expect(ask).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Why is this preview blank?" }),
  ).toBeVisible();
  await expect(page.locator(".session-heading .breadcrumb")).toHaveText(
    "Workspace",
  );
  const question = page
    .getByRole("article")
    .filter({ hasText: "Why is this preview blank?" });
  await expect(
    question.getByRole("button", {
      name: "while viewing “Plan the apple rows”",
    }),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: "Preview" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Artifacts" })).toBeVisible();
  // The agent acts through the workspace tools.
  const state = await (await request.get("/api/state")).json();
  const ws = state.sessions.find(
    (s: any) => s.title === "Why is this preview blank?",
  );
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: ws.id },
    })
  ).json();
  const act = async (action: string, input: object) =>
    (
      await request.post(`/api/worker/executions/${execution.id}/workspace`, {
        headers: worker,
        data: { leaseToken: execution.leaseToken, action, input },
      })
    ).json();
  const started = await act("create_session", {
    projectId: orchard.id,
    prompt: "Sketch a watering schedule",
    mode: "plan",
  });
  expect(started.sessionId).toBeTruthy();
  await act("update_project", {
    projectId: orchard.id,
    instructions: "Water at dawn",
  });
  expect(
    (await (await request.get("/api/state")).json()).projects.find(
      (p: any) => p.id === orchard.id,
    ).instructions,
  ).toBe("");
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Proposed update project/ })
    .click();
  await expect(
    page.getByText("Water at dawn", { exact: false }).last(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Applied." }),
  ).toBeVisible();
  await request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
    headers: worker,
    data: {
      leaseToken: execution.leaseToken,
      progress: "Answering",
      reply: "The preview has no start command. I set up a watering session.",
    },
  });
  await request.post(`/api/worker/executions/${execution.id}/evidence`, {
    headers: worker,
    data: {
      leaseToken: execution.leaseToken,
      artifact: {
        action: "create",
        requestId: "allow-orchard-engine",
        kind: "document",
        name: "Allow Docker in Orchard",
        mime: "application/vnd.workbench.action+json",
        content: JSON.stringify({
          format: "workbench-action/2",
          action: "allow_container_engine",
          input: { projectId: orchard.id, allow: true },
          reason: "Its tests start containers.",
        }),
      },
    },
  });
  const actions = page.getByRole("list", { name: "Workspace actions" });
  await expect(
    actions.getByText(
      "Started session “Sketch a watering schedule” in Orchard",
    ),
  ).toBeVisible();
  await actions
    .getByRole("button", {
      name: "Undo: Updated instructions of project Orchard",
    })
    .click();
  await expect(actions.getByText("Undone")).toBeVisible();
  expect(
    (await (await request.get("/api/state")).json()).projects.find(
      (p: any) => p.id === orchard.id,
    ).instructions,
  ).toBe("");
  // Owner-only changes arrive as proposals the owner applies.
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Allow Docker in Orchard/ })
    .click();
  await expect(
    page.getByText("Allow a container engine in Orchard’s sessions"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Applied." }),
  ).toBeVisible();
  expect(
    (await (await request.get("/api/state")).json()).projects.find(
      (p: any) => p.id === orchard.id,
    ).allowContainerEngine,
  ).toBe(true);
  // The proposal stays applied after a reload.
  await page.reload();
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Allow Docker in Orchard/ })
    .click();
  await expect(
    page.getByRole("status").filter({ hasText: "Applied." }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toHaveCount(0);
  // A session the Workspace started links back to it.
  await actions
    .getByRole("button", {
      name: "Open the session of: Started session “Sketch a watering schedule” in Orchard",
    })
    .click();
  await expect(
    page.getByRole("heading", { name: "Sketch a watering schedule" }),
  ).toBeVisible();
  const sent = page
    .getByRole("article")
    .filter({ hasText: "Sketch a watering schedule" });
  await expect(sent.locator(".message-label")).toContainText("Workspace");
  await sent
    .getByRole("button", { name: "from “Why is this preview blank?”" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Why is this preview blank?" }),
  ).toBeVisible();
  await request.post(`/api/worker/executions/${execution.id}/complete`, {
    headers: worker,
    data: {
      leaseToken: execution.leaseToken,
      status: "succeeded",
      output: "The preview has no start command. I set up a watering session.",
    },
  });
});
test("turn notifications fire only for sessions the owner is not looking at", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  // Every tab of the browser gets the same stand-in, which keeps a grant.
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
    name: "Notify when a turn finishes, asks a question or stops",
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
  await page.waitForTimeout(500);
  expect(await finished()).toHaveLength(2);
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
      name: "Notify when a turn finishes, asks a question or stops",
    }),
  ).toBeDisabled();
  await expect(
    page.getByText("They need HTTPS or localhost", { exact: false }),
  ).toBeVisible();
});

test("an owner's environment save reaches the project only when it passes, and can be saved anyway flagged", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Validated environment" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Tune the environment",
        requestId: "validated-environment",
      },
    })
  ).json();
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    session.id,
  );
  await page.goto("/");
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  await page.getByText("Session environment", { exact: true }).click();
  const field = page.getByRole("textbox", {
    name: "Environment definition",
    exact: true,
  });
  const save = async (test: string) => {
    const definition = JSON.parse(await field.inputValue());
    await field.fill(JSON.stringify({ ...definition, test }, null, 2));
    await page.getByRole("button", { name: "Save and prepare" }).click();
  };
  const projectState = async () =>
    (await (await request.get("/api/state")).json()).projects.find(
      (p: { id: string }) => p.id === project.id,
    );

  await save("go test ./... # fail");
  await expect(
    page.getByText(/Not saved to the project: test failed \(exit code 1\)/),
  ).toBeVisible();
  await page.getByText("Failure output", { exact: true }).click();
  await expect(
    page.locator("pre").filter({ hasText: "FAIL garden.test" }),
  ).toBeVisible();
  // The session's agent is asked to fix it in a Build turn.
  await expect(
    page.getByText(/but its validation failed at test \(exit code 1\)/),
  ).toBeVisible();
  expect((await projectState()).definition.test).not.toContain("fail");

  await page.getByRole("button", { name: "Save anyway (flagged)" }).click();
  await expect(
    page.getByText(/Saved as the project default, flagged/),
  ).toBeVisible();
  const flagged = await projectState();
  expect(flagged.definition.test).toBe("go test ./... # fail");
  expect(flagged.tuned.validation.status).toBe("flagged");

  await save("go test ./...");
  await expect(
    page.getByText(
      "Saved as the project default: setup, start and the test command passed.",
    ),
  ).toBeVisible();
  const passed = await projectState();
  expect(passed.definition.test).toBe("go test ./...");
  expect(passed.tuned.validation.status).toBe("passed");
  await page.getByRole("button", { name: "Project settings" }).click();
  await page.getByText("Environment definition", { exact: true }).click();
  await expect(
    page.getByText(
      /Edited by you .*Setup, start and the test command passed\./,
    ),
  ).toBeVisible();
});

test("new repository project creation supports private and public repositories", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  await connectRepositoryAccount(request, baseURL!);
  try {
    for (const visibility of ["private", "public"]) {
      await page.goto("/");
      // A reload keeps the page of the project created last; the overview
      // adds another.
      await page
        .getByRole("button", { name: "Workbench", exact: true })
        .click();
      await page
        .getByRole("button", { name: /^(Add|Create) project$/ })
        .first()
        .click();
      const dialog = page.getByRole("dialog");
      await dialog
        .getByLabel("Name", { exact: true })
        .fill(`New ${visibility} app`);
      await dialog.getByLabel("Repository source").selectOption("new");
      await expect(
        dialog.getByLabel("Repository name", { exact: true }),
      ).toHaveValue(`New-${visibility}-app`);
      await expect(
        dialog.getByLabel("Visibility", { exact: true }),
      ).toHaveValue("private");
      await dialog
        .getByLabel("Visibility", { exact: true })
        .selectOption(visibility);
      await dialog
        .getByLabel("Repository description (optional)", { exact: true })
        .fill("Created together with my project");
      await expect(dialog).toContainText(`fixture-owner/New-${visibility}-app`);
      await dialog
        .getByRole("button", {
          name: "Create project and repository",
          exact: true,
        })
        .click();
      await expect(dialog).toHaveCount(0);
      // The project opens on its page once its repository is ready.
      await expect(page.locator(".project-page-title")).toContainText(
        `fixture-owner/New-${visibility}-app`,
      );
      await expect(
        page.getByRole("button", { name: "Start a session" }),
      ).toBeEnabled();
      const state = await (await request.get("/api/state")).json();
      const project = state.projects.find(
        (p: any) => p.name === `New ${visibility} app`,
      );
      expect(project.repositoryCreation.status).toBe("succeeded");
      expect(project.repositoryCreation.private).toBe(visibility === "private");
      expect(project.repositoryCreation.description).toBe(
        "Created together with my project",
      );
      expect(
        state.sessions.filter((s: any) => s.projectId === project.id),
      ).toHaveLength(0);
    }
  } finally {
    await request.delete("/api/github/connect", { headers });
  }
});

test("new repository errors retain fields and retry the same project after reopening", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  await connectRepositoryAccount(request, baseURL!);
  try {
    await page.goto("/");
    await page
      .getByRole("button", { name: /^(Add|Create) project$/ })
      .first()
      .click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByLabel("Name", { exact: true })
      .fill("Permission recovery");
    await dialog.getByLabel("Repository source").selectOption("new");
    await dialog
      .getByLabel("Repository name", { exact: true })
      .fill("denied-repository");
    await dialog
      .getByLabel("Repository description (optional)", { exact: true })
      .fill("Retain this description");
    await dialog
      .getByRole("button", {
        name: "Create project and repository",
        exact: true,
      })
      .click();
    await expect(dialog.getByRole("alert")).toContainText("HTTP 403");
    await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(
      "Permission recovery",
    );
    await expect(
      dialog.getByLabel("Repository description (optional)", { exact: true }),
    ).toHaveValue("Retain this description");
    const before = (
      await (await request.get("/api/state")).json()
    ).projects.find((p: any) => p.name === "Permission recovery");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.reload();
    await page
      .getByRole("button", { name: "Open Permission recovery", exact: true })
      .click();
    await expect(page.locator(".project-page-title")).toContainText(
      "Repository setup needs attention",
    );
    await expect(
      page.getByRole("button", { name: "Start a session" }),
    ).toBeDisabled();
    await page.getByRole("tab", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("tabpanel");
    await expect(settings.getByRole("alert")).toContainText("HTTP 403");
    await settings
      .getByLabel("Repository name", { exact: true })
      .fill("recovered-repository");
    await settings
      .getByRole("button", { name: "Retry repository setup", exact: true })
      .click();
    await expect(page.locator(".project-page-title")).toContainText(
      "fixture-owner/recovered-repository",
    );
    await expect(
      settings.getByLabel("Repository name", { exact: true }),
    ).toHaveCount(0);
    const state = await (await request.get("/api/state")).json();
    const matching = state.projects.filter(
      (p: any) => p.name === "Permission recovery",
    );
    expect(matching).toHaveLength(1);
    expect(matching[0].id).toBe(before.id);
    expect(matching[0].sources[0].name).toBe(
      "fixture-owner/recovered-repository",
    );
  } finally {
    await request.delete("/api/github/connect", { headers });
  }
});

test("new repository lost responses require explicit attachment", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  await connectRepositoryAccount(request, baseURL!);
  try {
    await page.goto("/");
    await page
      .getByRole("button", { name: /^(Add|Create) project$/ })
      .first()
      .click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByLabel("Name", { exact: true })
      .fill("Lost response recovery");
    await dialog.getByLabel("Repository source").selectOption("new");
    await dialog
      .getByLabel("Repository name", { exact: true })
      .fill("lost-response");
    await dialog
      .getByRole("button", {
        name: "Create project and repository",
        exact: true,
      })
      .click();
    await expect(
      dialog.getByRole("button", { name: "Use this repository", exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByLabel("Repository name", { exact: true }),
    ).toBeDisabled();
    await expect(
      dialog.getByRole("link", { name: "Open repository on GitHub" }),
    ).toHaveAttribute("href", "https://github.com/fixture-owner/lost-response");
    await dialog
      .getByRole("button", { name: "Use this repository", exact: true })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".project-page-title")).toContainText(
      "fixture-owner/lost-response",
    );
  } finally {
    await request.delete("/api/github/connect", { headers });
  }
});

test("new repository choice explains disconnection and supports continuing without a repository", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("button", { name: /^(Add|Create) project$/ })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByLabel("Name", { exact: true })
    .fill("Repository free project");
  await dialog.getByLabel("Repository source").selectOption("new");
  await expect(dialog).toContainText(
    "Connect GitHub in Settings before creating a repository.",
  );
  await expect(
    dialog.getByRole("button", { name: "Create project and repository" }),
  ).toBeDisabled();
  await dialog.getByLabel("Repository source").selectOption("none");
  await dialog
    .getByRole("button", { name: "Save project", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".project-page-title")).toContainText(
    "No repository connected",
  );
});
test("a project's page lists active and archived sessions, saves settings and is a place in history", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Project page" },
    })
  ).json();
  for (const prompt of ["Keep this going", "Put this away"])
    await request.post("/api/sessions", {
      headers,
      data: { projectId: project.id, prompt, requestId: prompt },
    });
  await page.goto("/");
  // The overview's card sums the project up and opens its page.
  const card = page.locator(".project-card", { hasText: "Project page" });
  await expect(card).toContainText("2 active sessions");
  await card.getByRole("button", { name: "Open Project page" }).click();
  const heading = page.getByRole("heading", { name: "Project page", level: 1 });
  await expect(heading).toBeVisible();
  await expect(page).toHaveTitle("Project page · Workbench");
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  await expect(tab("Sessions")).toHaveAttribute("aria-selected", "true");

  // Archived sessions are listed apart, and restored from there.
  const active = page.getByRole("list", { name: "Active sessions" });
  await expect(active.getByRole("listitem")).toHaveCount(2);
  await active.getByRole("button", { name: "Archive Put this away" }).click();
  await expect(active.getByRole("listitem")).toHaveCount(1);
  // Both lists are at hand: switching, or coming back to the page, shows
  // them at once while the server is slow to answer.
  const slow = "**/api/projects/*/sessions?*";
  await page.route(slow, async (route) => {
    await new Promise((done) => setTimeout(done, 3000));
    await route.continue().catch(() => {});
  });
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  const archived = page.getByRole("list", { name: "Archived sessions" });
  await expect(archived.getByRole("listitem")).toHaveCount(1, {
    timeout: 1000,
  });
  await tab("Settings").click();
  await tab("Sessions").click();
  await page.getByRole("button", { name: "Active", exact: true }).click();
  await expect(active.getByRole("listitem")).toHaveCount(1, {
    timeout: 1000,
  });
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  await page.unroute(slow);
  await expect(archived).toContainText("Put this away");
  await archived.getByRole("button", { name: "Restore Put this away" }).click();
  await expect(page.getByText("No archived sessions.")).toBeVisible();
  await page.getByRole("button", { name: "Active", exact: true }).click();
  await expect(active.getByRole("listitem")).toHaveCount(2);

  // Settings save explicitly, and edits survive a look at another section.
  await tab("Settings").click();
  const settings = page.getByRole("tabpanel");
  const save = settings.getByRole("button", { name: "Save project" });
  await expect(save).toBeDisabled();
  await settings.getByText("Instructions and documents").click();
  const instructions = settings.getByLabel("Project instructions");
  await instructions.fill("Prefer small steps.");
  await expect(settings.getByText("Unsaved changes")).toBeVisible();
  await tab("Diagnostics").click();
  await expect(page.getByRole("tabpanel").locator("pre")).toContainText(
    project.id,
  );
  await tab("Settings").click();
  await expect(instructions).toHaveValue("Prefer small steps.");
  await save.click();
  await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  await expect
    .poll(
      async () =>
        (await (await request.get("/api/state")).json()).projects.find(
          (p: { id: string }) => p.id === project.id,
        ).instructions,
    )
    .toBe("Prefer small steps.");

  // A session opened from the page goes Back to the page, as does a reload.
  await tab("Sessions").click();
  await active
    .getByRole("button", { name: "Keep this going", exact: true })
    .click();
  await expect(page.locator(".session-header h1")).toHaveText(
    "Keep this going",
  );
  await page.goBack();
  await expect(heading).toBeVisible();
  await expect(tab("Sessions")).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await expect(heading).toBeVisible();
  // The session's own Project settings opens the page on its settings.
  await page.goForward();
  await expect(page.locator(".session-header h1")).toHaveText(
    "Keep this going",
  );
  await page.getByRole("button", { name: "Project settings" }).click();
  await expect(tab("Settings")).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Workbench", exact: true }).click();
  await expect(card).toBeVisible();
  await page.goBack();
  await expect(tab("Settings")).toHaveAttribute("aria-selected", "true");
});
test("a project's Delivery settings choose review before merging and automatic merges", async ({
  baseURL,
  page,
  request,
}) => {
  const project = await (
    await request.post("/api/projects", {
      headers: { origin: baseURL! },
      data: { name: "Delivery options" },
    })
  ).json();
  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Delivery options" })
    .getByRole("button", { name: "Open Delivery options" })
    .click();
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("tabpanel");
  await settings.getByText("Delivery", { exact: true }).click();
  const review = settings.getByLabel("Review before merging to main");
  const automatic = settings.getByLabel("Merge to main automatically");
  // A project that never chose reviews, and waits for the Merge button.
  await expect(review).toBeChecked();
  await expect(automatic).not.toBeChecked();
  await review.uncheck();
  await automatic.check();
  await settings.getByRole("button", { name: "Save project" }).click();
  await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
  const saved = async () =>
    (await (await request.get("/api/state")).json()).projects.find(
      (p: { id: string }) => p.id === project.id,
    );
  await expect
    .poll(async () => {
      const p = await saved();
      return [p.reviewBeforeMerge, p.autoMerge];
    })
    .toEqual([false, true]);
  await page.reload();
  await page.getByText("Delivery", { exact: true }).click();
  await expect(
    page.getByLabel("Review before merging to main"),
  ).not.toBeChecked();
  await expect(page.getByLabel("Merge to main automatically")).toBeChecked();
  // A form left open with other edits never reverts settings saved since.
  await page.getByLabel("Name", { exact: true }).fill("Delivery options 2");
  await request.patch(`/api/projects/${project.id}`, {
    headers: { origin: baseURL! },
    data: { reviewBeforeMerge: true, autoMerge: false },
  });
  await page.getByRole("button", { name: "Save project" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const after = await saved();
  expect([after.name, after.reviewBeforeMerge, after.autoMerge]).toEqual([
    "Delivery options 2",
    true,
    false,
  ]);
  await expect(page.getByLabel("Review before merging to main")).toBeChecked();
  await expect(
    page.getByLabel("Merge to main automatically"),
  ).not.toBeChecked();
});
test("a running turn streams into its open session without reloading views, and other sessions' progress reloads nothing", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const start = async (prompt: string) => {
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: { projectId: state.projects[0].id, prompt, requestId: prompt },
      })
    ).json();
    const execution = await (
      await request.post("/api/test/lease", {
        headers,
        data: { sessionId: session.id },
      })
    ).json();
    const reply = (text: string) =>
      request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
        headers: { Authorization: "Bearer browser-worker" },
        data: {
          leaseToken: execution.leaseToken,
          progress: "Writing",
          reply: text,
        },
      });
    return { session, reply };
  };
  const open = await start("Live streaming journey"),
    other = await start("Live streaming elsewhere");
  await open.reply("First words");
  await page.goto("/");
  await page
    .getByRole("button", { name: "Live streaming journey", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("First words")).toBeVisible();
  const loads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (/^\/api\/(state|sessions\/[^/]+(\/live)?)$/.test(path))
      loads.push(path);
  });
  await open.reply("First words, then more");
  await expect(conversation.getByText("First words, then more")).toBeVisible();
  await open.reply("First words, then more, and the end");
  await expect(
    conversation.getByText("First words, then more, and the end"),
  ).toBeVisible();
  // A replaced reply shows the new text, never the earlier one plus a tail.
  await open.reply("Checking files.");
  await expect(
    conversation.getByText("Checking files.", { exact: true }),
  ).toBeVisible();
  await open.reply("Inspecting files and the results.");
  await expect(
    conversation.getByText("Inspecting files and the results.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(conversation.getByText(/Checking files/)).toHaveCount(0);
  await other.reply("Progress the open session does not show");
  await page.waitForTimeout(300);
  expect(loads.length).toBeGreaterThan(0);
  expect(loads).toEqual(
    loads.map(() => `/api/sessions/${open.session.id}/live`),
  );
});
/** Starts a running turn in a new session; `reply` streams its text as the worker does. */
async function runningTurn(
  request: APIRequestContext,
  baseURL: string,
  prompt: string,
) {
  const headers = { origin: baseURL };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: { projectId: state.projects[0].id, prompt, requestId: prompt },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const reply = (text: string) =>
    request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: execution.leaseToken,
        progress: "Writing",
        reply: text,
      },
    });
  return { session, execution, reply };
}
test("progress whose read failed is read again before a long quiet tool call", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Progress read retried");
  await turn.reply("Starting");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Starting", { exact: true }),
  ).toBeVisible();
  let failures = 1;
  await page.route(`**/api/sessions/${turn.session.id}/live**`, (route) =>
    failures-- > 0
      ? route.fulfill({ status: 502, body: "" })
      : route.continue(),
  );
  // The last progress before the turn goes quiet.
  await turn.reply("Starting, then running the test suite");
  await expect(
    conversation.getByText("Starting, then running the test suite"),
  ).toBeVisible();
  expect(failures).toBe(-1);
});
test("a full view taken before streamed progress never replaces the newer reply", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Late full view");
  await turn.reply("Early text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Early text", { exact: true }),
  ).toBeVisible();
  // The next full view is read now but answers only after newer progress.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let taken!: () => void;
  const reading = new Promise<void>((done) => (taken = done));
  let hold = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !hold) return route.continue();
    hold = false;
    const response = await route.fetch();
    taken();
    await held;
    await route.fulfill({ response });
  });
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await reading;
  await turn.reply("Early text, and the newer part");
  await expect(
    conversation.getByText("Early text, and the newer part"),
  ).toBeVisible();
  release();
  await page.waitForResponse(
    (r) => new URL(r.url()).pathname === `/api/sessions/${turn.session.id}`,
  );
  await page.waitForTimeout(300);
  await expect(
    conversation.getByText("Early text, and the newer part"),
  ).toBeVisible();
});
test("progress saved between the opening view and state reaches the conversation", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Startup interleaving");
  await turn.reply("Opening words");
  // The views are read first; the reply grows before the state is read.
  let changed!: () => void;
  const saved = new Promise<void>((done) => (changed = done));
  let early = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !early) return route.continue();
    const response = await route.fetch();
    if (early) {
      early = false;
      await turn.reply("Opening words, and what followed");
      changed();
    }
    await route.fulfill({ response });
  });
  await page.route("**/api/state", async (route) => {
    await saved;
    await route.continue();
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Opening words, and what followed"),
  ).toBeVisible();
});
test("while the event stream cannot connect, the open conversation still catches up", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Stream outage");
  await turn.reply("Before the outage");
  await page.route("**/api/events**", (route) =>
    route.fulfill({ status: 503, body: "" }),
  );
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Before the outage", { exact: true }),
  ).toBeVisible();
  await turn.reply("Before the outage, and during it");
  await expect(
    conversation.getByText("Before the outage, and during it"),
  ).toBeVisible({ timeout: 15_000 });
});
test("opening a session whose first read fails retries it, and shows progress saved while it loaded", async ({
  baseURL,
  page,
  request,
}) => {
  const failing = await runningTurn(request, baseURL!, "First read fails");
  await failing.reply("Shown after a retry");
  const later = await runningTurn(request, baseURL!, "Progress while opening");
  await later.reply("Opening text");
  await page.goto("/");
  await loaded(page);
  const conversation = page.locator(".conversation-scroll");
  let failures = 1;
  await page.route(`**/api/sessions/${failing.session.id}`, (route) =>
    route.request().method() === "GET" && failures-- > 0
      ? route.fulfill({ status: 502, body: "" })
      : route.continue(),
  );
  await page
    .getByRole("button", { name: "First read fails", exact: true })
    .click();
  await expect(conversation.getByText("Shown after a retry")).toBeVisible();
  // The view is read, then the reply grows and its event arrives before the
  // view does.
  let early = true;
  await page.route(`**/api/sessions/${later.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !early) return route.continue();
    early = false;
    const response = await route.fetch();
    await later.reply("Opening text, and progress meanwhile");
    await page.waitForTimeout(300);
    await route.fulfill({ response });
  });
  await page
    .getByRole("button", { name: "Progress while opening", exact: true })
    .click();
  await expect(
    conversation.getByText("Opening text, and progress meanwhile"),
  ).toBeVisible();
});
test("opening a session whose first read is a server error retries it", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Server error opening");
  await turn.reply("Shown after the error");
  await page.goto("/");
  await loaded(page);
  let failures = 1;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) =>
    route.request().method() === "GET" && failures-- > 0
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Database is busy" }),
        })
      : route.continue(),
  );
  await page
    .getByRole("button", { name: "Server error opening", exact: true })
    .click();
  // No navigation and no event: the retry alone opens it, and the error
  // shown meanwhile goes.
  await expect(
    page.locator(".conversation-scroll").getByText("Shown after the error"),
  ).toBeVisible();
  await expect(page.getByText("Database is busy")).toHaveCount(0);
});
test("opening a session whose first reads are unreadable or empty 200 answers retries them", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Gateway page opening");
  await turn.reply("Shown after the gateway page");
  await page.goto("/");
  await loaded(page);
  // A gateway's page, then an empty body, both answered with 200.
  const answers = [
    { contentType: "text/html", body: "<html>Gateway</html>" },
    { contentType: "application/json", body: "" },
  ];
  let reads = 0;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const answer = answers[reads++];
    return answer
      ? route.fulfill({ status: 200, ...answer })
      : route.continue();
  });
  await page
    .getByRole("button", { name: "Gateway page opening", exact: true })
    .click();
  // The stream stays healthy and says nothing of this session: the retry
  // alone opens it, and the error shown meanwhile goes.
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Shown after the gateway page"),
  ).toBeVisible({ timeout: 10_000 });
  expect(reads).toBe(3);
  await expect(page.getByText(/unreadable answer/)).toHaveCount(0);
});
test("a turn completing while a hover prefetch loads still shows its final reply when opened", async ({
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
        prompt: "Completes during prefetch",
        requestId: "completes-during-prefetch",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const worker = { Authorization: "Bearer browser-worker" };
  await request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
    headers: worker,
    data: {
      leaseToken: execution.leaseToken,
      progress: "Writing",
      reply: "Still writing",
    },
  });
  await page.goto("/");
  await loaded(page);
  // The prefetch's snapshot is taken, then the turn completes before it
  // arrives and before the owner opens the session.
  let held = true;
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !held) return route.continue();
    held = false;
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${execution.id}/complete`, {
      headers: worker,
      data: {
        leaseToken: execution.leaseToken,
        status: "succeeded",
        output: "The final reply",
      },
    });
    await released;
    await route.fulfill({ response });
  });
  const link = page.getByRole("button", {
    name: "Completes during prefetch",
    exact: true,
  });
  await link.hover();
  await expect.poll(() => held).toBe(false);
  // The completion's event reaches the page while the prefetch still waits.
  await page.waitForTimeout(500);
  await link.click();
  release();
  await expect(
    page.locator(".conversation-scroll").getByText("The final reply"),
  ).toBeVisible();
});
test("progress saved before the first stream opens reaches the conversation after a failed startup state", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Startup partial failure");
  await turn.reply("Opening text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  // The view's snapshot is taken; then progress is saved, and the state
  // answers with a restarting proxy's 502 before the stream opens.
  let viewTaken!: () => void;
  const taken = new Promise<void>((done) => (viewTaken = done));
  let firstView = true,
    firstState = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !firstView)
      return route.continue();
    firstView = false;
    const response = await route.fetch();
    viewTaken();
    await route.fulfill({ response });
  });
  await page.route("**/api/state", async (route) => {
    if (!firstState) return route.continue();
    firstState = false;
    await taken;
    await turn.reply("Opening text, and progress before the stream");
    await route.fulfill({ status: 502, body: "" });
  });
  await page.goto("/");
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Opening text, and progress before the stream"),
  ).toBeVisible();
});
test("progress saved after a session opened during the startup read reaches its conversation", async ({
  baseURL,
  page,
  request,
}) => {
  const first = await runningTurn(request, baseURL!, "Startup first session");
  await first.reply("First text");
  const second = await runningTurn(request, baseURL!, "Startup second session");
  await second.reply("Second text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    first.session.id,
  );
  // The first session's startup view answers only after the owner opened
  // the second, whose progress is saved after its view's snapshot and
  // before the first event stream opens.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let holdFirst = true,
    holdSecond = true;
  await page.route(`**/api/sessions/${first.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdFirst)
      return route.continue();
    holdFirst = false;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.route(`**/api/sessions/${second.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdSecond)
      return route.continue();
    holdSecond = false;
    const response = await route.fetch();
    await second.reply("Second text, and progress before the stream");
    await route.fulfill({ response });
  });
  let streams = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/events") streams++;
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Startup second session", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Second text", { exact: true }),
  ).toBeVisible();
  expect(streams).toBe(0);
  release();
  await expect(
    conversation.getByText("Second text, and progress before the stream"),
  ).toBeVisible();
});
test("a session reached with Back from the overview during the startup read shows its completed turn", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Back during startup");
  await turn.reply("Before completion");
  await page.goto("/");
  await loaded(page);
  // History: the session, then the overview, which the reload opens on.
  await page.evaluate((id) => {
    history.replaceState({ place: { session: id } }, "");
    history.pushState({ place: {} }, "");
  }, turn.session.id);
  // The session's view is taken before its turn completes; the startup
  // state, held until then, is taken after.
  let viewed!: () => void;
  const answered = new Promise<void>((done) => (viewed = done));
  let holdState = true,
    holdView = true;
  await page.route("**/api/state", async (route) => {
    if (!holdState) return route.continue();
    holdState = false;
    await answered;
    await route.continue();
  });
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdView)
      return route.continue();
    holdView = false;
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: turn.execution.leaseToken,
        status: "succeeded",
        output: "Completed while the state loaded",
      },
    });
    await route.fulfill({ response });
    viewed();
  });
  await page.reload();
  await page.waitForFunction(() => history.state?.place);
  await page.goBack();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Completed while the state loaded"),
  ).toBeVisible();
});
test("a session opened again while the first stream waits for another's read shows its completed turn", async ({
  baseURL,
  page,
  request,
}) => {
  const start = await runningTurn(request, baseURL!, "Moves first");
  const middle = await runningTurn(request, baseURL!, "Moves middle");
  const last = await runningTurn(request, baseURL!, "Moves last");
  await last.reply("Before completion");
  await page.goto("/");
  await loaded(page);
  // History: last, middle, then the session the reload opens.
  await page.evaluate(
    (ids) => {
      history.replaceState({ place: { session: ids[0] } }, "");
      history.pushState({ place: { session: ids[1] } }, "");
      history.pushState({ place: { session: ids[2] } }, "");
      localStorage.setItem("selected-session", ids[2]);
    },
    [last.session.id, middle.session.id, start.session.id],
  );
  const signal = () => {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => (done = resolve));
    return { promise, done };
  };
  const state = signal(),
    middleAsked = signal(),
    middleHeld = signal(),
    lastTaken = signal(),
    lastHeld = signal();
  let holdState = true,
    holdMiddle = true,
    holdLast = true;
  await page.route("**/api/state", async (route) => {
    if (!holdState) return route.continue();
    holdState = false;
    await state.promise;
    await route.continue();
  });
  await page.route(`**/api/sessions/${middle.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdMiddle)
      return route.continue();
    holdMiddle = false;
    middleAsked.done();
    await middleHeld.promise;
    await route.continue();
  });
  // The last session's read is taken before its turn completes and answers
  // only after the first stream would have opened.
  await page.route(`**/api/sessions/${last.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdLast)
      return route.continue();
    holdLast = false;
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${last.execution.id}/complete`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: last.execution.leaseToken,
        status: "succeeded",
        output: "Completed between the snapshots",
      },
    });
    lastTaken.done();
    await lastHeld.promise;
    await route.fulfill({ response });
  });
  await page.reload();
  await page.waitForFunction(() => history.state?.place);
  await page.goBack();
  await middleAsked.promise;
  await page.goBack();
  await lastTaken.promise;
  // Back on the middle session, whose read the stream's start waits for.
  await page.goForward();
  state.done();
  await page.waitForResponse((r) => new URL(r.url()).pathname === "/api/state");
  await page.waitForTimeout(200);
  // Then on the last again, sharing its older read still in flight.
  await page.goBack();
  middleHeld.done();
  await page.waitForTimeout(300);
  lastHeld.done();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Completed between the snapshots"),
  ).toBeVisible();
});
test("a first stream from a restarted application reads the state again, and only then", async ({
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
        prompt: "Current title",
        requestId: "restart-between-state-and-stream",
      },
    })
  ).json();
  let reads = 0;
  // The first state comes from the process before a restart, which showed
  // something since changed with no event to replay.
  await page.route("**/api/state", async (route) => {
    if (reads++) return route.continue();
    const response = await route.fetch(),
      body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: "previous-process",
        sessions: body.sessions.map((s: { id: string }) =>
          s.id === session.id ? { ...s, title: "Stale title" } : s,
        ),
      },
    });
  });
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Current title", exact: true }),
  ).toBeVisible();
  expect(reads).toBe(2);
  // A stream from the same process as the state reads nothing more.
  reads = 1;
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Current title", exact: true }),
  ).toBeVisible();
  await page.waitForTimeout(500);
  expect(reads).toBe(2);
});
test("a session opened from a prefetch while the first stream failed shows progress saved meanwhile", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Prefetch while failing");
  await turn.reply("Old reply");
  const signal = () => {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => (done = resolve));
    return { promise, done };
  };
  const streamAsked = signal(),
    streamFails = signal(),
    prefetched = signal(),
    prefetchHeld = signal();
  let streams = 0;
  await page.route("**/api/events**", async (route) => {
    if (streams++) return route.continue();
    streamAsked.done();
    await streamFails.promise;
    await route.fulfill({ status: 502, body: "" });
  });
  let holdView = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdView)
      return route.continue();
    holdView = false;
    const response = await route.fetch();
    prefetched.done();
    await prefetchHeld.promise;
    await route.fulfill({ response });
  });
  await page.goto("/");
  await loaded(page);
  await streamAsked.promise;
  const link = page.getByRole("button", {
    name: "Prefetch while failing",
    exact: true,
  });
  // The prefetch's snapshot predates the progress; the failed first
  // connection's own read of the state comes after it.
  await link.hover();
  await prefetched.promise;
  await turn.reply("Old reply, and progress saved meanwhile");
  const stateRead = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/state",
  );
  streamFails.done();
  await stateRead;
  await link.click();
  prefetchHeld.done();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Old reply", { exact: true }),
  ).toBeVisible();
  // Opening it reads it again, or the next connection catches up.
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Old reply, and progress saved meanwhile"),
  ).toBeVisible({ timeout: 10_000 });
});
test("a session opened from a prefetch after the first stream recovered shows progress saved meanwhile", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Prefetch after recovery");
  await turn.reply("Old reply");
  const signal = () => {
    let done!: () => void;
    const promise = new Promise<void>((resolve) => (done = resolve));
    return { promise, done };
  };
  const streamAsked = signal(),
    streamFails = signal(),
    reopened = signal(),
    prefetched = signal(),
    prefetchHeld = signal();
  let streams = 0;
  await page.route("**/api/events**", async (route) => {
    const n = streams++;
    if (n === 0) {
      streamAsked.done();
      await streamFails.promise;
      return route.fulfill({ status: 502, body: "" });
    }
    if (n === 1) reopened.done();
    return route.continue();
  });
  let holdView = true;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || !holdView)
      return route.continue();
    holdView = false;
    const response = await route.fetch();
    prefetched.done();
    await prefetchHeld.promise;
    await route.fulfill({ response });
  });
  await page.goto("/");
  await loaded(page);
  await streamAsked.promise;
  const link = page.getByRole("button", {
    name: "Prefetch after recovery",
    exact: true,
  });
  await link.hover();
  await prefetched.promise;
  await page.mouse.move(0, 0);
  await turn.reply("Old reply, and progress saved meanwhile");
  streamFails.done();
  // The next connection opens and catches up while the overview shows.
  await reopened.promise;
  await page.waitForResponse((r) => new URL(r.url()).pathname === "/api/state");
  await page.waitForTimeout(300);
  // Opening the session reuses the prefetch still under way.
  await link.click();
  prefetchHeld.done();
  await expect(
    page
      .locator(".conversation-scroll")
      .getByText("Old reply, and progress saved meanwhile"),
  ).toBeVisible();
});
test("a remembered session reads its view once at startup, and once per retry after an outage", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "One view loader");
  await turn.reply("Shown once loaded");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  const views: number[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname === `/api/sessions/${turn.session.id}`
    )
      views.push(Date.now());
  });
  const conversation = page.locator(".conversation-scroll");
  // Healthy: startup and opening the session share one read.
  await page.goto("/");
  await expect(conversation.getByText("Shown once loaded")).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(views.length).toBe(1);
  // A short outage: the first state and view reads both fail.
  views.length = 0;
  let outage = true;
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (
      outage &&
      (path === "/api/state" || path === `/api/sessions/${turn.session.id}`)
    )
      return route.fulfill({ status: 502, body: "" });
    return route.continue();
  });
  await page.reload();
  await expect.poll(() => views.length).toBe(1);
  outage = false;
  await expect(conversation.getByText("Shown once loaded")).toBeVisible();
  await page.waitForTimeout(2_500);
  // One read that failed, and one retry: not one per loop.
  expect(views.length).toBe(2);
});
/** Opens a finished session in a fresh page, counting its view reads and answering them with `answer`. */
async function viewReads(
  page: Page,
  request: APIRequestContext,
  baseURL: string,
  prompt: string,
) {
  const turn = await runningTurn(request, baseURL, prompt);
  // A finished turn, so the session can be renamed.
  await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: turn.execution.leaseToken,
      status: "succeeded",
      output: `${prompt} shown`,
    },
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  const reads: number[] = [];
  let answer: (route: Route, read: number) => Promise<void> = (route) =>
    route.continue();
  await page.route(`**/api/sessions/${turn.session.id}`, (route) => {
    if (route.request().method() !== "GET") return route.continue();
    reads.push(Date.now());
    return answer(route, reads.length);
  });
  await page.goto("/");
  await expect(
    page.locator(".conversation-scroll").getByText(`${prompt} shown`),
  ).toBeVisible();
  let renames = 0;
  return {
    reads,
    answer: (next: typeof answer) => (answer = next),
    // A change announced for the session, which its open view reads again.
    change: async () => {
      const response = await request.patch(`/api/sessions/${turn.session.id}`, {
        headers: { origin: baseURL },
        data: { title: `${prompt} ${++renames}` },
      });
      expect(response.status(), await response.text()).toBe(200);
    },
  };
}
const busy = (route: Route) =>
  route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({ error: "View briefly unavailable" }),
  });
test("changes announced while a failed view waits for its retry read nothing until it is due", async ({
  baseURL,
  page,
  request,
}) => {
  const view = await viewReads(page, request, baseURL!, "Retry deadline");
  expect(view.reads.length).toBe(1);
  view.answer(busy);
  await view.change();
  await expect.poll(() => view.reads.length).toBe(2);
  const failed = view.reads[1];
  // Changes during the one-second backoff wait for the retry.
  for (let i = 0; i < 3; i++) {
    await view.change();
    await page.waitForTimeout(150);
  }
  expect(view.reads.length).toBe(2);
  view.answer((route) => route.continue());
  await expect.poll(() => view.reads.length).toBe(3);
  expect(view.reads[2] - failed).toBeGreaterThanOrEqual(900);
  // The retry covers every change announced while it waited.
  await page.waitForTimeout(1_500);
  expect(view.reads.length).toBe(3);
  await expect(page.getByText("View briefly unavailable")).toHaveCount(0);
});
test("a view whose catch-up read fails after missed events expired is read again", async ({
  baseURL,
  page,
  request,
}) => {
  const view = await viewReads(page, request, baseURL!, "Retention gap");
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  // Hidden, the app keeps no stream; meanwhile the session changes, and its
  // events expire before it comes back, so the reopened stream replays none.
  await visible(true);
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Sent while away", requestId: "retention-gap" },
  });
  expect(sent.status()).toBe(201);
  const { cursor } = await (await request.get("/api/state")).json();
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("after"))
      url.searchParams.set("after", String(cursor));
    return route.continue({ url: url.toString() });
  });
  // The catch-up read of the view fails once; the state read succeeds and
  // moves the replay position past the gap.
  const before = view.reads.length;
  view.answer((route, read) =>
    read === before + 1 ? busy(route) : route.continue(),
  );
  await visible(false);
  await expect(
    page.locator(".conversation-scroll").getByText("Sent while away"),
  ).toBeVisible({ timeout: 5_000 });
  expect(view.reads.length).toBe(before + 2);
});
test("a view read under way before a stream gap never answers the catch-up", async ({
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
        prompt: "Read across a gap",
        requestId: "read-across-gap",
      },
    })
  ).json();
  await page.goto("/");
  await loaded(page);
  // A hover prefetch takes its snapshot now and answers only later.
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let reads = 0;
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    if (++reads > 1) return route.continue();
    const response = await route.fetch();
    await released;
    await route.fulfill({ response });
  });
  const link = page.getByRole("button", {
    name: "Read across a gap",
    exact: true,
  });
  await link.hover();
  await expect.poll(() => reads).toBe(1);
  await link.click();
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  // Hidden, the app keeps no stream; the session changes meanwhile, and its
  // events expire before it comes back, so the reopened stream replays none.
  await visible(true);
  const sent = await request.post(`/api/sessions/${session.id}/messages`, {
    headers,
    data: { content: "Sent across the gap", requestId: "across-gap" },
  });
  expect(sent.status()).toBe(201);
  const { cursor } = await (await request.get("/api/state")).json();
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("after"))
      url.searchParams.set("after", String(cursor));
    return route.continue({ url: url.toString() });
  });
  await visible(false);
  // The catch-up reads the view again rather than waiting for the older read.
  await expect.poll(() => reads).toBe(2);
  release();
  await expect(
    page.locator(".conversation-scroll").getByText("Sent across the gap"),
  ).toBeVisible({ timeout: 5_000 });
});
test("a session read that timed out with 408 after an event is read again", async ({
  baseURL,
  page,
  request,
}) => {
  const view = await viewReads(page, request, baseURL!, "Timed out read");
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  let timedOut = false;
  view.answer((route) => {
    if (timedOut) return route.continue();
    timedOut = true;
    return route.fulfill({
      status: 408,
      contentType: "application/json",
      body: JSON.stringify({ error: "Request timed out" }),
    });
  });
  // One event and nothing after it: only the retry can show the change.
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Shown after the timeout", requestId: "timed-out" },
  });
  expect(sent.status()).toBe(201);
  await expect(
    page.locator(".conversation-scroll").getByText("Shown after the timeout"),
  ).toBeVisible({ timeout: 5_000 });
  expect(timedOut).toBe(true);
  await expect(page.getByText("Request timed out")).toHaveCount(0);
});
test("a first stream cancelled by hiding the app catches up once shown", async ({
  baseURL,
  page,
  request,
}) => {
  // The first stream never connects before the app is hidden.
  let connect = false,
    after: number | undefined;
  await page.route("**/api/events**", async (route) => {
    if (!connect) return; // left pending: the attempt is still connecting
    const url = new URL(route.request().url());
    if (after !== undefined && url.searchParams.has("after"))
      url.searchParams.set("after", String(after));
    await route.continue({ url: url.toString() });
  });
  await viewReads(page, request, baseURL!, "Hidden before streaming");
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Sent before the stream", requestId: "before-stream" },
  });
  expect(sent.status()).toBe(201);
  // Its events expire meanwhile: the stream that opens replays none.
  after = (await (await request.get("/api/state")).json()).cursor;
  connect = true;
  await visible(false);
  await expect(
    page.locator(".conversation-scroll").getByText("Sent before the stream"),
  ).toBeVisible({ timeout: 5_000 });
});
test("replayed progress of a finished turn never brings back a reply outside the view", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const before = (await (await request.get("/api/state")).json()).cursor;
  const turn = await runningTurn(request, baseURL!, "Old progress replayed");
  await turn.reply("Old reply text");
  await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: turn.execution.leaseToken,
      status: "succeeded",
      output: "Old reply text",
    },
  });
  // Newer messages push the reply out of the latest 100 the view holds.
  await request.post("/api/test/messages", {
    headers,
    data: { sessionId: turn.session.id, count: 101 },
  });
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  // The stream replays from before the turn's progress, as a reconnect
  // whose catch-up snapshot already moved past it can; its live read is slow.
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set("after", String(before));
    return route.continue({ url: url.toString() });
  });
  const lives: string[] = [];
  await page.route("**/api/sessions/*/live**", async (route) => {
    lives.push(route.request().url());
    await new Promise((done) => setTimeout(done, 300));
    await route.continue();
  });
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("Note 101")).toBeVisible();
  await page.waitForTimeout(1_500);
  await expect(conversation.getByText("Old reply text")).toHaveCount(0);
  expect(lives).toEqual([]);
});
test("a tab that starts hidden catches up when first shown", async ({
  baseURL,
  page,
  request,
}) => {
  // Hidden from the start: no transition to hidden ever happens.
  await page.addInitScript(() =>
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    }),
  );
  let after: number | undefined;
  await page.route("**/api/events**", (route) => {
    const url = new URL(route.request().url());
    if (after !== undefined && url.searchParams.has("after"))
      url.searchParams.set("after", String(after));
    return route.continue({ url: url.toString() });
  });
  await viewReads(page, request, baseURL!, "Started hidden");
  const id = (await page.evaluate(() =>
    localStorage.getItem("selected-session"),
  ))!;
  const sent = await request.post(`/api/sessions/${id}/messages`, {
    headers: { origin: baseURL! },
    data: { content: "Sent while never shown", requestId: "never-shown" },
  });
  expect(sent.status()).toBe(201);
  // Its events expire before the tab is first shown.
  after = (await (await request.get("/api/state")).json()).cursor;
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(
    page.locator(".conversation-scroll").getByText("Sent while never shown"),
  ).toBeVisible({ timeout: 5_000 });
});
test("a live answer for replayed progress never overlays a later snapshot that covers it", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const turn = await runningTurn(request, baseURL!, "Live before snapshot");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  await loaded(page);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  // Away, the turn streams its reply and finishes, and newer messages push
  // that reply out of the latest 100.
  await turn.reply("Old reply text");
  await request.post(`/api/worker/executions/${turn.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: turn.execution.leaseToken,
      status: "succeeded",
      output: "Old reply text",
    },
  });
  await request.post("/api/test/messages", {
    headers,
    data: { sessionId: turn.session.id, count: 101 },
  });
  // Shown again: the catch-up snapshot is taken, then an unrelated event
  // moves the cursor, then the live read for the replayed progress answers,
  // and only then the snapshot.
  let liveGo!: () => void, liveDone!: () => void;
  const mayGo = new Promise<void>((done) => (liveGo = done)),
    answered = new Promise<void>((done) => (liveDone = done));
  let held = false;
  await page.route(`**/api/sessions/${turn.session.id}`, async (route) => {
    if (route.request().method() !== "GET" || held) return route.continue();
    held = true;
    const response = await route.fetch();
    // After the replayed events' own refresh was asked for, so the event
    // reaches the app on its own and asks for the state alone.
    await new Promise((done) => setTimeout(done, 300));
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: turn.session.projectId,
        prompt: "Unrelated meanwhile",
        requestId: "unrelated-meanwhile",
      },
    });
    liveGo();
    await Promise.race([
      answered,
      new Promise((done) => setTimeout(done, 3_000)),
    ]);
    await new Promise((done) => setTimeout(done, 200));
    await route.fulfill({ response });
  });
  let lives = 0;
  await page.route("**/api/sessions/*/live**", async (route) => {
    lives++;
    await mayGo;
    const response = await route.fetch();
    await route.fulfill({ response });
    liveDone();
  });
  await visible(false);
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("Note 101")).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(lives).toBe(1);
  await expect(conversation.getByText("Old reply text")).toHaveCount(0);
});
for (const order of ["newer fails first", "newer loads first"] as const)
  test(`overlapping view reads settle by what they cover: ${order}`, async ({
    baseURL,
    page,
    request,
  }) => {
    const view = await viewReads(page, request, baseURL!, `Overlap ${order}`);
    // A failed read, so the retry's read runs beside the stream's.
    view.answer(busy);
    await view.change();
    await expect.poll(() => view.reads.length).toBe(2);
    // The retry's read takes its snapshot now and answers late.
    let release!: () => void;
    const released = new Promise<void>((done) => (release = done));
    view.answer(async (route, read) => {
      if (read === 3) {
        const response = await route.fetch();
        await released;
        if (order === "newer loads first") return busy(route);
        return route.fulfill({ response });
      }
      if (read === 4 && order === "newer fails first") return busy(route);
      return route.continue();
    });
    await expect.poll(() => view.reads.length).toBe(3);
    // A change the held snapshot cannot show reads the view again.
    await view.change();
    await expect.poll(() => view.reads.length).toBe(4);
    await page.waitForTimeout(300);
    release();
    if (order === "newer fails first") {
      // The older success doesn't cover the newer failure: its retry reads.
      await expect.poll(() => view.reads.length, { timeout: 5_000 }).toBe(5);
      await expect(page.getByText("View briefly unavailable")).toHaveCount(0);
    } else {
      // The older failure, answered by the newer read, shows nothing and
      // retries nothing.
      await page.waitForTimeout(2_500);
      expect(view.reads.length).toBe(4);
      await expect(page.getByText("View briefly unavailable")).toHaveCount(0);
    }
  });
test("a reply merge that no longer fits reads the view only once the app is shown", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Merge fallback hidden");
  await turn.reply("Early text");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Early text", { exact: true }),
  ).toBeVisible();
  // A live read is asked for and held; a full view with a longer reply
  // arrives meanwhile, so the live part no longer fits it.
  let liveAsked!: () => void;
  const asking = new Promise<void>((done) => (liveAsked = done));
  let releaseLive!: () => void;
  const liveHeld = new Promise<void>((done) => (releaseLive = done));
  let liveAnswered!: () => void;
  const answered = new Promise<void>((done) => (liveAnswered = done));
  let holdLive = true;
  await page.route(
    `**/api/sessions/${turn.session.id}/live**`,
    async (route) => {
      if (!holdLive) return route.continue();
      holdLive = false;
      liveAsked();
      await liveHeld;
      const response = await route.fetch();
      await route.fulfill({ response });
      liveAnswered();
    },
  );
  const views: number[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname === `/api/sessions/${turn.session.id}`
    )
      views.push(Date.now());
  });
  await turn.reply("Early text, and more");
  await asking;
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await expect(
    conversation.getByText("Early text, and more", { exact: true }),
  ).toBeVisible();
  expect(views.length).toBe(1);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await turn.reply("Early text, and more, and the hidden part");
  await visible(true);
  releaseLive();
  await answered;
  await page.waitForTimeout(800);
  expect(views.length).toBe(1);
  await visible(false);
  await expect(
    conversation.getByText("Early text, and more, and the hidden part"),
  ).toBeVisible();
  // Showing it reads the view (the reopened stream also catches up).
  expect(views.length).toBeGreaterThan(1);
});
test("a session read again for a change announced during its read waits while hidden", async ({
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
        prompt: "Invalidated then hidden",
        requestId: "invalidated-then-hidden",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const worker = { Authorization: "Bearer browser-worker" };
  await page.goto("/");
  await loaded(page);
  const reads: number[] = [];
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  await page.route(`**/api/sessions/${session.id}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    reads.push(Date.now());
    if (reads.length > 1) return route.continue();
    const response = await route.fetch();
    await request.post(`/api/worker/executions/${execution.id}/complete`, {
      headers: worker,
      data: {
        leaseToken: execution.leaseToken,
        status: "succeeded",
        output: "Read in the foreground",
      },
    });
    await released;
    await route.fulfill({ response });
  });
  const link = page.getByRole("button", {
    name: "Invalidated then hidden",
    exact: true,
  });
  await link.hover();
  await expect.poll(() => reads.length).toBe(1);
  await page.waitForTimeout(500);
  await link.click();
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  release();
  await page.waitForTimeout(800);
  expect(reads.length).toBe(1);
  await visible(false);
  await expect(
    page.locator(".conversation-scroll").getByText("Read in the foreground"),
  ).toBeVisible();
});
test("a refresh of the session left behind never answers one due for the session opened", async ({
  baseURL,
  page,
  request,
}) => {
  const a = await runningTurn(request, baseURL!, "Left behind A");
  await a.reply("A text");
  const b = await runningTurn(request, baseURL!, "Opened B");
  await b.reply("B before");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    a.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("A text")).toBeVisible();
  // A refresh of A waits before it reaches the server.
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let held = 0;
  await page.route(`**/api/sessions/${a.session.id}`, async (route) => {
    if (route.request().method() === "GET" && held++ === 0) await released;
    await route.continue();
  });
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: a.session.id, type: "session.updated" },
  });
  await expect.poll(() => held).toBe(1);
  await page.getByRole("button", { name: "Opened B", exact: true }).click();
  await expect(conversation.getByText("B before")).toBeVisible();
  // B changes; A's snapshot, read after that, covers a later cursor.
  await request.post(`/api/worker/executions/${b.execution.id}/complete`, {
    headers: { Authorization: "Bearer browser-worker" },
    data: {
      leaseToken: b.execution.leaseToken,
      status: "succeeded",
      output: "B after",
    },
  });
  await page.waitForTimeout(400);
  release();
  await expect(
    conversation.getByText("B after", { exact: true }),
  ).toBeVisible();
});
test("a hover just before the app is hidden prefetches nothing", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Hovered then hidden");
  await page.goto("/");
  await loaded(page);
  const reads: string[] = [];
  page.on("request", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname === `/api/sessions/${turn.session.id}`
    )
      reads.push(r.url());
  });
  await page
    .getByRole("button", { name: "Hovered then hidden", exact: true })
    .hover();
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(500);
  expect(reads).toEqual([]);
});
test("progress announced while hidden mid-read waits for the foreground", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Hidden progress");
  await turn.reply("First");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(conversation.getByText("First", { exact: true })).toBeVisible();
  // One progress read is held; more progress queues behind it.
  const lives: string[] = [];
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  await page.route(
    `**/api/sessions/${turn.session.id}/live**`,
    async (route) => {
      lives.push(route.request().url());
      if (lives.length === 1) await released;
      await route.continue();
    },
  );
  await turn.reply("First, second");
  await expect.poll(() => lives.length).toBe(1);
  await turn.reply("First, second, third");
  await page.waitForTimeout(300);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  release();
  await page.waitForTimeout(500);
  // The queued read waits while the app is hidden.
  expect(lives.length).toBe(1);
  await visible(false);
  await expect(
    conversation.getByText("First, second, third", { exact: true }),
  ).toBeVisible();
});
test("showing the app after one missed session update reads each snapshot once", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Foreground catch-up");
  await turn.reply("Before hiding");
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  await expect(
    page.locator(".conversation-scroll").getByText("Before hiding"),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  await page.waitForTimeout(200);
  const reads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (
      r.method() === "GET" &&
      (path === "/api/state" || path === `/api/sessions/${turn.session.id}`)
    )
      reads.push(path);
  });
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await visible(false);
  await expect.poll(() => reads.length).toBeGreaterThanOrEqual(2);
  await page.waitForTimeout(1_000);
  expect(reads.sort()).toEqual(
    ["/api/state", `/api/sessions/${turn.session.id}`].sort(),
  );
});
test("a session open in another tab shows it paused after its project is archived and restored", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Archived meanwhile" },
    })
  ).json();
  await request.post("/api/test/worker-status", {
    headers,
    data: { status: "draining" },
  });
  try {
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          prompt: "Queued while archived",
          requestId: "queued-while-archived",
        },
      })
    ).json();
    await page.addInitScript(
      (id) => localStorage.setItem("selected-session", id),
      session.id,
    );
    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "Stop", exact: true }),
    ).toBeVisible();
    // Another tab archives the project and restores it.
    await request.post(`/api/projects/${project.id}/archive`, { headers });
    await request.delete(`/api/projects/${project.id}/archive`, { headers });
    await expect(
      page.getByRole("button", { name: "Resume", exact: true }),
    ).toBeVisible();
  } finally {
    await request.post("/api/test/worker-status", {
      headers,
      data: { status: null },
    });
  }
});
test("stalled reads are abandoned at their deadline and read again", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Stalled reads");
  await turn.reply("Before the stall");
  await page.clock.install();
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Before the stall", { exact: true }),
  ).toBeVisible();
  // The next progress read never answers.
  let stalled = 0;
  await page.route(`**/api/sessions/${turn.session.id}/live**`, (route) =>
    stalled++ === 0 ? new Promise(() => {}) : route.continue(),
  );
  await turn.reply("Before the stall, and after it");
  await expect.poll(() => stalled).toBe(1);
  await page.clock.fastForward("00:32");
  await expect(
    conversation.getByText("Before the stall, and after it"),
  ).toBeVisible();
  // A full view that never answers does not hold later refreshes.
  let views = 0;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) =>
    route.request().method() === "GET" && views++ === 0
      ? new Promise(() => {})
      : route.continue(),
  );
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await expect.poll(() => views).toBe(1);
  await page.clock.fastForward("00:32");
  await page.clock.fastForward("00:02");
  await expect.poll(() => views).toBeGreaterThan(1);
});
test("a refresh that failed just before the app was hidden waits for the foreground", async ({
  baseURL,
  page,
  request,
}) => {
  const turn = await runningTurn(request, baseURL!, "Hidden retries");
  await turn.reply("Visible text");
  await page.clock.install();
  await page.addInitScript(
    (id) => localStorage.setItem("selected-session", id),
    turn.session.id,
  );
  await page.goto("/");
  await expect(
    page.locator(".conversation-scroll").getByText("Visible text"),
  ).toBeVisible();
  const reads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (
      r.method() === "GET" &&
      path.startsWith("/api/") &&
      path !== "/api/events"
    )
      reads.push(path);
  });
  let failing = true;
  await page.route(`**/api/sessions/${turn.session.id}`, (route) =>
    route.request().method() === "GET" && failing
      ? route.fulfill({ status: 502, body: "" })
      : route.continue(),
  );
  await request.post("/api/test/session-event", {
    headers: { origin: baseURL! },
    data: { sessionId: turn.session.id, type: "session.updated" },
  });
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  const visible = (hidden: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visible(true);
  const before = reads.length;
  await page.clock.fastForward("02:00");
  await page.waitForTimeout(200);
  expect(reads.slice(before)).toEqual([]);
  failing = false;
  await visible(false);
  await expect
    .poll(() => reads.slice(before))
    .toContain(`/api/sessions/${turn.session.id}`);
});
test("a late live answer never undoes the completed turn the view already shows", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! },
    worker = { Authorization: "Bearer browser-worker" };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: state.projects[0].id,
        prompt: "Late live answer",
        requestId: "late-live-answer",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const reply = (text: string) =>
    request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
      headers: worker,
      data: {
        leaseToken: execution.leaseToken,
        progress: "Writing",
        reply: text,
      },
    });
  await reply("Still streaming");
  await page.goto("/");
  await page
    .getByRole("button", { name: "Late live answer", exact: true })
    .click();
  const conversation = page.locator(".conversation-scroll");
  await expect(
    conversation.getByText("Still streaming", { exact: true }),
  ).toBeVisible();
  await expect(conversation.locator(".streaming-dot")).toHaveCount(1);
  // The next live answer is taken now but arrives only after the turn ends.
  let release!: () => void;
  const released = new Promise<void>((done) => (release = done));
  let held!: () => void;
  const holding = new Promise<void>((done) => (held = done));
  await page.route(
    (url) => url.pathname === `/api/sessions/${session.id}/live`,
    async (route) => {
      const response = await route.fetch();
      held();
      await released;
      await route.fulfill({ response });
    },
  );
  // Progress without new text: the finished reply will equal what streamed,
  // so only the answer's age can tell it is out of date.
  await reply("Still streaming");
  await holding;
  await request.post(`/api/worker/executions/${execution.id}/complete`, {
    headers: worker,
    data: {
      leaseToken: execution.leaseToken,
      status: "succeeded",
      output: "Still streaming",
    },
  });
  await expect(conversation.locator(".streaming-dot")).toHaveCount(0);
  await expect(page.locator(".agent-progress")).toHaveCount(0);
  release();
  await page.waitForTimeout(500);
  await expect(
    conversation.getByText("Still streaming", { exact: true }),
  ).toBeVisible();
  await expect(conversation.locator(".streaming-dot")).toHaveCount(0);
  await expect(page.locator(".agent-progress")).toHaveCount(0);
});
for (const [device, viewport] of [
  ["phone", { width: 390, height: 800 }],
  ["tablet", { width: 1024, height: 1366 }],
] as const) {
  test.describe(`${device} dialog focus`, () => {
    test.use({ viewport, hasTouch: true });
    test("Settings opens focused on the dialog without opening a picker", async ({
      page,
    }) => {
      await page.goto("/");
      if (device === "phone")
        await page
          .getByRole("button", { name: "Open menu", exact: true })
          .click();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect(settings).toBeVisible();
      await expect(settings).toBeFocused();
      // No field takes focus, so no keyboard or picker opens by itself.
      await expect(
        settings.locator("input:focus, select:focus, textarea:focus"),
      ).toHaveCount(0);
    });
  });
}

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
    const preview = page.getByRole("tab", { name: "Preview", exact: true });
    await expect(preview).toBeFocused();
    await expect(preview).toHaveAttribute("aria-selected", "true");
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
    await tab("Artifacts").click();
    await page.waitForTimeout(1100);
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
    await expect(tab("Artifacts")).toHaveAttribute("aria-selected", "true");
    await page.goBack();
    await expect(tab(first)).toHaveAttribute("aria-selected", "true");
    await page.goForward();
    await page.goForward();
    await expect(tab("Context")).toHaveAttribute("aria-selected", "true");
    await page.goForward();
    await expect(heading).toHaveText("Think through a writing tool");
    // Arrowing across the tabs is one step back.
    await tab("Activity").click();
    await page.waitForTimeout(1100);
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
    await page.goto("/");
    await page
      .getByRole("button", { name: "Explore a better garden planner" })
      .first()
      .click();
    await page.getByRole("tab", { name: "Files", exact: true }).click();
    const empty = page.getByText("Find a file above to inspect it.");
    await expect(empty).toBeVisible();
    // A moment later, opening a file is its own step.
    await page.waitForTimeout(1100);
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
  const claim = async () =>
    (
      await (
        await request.post("/api/runner/claim", {
          headers: runner,
          data: { protocol: runnerProtocol, capacity: 4 },
        })
      ).json()
    ).jobs;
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

test("Workspace approval shows stale configuration and cannot replay an applied proposal", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! },
    worker = { Authorization: "Bearer browser-worker" };
  const state = await (await request.get("/api/state")).json();
  const workspace = state.projects.find((p: any) => p.scope === "workspace");
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Proposal target" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: workspace.id,
        prompt: "Propose configuration",
        mode: "build",
        requestId: "approval-session",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const propose = async (instructions: string) =>
    (
      await request.post(`/api/worker/executions/${execution.id}/workspace`, {
        headers: worker,
        data: {
          leaseToken: execution.leaseToken,
          action: "update_project",
          input: { projectId: project.id, instructions },
        },
      })
    ).json();
  const first = await propose("First proposed instructions");
  await page.goto(`/?session=${session.id}`);
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Proposed update project/ })
    .click();
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toBeVisible();
  await request.patch(`/api/projects/${project.id}`, {
    headers,
    data: { instructions: "Owner changed instructions" },
  });
  await expect(
    page.getByText(
      "The target changed. Ask Workspace for an updated proposal.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toHaveCount(0);
  expect(
    (
      await request.post(`/api/artifacts/${first.id}/apply`, {
        headers,
        data: { requestId: "stale", expectedVersionId: first.id },
      })
    ).status(),
  ).toBe(409);
  const next = await propose("Current proposed instructions");
  const proposals = page
    .locator(".artifact-list")
    .getByRole("button", { name: /Proposed update project/ });
  await expect(proposals).toHaveCount(2);
  await proposals.first().click();
  await expect(page.locator(".proposal")).toContainText(
    "Current proposed instructions",
  );
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Applied." }),
  ).toBeVisible();
  expect(
    (
      await request.post(`/api/artifacts/${next.id}/apply`, {
        headers,
        data: { requestId: "replay", expectedVersionId: next.id },
      })
    ).status(),
  ).toBe(409);
  const current = await (await request.get("/api/state")).json();
  expect(
    current.projects.find((p: any) => p.id === project.id).instructions,
  ).toBe("Current proposed instructions");
});

test("Workspace debugs live untracked session code and records scoped read activity", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! },
    worker = { Authorization: "Bearer browser-worker" };
  const state = await (await request.get("/api/state")).json();
  const target = state.sessions.find(
    (s: any) => s.title === "Explore a better garden planner",
  );
  expect(
    (
      await request.post(`/api/sessions/${target.id}/control`, { headers })
    ).ok(),
  ).toBe(true);
  const save = await request.put(`/api/sessions/${target.id}/file`, {
    headers,
    data: {
      path: "untracked.ts",
      content: "export const liveNeedle = 42;\n",
      version: "missing",
    },
  });
  expect(save.ok()).toBe(true);
  const project = state.projects.find((p: any) => p.scope === "workspace");
  const ws = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Debug live source",
        mode: "plan",
        requestId: "debug-live",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: ws.id },
    })
  ).json();
  const act = async (action: string, input: object) => {
    const r = await request.post(
      `/api/worker/executions/${execution.id}/workspace`,
      {
        headers: worker,
        data: { leaseToken: execution.leaseToken, action, input },
      },
    );
    expect(r.ok()).toBe(true);
    return r.json();
  };
  const source = { kind: "session", sessionId: target.id };
  const tree = await act("repo_tree", { source });
  expect(
    tree.entries.some((e: any) => e.path === "untracked.ts" && e.untracked),
  ).toBe(true);
  const file = await act("repo_read", { source, path: "untracked.ts" });
  expect(file.content).toContain("liveNeedle");
  expect(file.provenance.immutable).toBe(false);
  const search = await act("repo_search", { source, query: "liveNeedle" });
  expect(search.matches[0].path).toBe("untracked.ts");
  const diff = await act("repo_diff", { source });
  expect(diff.content).toContain("liveNeedle");
  expect(
    (await (await request.get(`/api/sessions/${target.id}`)).json()).session
      .writer,
  ).toBe("owner");
  await page.goto(`/?session=${ws.id}`);
  await page.getByRole("tab", { name: "Activity", exact: true }).click();
  await expect(
    page.getByText(`repo_read ${target.id} untracked.ts`, { exact: true }),
  ).toBeVisible();
});

test("Workspace approval shows exact commands and changed credentials before Apply", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await request.get("/api/state")).json();
  const workspace = state.projects.find((p: any) => p.scope === "workspace");
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Credential proposal target" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: workspace.id,
        prompt: "Propose the database configuration",
        mode: "build",
        requestId: "credential-approval-session",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const password = "fixture-browser-database-password";
  const bearer = "fixture-browser-setup-bearer";
  const previousToken = "fixture-browser-original-token";
  const proposedToken = "fixture-browser-replacement-token";
  const setup = `npm ci; password=$(fixture_hidden_command); curl -H 'Authorization: Bearer ${bearer}' https://example.test`;
  expect(
    (
      await request.patch(`/api/projects/${project.id}`, {
        headers,
        data: {
          definition: {
            ...project.definition,
            variables: { API_TOKEN: previousToken },
          },
        },
      })
    ).ok(),
  ).toBe(true);
  const proposed = await request.post(
    `/api/worker/executions/${execution.id}/workspace`,
    {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: execution.leaseToken,
        action: "update_project",
        input: {
          projectId: project.id,
          definition: {
            variables: {
              DB_PASSWORD: password,
              API_TOKEN: proposedToken,
              REGION: "east",
            },
            setup,
          },
        },
      },
    },
  );
  expect(proposed.ok()).toBe(true);
  await page.goto(`/?session=${session.id}`);
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Proposed update project/ })
    .click();
  const card = page.locator(".proposal");
  const proposedValues = card
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "Proposed values" }) });
  await expect(proposedValues).toContainText(setup);
  await expect(proposedValues).toContainText(password);
  await expect(proposedValues).toContainText(proposedToken);
  await expect(proposedValues).toContainText("east");
  await card.locator("summary", { hasText: "Current values" }).click();
  const currentValues = card
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "Current values" }) });
  await expect(currentValues).toContainText(previousToken);
  const artifact = await (
    await request.get(`/api/artifacts/${(await proposed.json()).id}`)
  ).json();
  expect(artifact.content).not.toContain(password);
  expect(artifact.content).not.toContain(bearer);
  expect(artifact.content).not.toContain(proposedToken);
  expect(artifact.content).not.toContain("fixture_hidden_command");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Applied." }),
  ).toBeVisible();
  const current = await (await request.get("/api/state")).json();
  expect(
    current.projects.find((p: any) => p.id === project.id).definition.variables
      .REGION,
  ).toBe("east");
  const applied = current.projects.find(
    (p: any) => p.id === project.id,
  ).definition;
  expect(applied.setup).toBe(setup);
  expect(applied.variables.API_TOKEN).toBe(proposedToken);
});
test("a session that follows main shows where it stands, a quiet timeline line and tagged checkpoints", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Following project" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Keep up with main",
        requestId: "follows-main-session",
      },
    })
  ).json();
  const from = "1".repeat(40),
    to = "2".repeat(40);
  const response = await request.post("/api/test/review-step", {
    headers,
    data: {
      sessionId: session.id,
      checkpoints: [
        {
          revision: to,
          label: "Updated to main 2222222 (+7 commits)",
          baseRevision: to,
          update: { branch: "main", from, to, commits: 7, kind: "after" },
        },
      ],
      revision: to,
      upstream: {
        sourceId: "repo",
        branch: "main",
        status: "conflicted",
        conflictPaths: ["a.ts", "b.ts"],
        revision: from,
        seenRevision: to,
      },
    },
  });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await expect(page.locator(".main-chip")).toHaveText(
    "main conflicts in 2 files · resolved at the start of the next Build turn",
  );
  await expect(
    page
      .getByRole("note")
      .filter({ hasText: "Updated to main 2222222 · +7 commits" }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page.getByText(/Code checkpoints/).click();
  await expect(page.locator(".checkpoints .checkpoint-tag")).toHaveText("main");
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

test("the approvals inbox shows more than a page, and keeps them through a refresh", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! },
    worker = { Authorization: "Bearer browser-worker" };
  const state = await (await request.get("/api/state")).json();
  const workspace = state.projects.find((p: any) => p.scope === "workspace");
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Many proposals" },
    })
  ).json();
  // A turn may make 30 proposals, so two turns make them.
  const count = 55;
  for (let turn = 0, made = 0; made < count; turn++) {
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: workspace.id,
          prompt: "Propose many changes",
          mode: "build",
          requestId: `inbox-many-${turn}`,
        },
      })
    ).json();
    const execution = await (
      await request.post("/api/test/lease", {
        headers,
        data: { sessionId: session.id },
      })
    ).json();
    for (const end = Math.min(count, made + 30); made < end; made++) {
      const r = await request.post(
        `/api/worker/executions/${execution.id}/workspace`,
        {
          headers: worker,
          data: {
            leaseToken: execution.leaseToken,
            action: "update_project",
            input: {
              projectId: project.id,
              instructions: `Proposal ${made}`,
              requestId: `many-${made}`,
            },
          },
        },
      );
      expect(r.ok(), await r.text()).toBe(true);
    }
  }

  await page.goto("/");
  await page
    .getByRole("button", { name: `Approvals, ${count} waiting` })
    .click();
  const rows = page.locator(".approval-row");
  await expect(rows).toHaveCount(50);
  const more = page.getByRole("button", { name: "Show more" });
  await more.click();
  await expect(rows).toHaveCount(count);
  await expect(more).toHaveCount(0);
  // A change elsewhere reloads the list without dropping the rows shown.
  await rows
    .first()
    .getByRole("button", { name: /^Discard / })
    .click();
  await expect(
    page.getByRole("button", { name: `Approvals, ${count - 1} waiting` }),
  ).toBeVisible();
  await expect(rows).toHaveCount(count - 1);
  await page.getByRole("tab", { name: "Decided" }).click();
  await expect(rows).toHaveCount(1);
  await page.getByRole("tab", { name: "Waiting" }).click();
  await expect(rows).toHaveCount(count - 1);
});

test("the approvals inbox counts what waits, opens a Workspace proposal to apply it, and discards one", async ({
  page,
  request,
  baseURL,
}) => {
  const headers = { origin: baseURL! },
    worker = { Authorization: "Bearer browser-worker" };
  const state = await (await request.get("/api/state")).json();
  const workspace = state.projects.find((p: any) => p.scope === "workspace");
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Inbox target" },
    })
  ).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: workspace.id,
        prompt: "Propose two changes",
        mode: "build",
        requestId: "inbox-session",
      },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const propose = async (requestId: string, instructions: string) =>
    (
      await request.post(`/api/worker/executions/${execution.id}/workspace`, {
        headers: worker,
        data: {
          leaseToken: execution.leaseToken,
          action: "update_project",
          input: { projectId: project.id, instructions, requestId },
        },
      })
    ).json();
  await propose("first", "Applied from the inbox");
  await propose("second", "Discarded from the inbox");

  await page.goto("/");
  const inbox = page.getByRole("button", { name: "Approvals, 2 waiting" });
  await expect(inbox).toBeVisible();
  await inbox.click();
  await expect(page.getByRole("heading", { name: "Approvals" })).toBeVisible();
  const rows = page.locator(".approval-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Update project — Inbox target");
  await expect(rows.first()).toContainText(
    "Inbox target · Proposed by Workspace",
  );
  await expect(rows.first()).toContainText("Needs Apply");
  await expect(rows.first()).toContainText("Sets instructions");

  // Discard the newest: it leaves Waiting and shows under Decided.
  await rows
    .first()
    .getByRole("button", { name: "Discard Update project — Inbox target" })
    .click();
  await expect(rows).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Approvals, 1 waiting" }),
  ).toBeVisible();

  // Review opens the proposal's own card, where Apply is.
  await rows.first().getByRole("button", { name: "Review" }).click();
  const card = page.locator(".proposal");
  await expect(card).toContainText("Applied from the inbox");
  await card.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Applied." }),
  ).toBeVisible();
  // Back returns to the inbox, now with nothing waiting.
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Approvals" })).toBeVisible();
  await expect(page.getByText("Nothing waits for you")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Approvals", exact: true }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Decided" }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "Applied" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Discarded" })).toHaveCount(1);
  // The discarded proposal's card says so, and offers no Apply.
  await rows
    .filter({ hasText: "Discarded" })
    .getByRole("button", { name: "Open" })
    .click();
  await expect(page.locator(".proposal")).toContainText(
    "Discarded from Approvals",
  );
  await expect(
    page.getByRole("button", { name: "Apply", exact: true }),
  ).toHaveCount(0);
  const current = await (await request.get("/api/state")).json();
  expect(
    current.projects.find((p: any) => p.id === project.id).instructions,
  ).toBe("Applied from the inbox");

  // At phone width the inbox opens from the menu and its rows fit.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("button", { name: "Approvals", exact: true }).click();
  await page.getByRole("tab", { name: "Decided" }).click();
  await expect(rows).toHaveCount(2);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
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
