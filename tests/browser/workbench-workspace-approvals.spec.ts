import { test, expect } from "./fixtures.ts";
import { LAUNCHER } from "./workbench-helpers.ts";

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
