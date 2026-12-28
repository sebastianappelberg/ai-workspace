import { test, expect } from "./fixtures.ts";
import type { APIRequestContext, Locator } from "@playwright/test";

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
        mode: "build",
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
        mode: "build",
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
      "Saved as the project default: setup, start and its tests passed.",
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
  // them at once, before the server answers.
  const slow = "**/api/projects/*/sessions?*";
  let answer!: () => void;
  const answering = new Promise<void>((done) => (answer = done));
  await page.route(slow, async (route) => {
    await answering;
    await route.continue().catch(() => {});
  });
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  const archived = page.getByRole("list", { name: "Archived sessions" });
  await expect(archived.getByRole("listitem")).toHaveCount(1);
  await tab("Settings").click();
  await tab("Sessions").click();
  await page.getByRole("button", { name: "Active", exact: true }).click();
  await expect(active.getByRole("listitem")).toHaveCount(1);
  await page.getByRole("button", { name: "Archived", exact: true }).click();
  answer();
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
