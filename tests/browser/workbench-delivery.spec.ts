import { test, expect } from "./fixtures.ts";
import { LAUNCHER } from "./workbench-helpers.ts";

/** A re-review's rated verdict, accounting for the open ids (rated again: not fixed). */
const rated = (findings: Record<string, string>, open: string[] = []) => ({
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
    expect((await step({ review: rated({ L1: "Fix regression" }) })).kind).toBe(
      "review",
    );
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
  const findings = {
    L1: "app.ts:1: wrong filter",
    L2: "app.test.ts: missing case",
  };
  const failing = rated(findings);
  // Each re-review rates both open findings again.
  const again = rated(findings, ["L1", "L2"]);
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
  const findings = { L1: "app.ts:1: wrong filter" };
  const failing = rated(findings);
  // Each re-review rates the open finding again.
  const again = rated(findings, ["L1"]);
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
      review: { passed: true, findings: [], items: [] },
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
            review: rated({ L1: "Fix regression" }),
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
    // Its Changes tab still shows what the merge delivered.
    await page.route(`**/api/sessions/${session.id}/diff`, (route) =>
      route.fulfill({
        json: {
          content: "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new",
          merged: "c".repeat(40),
        },
      }),
    );
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    const changes = page.locator(".changes-panel");
    await expect(changes.locator(".merged-diff")).toContainText(
      "Merged to main in ccccccc. No changes since.",
    );
    await expect(changes.getByText("1 changed file")).toBeVisible();
    await expect(changes.getByText("No changes captured yet.")).toHaveCount(0);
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
    ...rated({ L1: "app.ts:10: broken filter" }),
    notes: ["Validation passed"],
  });
  expect(initial.kind).toBe("review");
  expect(initial.editable).toBe(false);
  expect((await step()).kind).toBe("repair");
  await step({
    ...rated({ L1: "app.ts:10: remaining defect" }),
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
  // The failed verification can still be the last visible result while the
  // new verdict is arriving. Open the artifact attached to the passing review.
  await page
    .getByRole("article")
    .filter({ hasText: "Independent review passed" })
    .getByLabel("Published results")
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
  await step({
    passed: true,
    findings: [],
    items: [],
    notes: ["No blocking findings"],
  });
  await expect(
    page.locator(".delivery-bar").getByText("ready", { exact: true }),
  ).toBeVisible();
  const delivered = await (
    await request.get(`/api/sessions/${session.id}`)
  ).json();
  expect(delivered.delivery.repairs).toBe(0);
  expect(delivered.delivery.maxRepairs).toBe(3);
});

test("a project's Delivery settings control review, automatic merges and archiving", async ({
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
  const archive = settings.getByLabel("Archive sessions after merge");
  await expect(archive).toBeChecked();
  await archive.uncheck();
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
      return [p.reviewBeforeMerge, p.autoMerge, p.archiveOnMerge];
    })
    .toEqual([false, true, false]);
  await page.reload();
  await page.getByText("Delivery", { exact: true }).click();
  await expect(
    page.getByLabel("Review before merging to main"),
  ).not.toBeChecked();
  await expect(page.getByLabel("Merge to main automatically")).toBeChecked();
  await expect(archive).not.toBeChecked();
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

test("a delivery shows its running pre-merge checks, resumes stopped ones and shows why failed ones stopped it", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Pre-merge tests" },
    })
  ).json();
  const configured = await request.patch(`/api/projects/${project.id}`, {
    headers,
    data: {
      reviewBeforeMerge: false,
      definition: { ...project.definition, testBeforeMerge: "npm run slow" },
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
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        sourceId: "repo",
        prompt: "Deliver tested code",
        requestId: "pre-merge-tests",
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
  await step();
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("button", { name: /^Merge to/ }).click();
  const bar = page.locator(".delivery-bar"),
    stopped = page.locator(".stopped-delivery");
  await expect(bar).toContainText("integrating");
  await step();
  await expect(bar).toContainText("running pre-merge checks");
  await step({ status: "paused", error: "Pre-merge checks were stopped" });
  await expect(stopped).toContainText("Pre-merge checks were stopped");
  await page.getByRole("button", { name: "Resume checks" }).click();
  await expect(bar).toContainText("running pre-merge checks");
  const failed = (revision: string) => ({
    revision,
    tests: { status: "failed", failure: "Exit code: 1\nnot ok 3 - merges" },
  });
  // The fixture's repairs always leave the same revision.
  const code = ["a", "b"].map((c) => c.repeat(40));
  for (let repair = 0; repair < 3; repair++) {
    await step(failed(code[Math.min(repair, 1)]));
    await expect(bar).toContainText("repairing");
    await step();
    await expect(bar).toContainText("running pre-merge checks");
  }
  await step(failed(code[1]));
  await expect(stopped).toContainText("Pre-merge checks failed.");
  await stopped.getByRole("button", { name: "Details" }).click();
  await expect(stopped).toContainText("not ok 3 - merges");
  await page.getByRole("button", { name: "Retry merge" }).click();
  await step();
  await step({ tests: { status: "passed" } });
  await expect(bar).toContainText("ready");
  await expect(bar).toContainText("Pre-merge checks passed.");
});

test("a merge keeps its review on a newer main once the tests pass", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Kept review" },
    })
  ).json();
  const configured = await request.patch(`/api/projects/${project.id}`, {
    headers,
    data: {
      definition: { ...project.definition, test: "npm test" },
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
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        sourceId: "repo",
        prompt: "Deliver on a newer main",
        requestId: "kept-review",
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
  const view = async () =>
    (await request.get(`/api/sessions/${session.id}`)).json();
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
  // It judges an older main than the one the integration reports.
  await step({
    review: { passed: true, findings: [], items: [] },
    baseRevision: "d".repeat(40),
  });
  const review = (await view()).artifacts
    .filter((a: any) => a.kind === "review")
    .at(-1);
  await page.getByRole("button", { name: /^Merge to/ }).click();
  const bar = page.locator(".delivery-bar");
  await expect(bar).toContainText("integrating");
  await step({ reusedReviewId: review.id, reviewCarried: true });
  await expect(bar).toContainText("running pre-merge checks");
  await expect(bar).toContainText(
    "Independent review kept: the change is the same on the newer main.",
  );
  await step({ tests: { status: "passed" } });
  await expect(bar).toContainText("ready");
  expect(
    (await view()).executions.filter((e: any) => e.kind === "review"),
  ).toHaveLength(1);
});

test("an approved merge waits for the one that is landing, then goes on by itself", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const project = await (
    await request.post("/api/projects", {
      headers,
      data: { name: "Landing queue" },
    })
  ).json();
  const configured = await request.patch(`/api/projects/${project.id}`, {
    headers,
    data: {
      definition: { ...project.definition, testBeforeMerge: "npm run slow" },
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
  const step = async (sessionId: string, data: object = {}) => {
    const response = await request.post("/api/test/review-step", {
      headers,
      data: { sessionId, ...data },
    });
    expect(response.ok()).toBe(true);
  };
  const passing = { review: { passed: true, findings: [], items: [] } };
  /** A session whose merge has an approving review. */
  const approved = async (prompt: string) => {
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: project.id,
          sourceId: "repo",
          prompt,
          requestId: prompt,
        },
      })
    ).json();
    await step(session.id);
    const merge = await request.post(`/api/sessions/${session.id}/merge`, {
      headers,
      data: { requestId: `merge ${prompt}` },
    });
    expect(merge.ok()).toBe(true);
    await step(session.id);
    await step(session.id, passing);
    return session;
  };
  const first = await approved("Land the importer");
  const second = await approved("Land the exporter");
  await page.goto("/");
  await page
    .getByRole("button", { name: second.title, exact: true })
    .first()
    .click();
  const bar = page.locator(".delivery-bar");
  await expect(bar).toContainText(
    "approved, waiting for “Land the importer” to land",
  );
  await expect(page.locator(".stopped-delivery")).toHaveCount(0);
  // A repair gives the first one's turn away at the worker's next pass.
  await step(first.id, {
    tests: { status: "failed", failure: "Exit code: 1" },
  });
  await request.post("/api/test/land", {
    headers,
    data: { sessionId: second.id },
  });
  await expect(bar).toContainText("running pre-merge checks");
  // Now the first one waits, and its owner can call it off.
  await step(first.id);
  await step(first.id, { ...passing, revision: "b".repeat(40) });
  await page
    .getByRole("button", { name: first.title, exact: true })
    .first()
    .click();
  await expect(bar).toContainText(
    "approved, waiting for “Land the exporter” to land",
  );
  await bar.getByRole("button", { name: "Cancel merge" }).click();
  await expect(bar).toContainText("closed");
});
