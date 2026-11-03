import { test, expect } from "./fixtures.ts";
import type { Page } from "@playwright/test";

const GARDEN = "Explore a better garden planner";
async function openGarden(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: GARDEN, exact: true }).first().click();
}
async function sessionSkills(page: Page) {
  const state = await (await page.request.get("/api/state")).json();
  return state.sessions.find((s: { title: string }) => s.title === GARDEN)
    .activeSkillIds as string[];
}

test("skills are written in the library from Settings, turned on with / autocomplete, shown as chips and turned off", async ({
  page,
}) => {
  await page.goto("/");
  // The library lives in Settings, not in the sidebar.
  await expect(
    page.locator(".sidebar").getByRole("button", { name: "Skills" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Manage skills" }).click();
  const library = page.getByRole("dialog", { name: "Skills" });
  // The name is the name typed after /: lowercase words joined by hyphens.
  const name = library.getByLabel("Name", { exact: true });
  await expect(name).toBeFocused();
  await name.pressSequentially("Review Checklist");
  await expect(name).toHaveValue("review-checklist");
  await expect(library.getByLabel(/When to use/)).toHaveCount(0);
  await library
    .getByLabel("Instructions", { exact: true })
    .fill("Check tests, docs and scope.");
  await library.getByRole("button", { name: "Save skill" }).click();
  await expect(library.getByRole("status")).toContainText(
    "Type /review-checklist",
  );
  // Closing the library returns to Settings, which stayed open beneath it.
  await library.getByRole("button", { name: "Close dialog" }).click();
  await expect(settings).toBeVisible();
  await expect(settings).toContainText("Your library has 1 skill.");
  await settings.getByRole("button", { name: "Close dialog" }).click();

  await openGarden(page);
  const message = page.getByLabel("Message", { exact: true });
  await message.fill("Please check");
  await message.press("End");
  await message.pressSequentially(" /rev");
  const menu = page.getByRole("listbox", { name: "Skills" });
  const option = menu.getByRole("option", { name: "/review-checklist" });
  await expect(option).toBeVisible();
  await expect(option).toContainText("Check tests, docs and scope.");
  await expect(message).toHaveAttribute("aria-expanded", "true");
  await message.press("Enter");
  await expect(menu).toBeHidden();
  // The query leaves the message; the skill shows as a chip.
  await expect(message).toHaveValue("Please check");
  const chip = page.getByRole("button", {
    name: "Turn off skill /review-checklist",
  });
  await expect(chip).toBeVisible();
  await expect.poll(() => sessionSkills(page)).toHaveLength(1);

  // Paths are text, not skill queries.
  await message.pressSequentially(" in /repo/x");
  await expect(menu).toBeHidden();
  await expect(message).toHaveValue("Please check in /repo/x");
  // Escape closes the menu and keeps the text.
  await message.pressSequentially(" /");
  await expect(menu).toBeVisible();
  await message.press("Escape");
  await expect(menu).toBeHidden();
  await expect(message).toHaveValue("Please check in /repo/x /");

  await chip.click();
  await expect(chip).toBeHidden();
  await expect.poll(() => sessionSkills(page)).toEqual([]);

  // The composer's Skills button and the session panel search the library too.
  await page.getByRole("button", { name: "Skills", exact: true }).click();
  const finder = page.getByRole("combobox", { name: "Find a skill" });
  await finder.fill("checklist");
  await finder.press("Enter");
  await expect(chip).toBeVisible();
  await expect.poll(() => sessionSkills(page)).toHaveLength(1);
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  const panel = page.locator(".context-panel");
  await panel.getByText("Skills (1 on)").click();
  await panel.getByRole("option", { name: "/review-checklist, on" }).click();
  await expect(chip).toBeHidden();
  await expect.poll(() => sessionSkills(page)).toEqual([]);
});

test("a new session starts with skills picked in the launcher, the library keeps its size while loading, and deleting turns a skill off", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const created = await page.request.post("/api/skills", {
    headers,
    data: { name: "write-tests", content: "Write a failing test first." },
  });
  expect(created.status()).toBe(201);
  const skill = await created.json();
  await page.goto("/");
  await expect(page.locator(".project-group").first()).toBeAttached();
  await page.keyboard.press("Control+e");
  const launcher = page.getByLabel("Find a session or describe new work", {
    exact: true,
  });
  await launcher.pressSequentially("Add a planting calendar /wri");
  await page
    .getByRole("dialog")
    .getByRole("option", { name: "/write-tests" })
    .click();
  await expect(launcher).toHaveValue("Add a planting calendar");
  const chip = page.getByRole("button", {
    name: "Turn off skill /write-tests",
  });
  await expect(chip).toBeVisible();
  await launcher.press("Control+Enter");
  await expect(chip).toBeVisible();
  const state = await (await page.request.get("/api/state")).json();
  const started = state.sessions.find(
    (s: { title: string }) => s.title === "Add a planting calendar",
  );
  expect(started.activeSkillIds).toEqual([skill.id]);

  // A slow load of the open skill doesn't resize the library.
  let release = () => {};
  const loading = new Promise<void>((done) => (release = done));
  await page.route(/\/api\/skills\/[^/]+$/, async (route) => {
    await loading;
    await route.continue();
  });
  // The chips show what's on; the Skills button carries no count.
  await expect(
    page
      .locator(".composer")
      .getByRole("button", { name: "Skills", exact: true }),
  ).toHaveText("");
  await page
    .locator(".composer")
    .getByRole("button", { name: "Skills", exact: true })
    .click();
  await page.getByRole("option", { name: "Manage skills…" }).click();
  const library = page.getByRole("dialog", { name: "Skills" });
  const name = library.getByLabel("Name", { exact: true });
  await expect(library).toBeVisible();
  const before = await library.boundingBox();
  release();
  await expect(name).toHaveValue("write-tests");
  await expect(library.getByText(/Version history/)).toBeVisible();
  expect(await library.boundingBox()).toEqual(before);

  // Deleting asks first; declining keeps the skill.
  const prompts: string[] = [];
  page.once("dialog", (d) => {
    prompts.push(d.message());
    void d.dismiss();
  });
  await library.getByRole("button", { name: "Delete" }).click();
  await expect
    .poll(() => prompts)
    .toEqual([
      "Delete /write-tests? It turns off in every session and can’t be restored.",
    ]);
  await expect(name).toHaveValue("write-tests");
  page.once("dialog", (d) => void d.accept());
  await library.getByRole("button", { name: "Delete" }).click();
  await expect(library.getByRole("status")).toHaveText("Deleted /write-tests.");
  // With nothing left, the library starts a new skill.
  await expect(name).toHaveValue("");
  await expect(library.getByText("No skills yet.")).toHaveCount(0);
  await library.getByRole("button", { name: "Close dialog" }).click();
  await expect(chip).toBeHidden();
  const skills = await (await page.request.get("/api/skills")).json();
  expect(skills).toEqual([]);
});

test("an agent's proposed skill is saved to the library from its artifact", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const state = await (await page.request.get("/api/state")).json();
  const project = state.projects.find(
    (p: { name: string }) => p.name === "Garden",
  );
  const session = await (
    await page.request.post("/api/sessions", {
      headers,
      data: {
        projectId: project.id,
        prompt: "Turn our release steps into a skill",
        requestId: "skill-proposal",
      },
    })
  ).json();
  const step = await page.request.post("/api/test/review-step", {
    headers,
    data: {
      sessionId: session.id,
      artifacts: [
        {
          kind: "document",
          name: "Release skill",
          mime: "application/vnd.workbench.skill+json",
          content: JSON.stringify({
            format: "workbench-skill/1",
            name: "release-steps",
            content: "## Steps\n\n1. Tag\n2. Publish",
            files: [{ path: "notes/changelog.md", content: "Keep a log" }],
          }),
        },
      ],
    },
  });
  expect(step.ok()).toBe(true);
  await page.goto("/");
  await page
    .getByRole("button", { name: session.title, exact: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Artifacts", exact: true }).click();
  await page
    .locator(".artifact-list")
    .getByRole("button", { name: /Release skill/ })
    .click();
  const proposal = page.locator(".skill-proposal");
  await expect(proposal).toContainText("/release-steps");
  await expect(proposal).toContainText("1 supporting file");
  await proposal.getByRole("button", { name: "Save as skill" }).click();
  await expect(proposal.getByRole("status")).toHaveText(
    "Saved to your skills.",
  );
  const skills = (await (await page.request.get("/api/skills")).json()) as {
    name: string;
    files: { path: string }[];
  }[];
  expect(skills.map((s) => [s.name, s.files.map((f) => f.path)])).toEqual([
    ["release-steps", ["notes/changelog.md"]],
  ]);
  // Saved, it can be turned on right away.
  const message = page.getByLabel("Message", { exact: true });
  await message.pressSequentially("/release");
  await message.press("Enter");
  await expect(
    page.getByRole("button", { name: "Turn off skill /release-steps" }),
  ).toBeVisible();
});

test("one Import button reads a SKILL.md and the files picked with it", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Manage skills" }).click();
  const library = page.getByRole("dialog", { name: "Skills" });
  await expect(library.getByRole("button", { name: /Import/ })).toHaveCount(1);
  // Text types only, so phones offer files rather than photos or the camera.
  const accept = await library
    .getByLabel("Import skill files")
    .getAttribute("accept");
  expect(accept).toContain(".md");
  expect(accept).not.toMatch(/image|video|\*/);
  await library.getByLabel("Import skill files").setInputFiles([
    {
      name: "SKILL.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(
        "---\nname: PDF Forms\ndescription: Use for PDFs\n---\n# Fill forms\n\nUse forms.md.",
      ),
    },
    {
      name: "forms.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("Field rules"),
    },
  ]);
  await expect(library.getByLabel("Name", { exact: true })).toHaveValue(
    "pdf-forms",
  );
  await expect(library.getByLabel("Instructions", { exact: true })).toHaveValue(
    "# Fill forms\n\nUse forms.md.",
  );
  await expect(library.getByLabel("File 1 path")).toHaveValue("forms.md");
  await library.getByRole("button", { name: "Save skill" }).click();
  await expect(library.getByRole("status")).toContainText("Type /pdf-forms");
});

test("on a phone, dialogs open without focusing a field, so Settings doesn't open a picker", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toBeVisible();
  await expect(settings).toBeFocused();
  await settings.getByRole("button", { name: "Manage skills" }).click();
  const library = page.getByRole("dialog", { name: "Skills" });
  await expect(library).toBeFocused();
});

test("the open version history follows saves and the selected skill", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  for (const name of ["alpha", "beta"])
    await page.request.post("/api/skills", {
      headers,
      data: { name, content: `${name} one` },
    });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Manage skills" }).click();
  const library = page.getByRole("dialog", { name: "Skills" });
  await expect(library.getByLabel("Name", { exact: true })).toHaveValue(
    "alpha",
  );
  const history = library.locator(".skill-history");
  await history.getByText(/Version history/).click();
  await expect(history.getByRole("listitem")).toHaveText([/Version 1/]);
  // Saving a new version refreshes the open history.
  await library.getByLabel("Instructions", { exact: true }).fill("alpha two");
  await library.getByRole("button", { name: "Save", exact: true }).click();
  await expect(history.getByRole("listitem")).toHaveText([
    /Version 2/,
    /Version 1/,
  ]);
  await expect(history).not.toContainText("Loading");
  // Another skill shows its own history, still open.
  await library.getByRole("button", { name: /\/beta/ }).click();
  await expect(library.getByLabel("Name", { exact: true })).toHaveValue("beta");
  await expect(history.getByRole("listitem")).toHaveText([/Version 1/]);
  await expect(history).toContainText("Version history (version 1)");
});

test("on a phone, the Skills button opens a sheet over the chat, and Done returns to the message", async ({
  page,
  baseURL,
}) => {
  await page.request.post("/api/skills", {
    headers: { origin: baseURL! },
    data: { name: "write-tests", content: "Write a failing test first." },
  });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await page.getByRole("button", { name: GARDEN, exact: true }).first().click();
  const message = page.getByLabel("Message", { exact: true });
  await message.click();
  await page
    .locator(".composer")
    .getByRole("button", { name: "Skills", exact: true })
    .click();
  // The sheet covers the screen, the keyboard goes, and nothing shifts.
  const sheet = page.getByRole("group", { name: "Skills" });
  await expect(sheet).toBeVisible();
  expect(await sheet.boundingBox()).toEqual({
    x: 0,
    y: 0,
    width: 390,
    height: 800,
  });
  await expect(message).not.toBeFocused();
  await expect(
    page.getByRole("combobox", { name: "Find a skill" }),
  ).not.toBeFocused();
  expect(
    await page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.querySelector(".conversation")!.scrollLeft,
    ]),
  ).toEqual([390, 0]);
  await sheet.getByRole("option", { name: "/write-tests" }).click();
  await expect(
    sheet.getByRole("option", { name: "/write-tests, on" }),
  ).toBeVisible();
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(sheet).toBeHidden();
  await expect(message).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Turn off skill /write-tests" }),
  ).toBeVisible();
});

test("on a short phone screen, such as with the keyboard up, the sheet keeps its search in view and / suggests skills in one row", async ({
  page,
  baseURL,
}) => {
  for (const name of [
    "write-tests",
    "review-checklist",
    "release-steps",
    "migrate-db",
    "docs-style",
  ])
    await page.request.post("/api/skills", {
      headers: { origin: baseURL! },
      data: { name, content: `Do ${name} well.` },
    });
  await page.setViewportSize({ width: 390, height: 420 });
  await page.goto("/");
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await page.getByRole("button", { name: GARDEN, exact: true }).first().click();
  const message = page.getByLabel("Message", { exact: true });
  await message.click();
  await page
    .locator(".composer")
    .getByRole("button", { name: "Skills", exact: true })
    .click();
  const sheet = page.getByRole("group", { name: "Skills" });
  await expect(
    sheet.getByRole("combobox", { name: "Find a skill" }),
  ).toBeInViewport();
  // The chat behind it holds still while the sheet is open.
  const scroller = page.locator(".conversation-scroll");
  await expect(page.locator("html")).toHaveClass(/skill-sheet-open/);
  expect(await scroller.evaluate((el) => getComputedStyle(el).overflowY)).toBe(
    "hidden",
  );
  // Turning a skill on marks it in place; the list doesn't reorder.
  const names = () =>
    sheet
      .getByRole("option")
      .evaluateAll((rows) => rows.map((r) => r.getAttribute("aria-label")));
  const before = (await names()).map((n) => n?.replace(", on", ""));
  await sheet.getByRole("option", { name: "/release-steps" }).click();
  await expect(
    sheet.getByRole("option", { name: "/release-steps, on" }),
  ).toBeVisible();
  expect((await names()).map((n) => n?.replace(", on", ""))).toEqual(before);
  // No row looks picked except the one that is on.
  expect(
    await sheet
      .getByRole("option")
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe("rgba(0, 0, 0, 0)");
  // The list scrolls inside the sheet down to its last row.
  const last = sheet.getByRole("option", { name: "Manage skills…" });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(page.locator("html")).not.toHaveClass(/skill-sheet-open/);
  expect(await scroller.evaluate((el) => getComputedStyle(el).overflowY)).toBe(
    "auto",
  );
  // Typing / shows matches as one row of pills inside the message box.
  await message.pressSequentially("/re");
  const menu = page.getByRole("listbox", { name: "Skills" });
  const box = (await menu.boundingBox())!;
  const composer = (await page.locator(".composer").boundingBox())!;
  expect(box.height).toBeLessThan(50);
  expect(box.y).toBeGreaterThanOrEqual(composer.y);
  // The first pill isn't marked as if it were on; the one that's on is.
  const pill = (name: string) =>
    menu
      .getByRole("option", { name })
      .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await pill("/release-steps, on")).not.toBe("rgba(0, 0, 0, 0)");
  expect(await pill("/review-checklist")).toBe("rgba(0, 0, 0, 0)");
  await expect(
    menu.getByRole("option", { name: "/release-steps" }),
  ).toBeInViewport();
  await menu.getByRole("option", { name: "/review-checklist" }).click();
  await expect(
    page.getByRole("button", { name: "Turn off skill /review-checklist" }),
  ).toBeVisible();
  await expect(message).toHaveValue("");
});

test("quick skill choices are saved one at a time, so a slow earlier save can't drop a later one", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  for (const name of ["alpha", "beta"])
    await page.request.post("/api/skills", {
      headers,
      data: { name, content: `${name} instructions` },
    });
  // The first save is slow; saves sent together would land out of order.
  let saves = 0,
    inFlight = 0,
    most = 0;
  await page.route(/\/api\/sessions\/[^/]+$/, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    const first = saves++ === 0;
    inFlight++;
    most = Math.max(most, inFlight);
    if (first) await new Promise((done) => setTimeout(done, 600));
    try {
      await route.continue();
    } finally {
      inFlight--;
    }
  });
  await openGarden(page);
  await page
    .locator(".composer")
    .getByRole("button", { name: "Skills", exact: true })
    .click();
  const popover = page.locator(".skill-popover");
  await popover.getByRole("option", { name: "/alpha" }).click();
  await popover.getByRole("option", { name: "/beta" }).click();
  await expect(
    page.getByRole("button", { name: "Turn off skill /beta" }),
  ).toBeVisible();
  const state = async () => {
    const s = await (await page.request.get("/api/state")).json();
    const names = new Map(
      s.skills.map((k: { id: string; name: string }) => [k.id, k.name]),
    );
    return s.sessions
      .find((x: { title: string }) => x.title === GARDEN)
      .activeSkillIds.map((id: string) => names.get(id));
  };
  await expect.poll(state).toEqual(["alpha", "beta"]);
  expect(most).toBe(1);
  // Refreshes during the slow save never dropped the later choice.
  await expect(
    page.getByRole("button", { name: "Turn off skill /alpha" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Turn off skill /beta" }),
  ).toBeVisible();
});

test("importing over a skill other than the open one keeps the imported instructions", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  for (const name of ["alpha", "beta"])
    await page.request.post("/api/skills", {
      headers,
      data: { name, content: `${name} original` },
    });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Manage skills" }).click();
  const library = page.getByRole("dialog", { name: "Skills" });
  const name = library.getByLabel("Name", { exact: true });
  const instructions = library.getByLabel("Instructions", { exact: true });
  await expect(name).toHaveValue("alpha");
  await library.getByLabel("Import skill files").setInputFiles([
    {
      name: "SKILL.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("---\nname: beta\n---\nbeta imported"),
    },
  ]);
  await expect(name).toHaveValue("beta");
  await expect(instructions).toHaveValue("beta imported");
  await expect(library.getByRole("status")).toContainText(
    "Imported over /beta: save to make it version 2.",
  );
  // Whatever loads afterwards leaves the import in place.
  await page.waitForTimeout(300);
  await expect(instructions).toHaveValue("beta imported");
  const save = library.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(library.getByRole("status")).toHaveText("Saved version 2.");
  const skills = (await (await page.request.get("/api/skills")).json()) as {
    name: string;
    content: string;
    version: number;
  }[];
  expect(
    skills
      .map((k) => [k.name, k.content, k.version])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ).toEqual([
    ["alpha", "alpha original", 1],
    ["beta", "beta imported", 2],
  ]);
});

test("the composer and the session panel share one save queue, so a slow save from one can't undo the other", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  for (const name of ["alpha", "beta"])
    await page.request.post("/api/skills", {
      headers,
      data: { name, content: `${name} instructions` },
    });
  let saves = 0,
    inFlight = 0,
    most = 0;
  await page.route(/\/api\/sessions\/[^/]+$/, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    const first = saves++ === 0;
    inFlight++;
    most = Math.max(most, inFlight);
    if (first) await new Promise((done) => setTimeout(done, 800));
    try {
      await route.continue();
    } finally {
      inFlight--;
    }
  });
  await openGarden(page);
  // alpha from the composer, its save held up…
  await page
    .locator(".composer")
    .getByRole("button", { name: "Skills", exact: true })
    .click();
  await page
    .locator(".skill-popover")
    .getByRole("option", { name: "/alpha" })
    .click();
  await page.keyboard.press("Escape");
  // …then beta from the session panel while it is still saving.
  await page.getByRole("tab", { name: "Context", exact: true }).click();
  const panel = page.locator(".context-panel");
  await panel.locator(".session-skills > summary").click();
  await panel.getByRole("option", { name: "/beta" }).click();
  const names = async () => {
    const s = await (await page.request.get("/api/state")).json();
    const byId = new Map(
      s.skills.map((k: { id: string; name: string }) => [k.id, k.name]),
    );
    return s.sessions
      .find((x: { title: string }) => x.title === GARDEN)
      .activeSkillIds.map((id: string) => byId.get(id));
  };
  await expect.poll(names).toEqual(["alpha", "beta"]);
  expect(most).toBe(1);
  // Both controls show both skills on.
  await expect(panel.getByRole("option", { name: "/alpha, on" })).toBeVisible();
  await expect(panel.getByRole("option", { name: "/beta, on" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Turn off skill /alpha" }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Turn off skill /beta" }).first(),
  ).toBeVisible();
});

test("a message sent while a skill choice is still saving starts a turn that has the skill", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  await page.request.post("/api/skills", {
    headers,
    data: { name: "review-checklist", content: "Check tests." },
  });
  const state = await (await page.request.get("/api/state")).json();
  const sessionId = state.sessions.find(
    (s: { title: string }) => s.title === GARDEN,
  ).id;
  // The skill choice is slow to save; the message must wait for it.
  let saved = false;
  await page.route(/\/api\/sessions\/[^/]+$/, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    await new Promise((done) => setTimeout(done, 800));
    await route.continue();
    saved = true;
  });
  let claimed: { skills: string[] } | undefined,
    sentBeforeSaved = false;
  await page.route(/\/api\/sessions\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    sentBeforeSaved = !saved;
    const response = await route.fetch();
    // A worker claims the turn as soon as the message lands.
    claimed = await (
      await page.request.post("/api/test/claim", {
        headers,
        data: { sessionId },
      })
    ).json();
    await route.fulfill({ response });
  });
  await openGarden(page);
  const message = page.getByLabel("Message", { exact: true });
  await message.pressSequentially("/review");
  await message.press("Enter");
  await expect(
    page.getByRole("button", { name: "Turn off skill /review-checklist" }),
  ).toBeVisible();
  await message.pressSequentially("Please review");
  await message.press("Enter");
  await expect.poll(() => claimed).toBeTruthy();
  expect(sentBeforeSaved).toBe(false);
  expect(claimed!.skills).toEqual(["review-checklist"]);
});

test("while another skill loads, the editor can't be changed, so nothing typed is lost", async ({
  page,
  baseURL,
}) => {
  const headers = { origin: baseURL! };
  const ids: Record<string, string> = {};
  for (const name of ["alpha", "beta"])
    ids[name] = (
      await (
        await page.request.post("/api/skills", {
          headers,
          data: { name, content: `${name} original` },
        })
      ).json()
    ).id;
  let release = () => {};
  const loading = new Promise<void>((done) => (release = done));
  await page.route(new RegExp(`/api/skills/${ids.beta}$`), async (route) => {
    await loading;
    await route.continue();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Manage skills" }).click();
  const library = page.getByRole("dialog", { name: "Skills" });
  const instructions = library.getByLabel("Instructions", { exact: true });
  await expect(instructions).toHaveValue("alpha original");
  await library.getByRole("button", { name: /\/beta/ }).click();
  // alpha still shows while beta loads, but can't be edited, saved or deleted.
  await expect(instructions).toBeDisabled();
  await expect(library.getByRole("button", { name: "Delete" })).toBeDisabled();
  await expect(
    library.getByRole("button", { name: "Save", exact: true }),
  ).toBeDisabled();
  release();
  await expect(instructions).toHaveValue("beta original");
  await expect(instructions).toBeEnabled();
  await instructions.fill("beta edited");
  await library.getByRole("button", { name: "Save", exact: true }).click();
  await expect(library.getByRole("status")).toHaveText("Saved version 2.");
  const skills = (await (await page.request.get("/api/skills")).json()) as {
    name: string;
    content: string;
  }[];
  expect(Object.fromEntries(skills.map((k) => [k.name, k.content]))).toEqual({
    alpha: "alpha original",
    beta: "beta edited",
  });
});
