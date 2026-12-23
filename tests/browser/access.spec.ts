import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.ts";
import { createPasskeys } from "../../runner/passkeys.ts";
import { createAccess } from "../../runner/access.ts";
import { runAccess, runPasskey } from "../../runner/adapters/passkeys.ts";
import { runnerProtocol } from "../../contract/runner-protocol.ts";

// Passkeys bind to a name, never an address, so this worker runs at localhost.
test.use({ serverHost: "localhost" });

test("access: Settings signs access with a passkey, the runner verifies it, and revoking needs none", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const runner = {
    Authorization: "Bearer browser-runner",
    "Content-Type": "application/json",
  };
  // This test plays the runner, with the runner's own checks.
  const vault = mkdtempSync(resolve(tmpdir(), "browser-access-"));
  const passkeys = createPasskeys(vault, baseURL);
  const access = createAccess(vault, passkeys);
  const claimed: any[] = [];
  const claim = async (match: (w: any) => boolean) => {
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
          return claimed.some(match);
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    return claimed.splice(claimed.findIndex(match), 1)[0];
  };
  const report = (job: any, output: object) =>
    request.post(`/api/runner/jobs/${job.id}/report`, {
      headers: runner,
      data: { leaseToken: job.leaseToken, operation: job.operation, output },
    });
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    // A connected app whose catalogue offers a safe write and a destructive one.
    const created = await (
      await request.post("/api/projects", {
        headers,
        data: {
          name: "Larder",
          sources: [
            {
              id: "larder",
              name: "acme/larder",
              profile: "git_source",
              remote: "https://github.com/acme/larder",
            },
          ],
        },
      })
    ).json();
    const made = await (
      await request.post(
        `/api/projects/${created.id}/operations/make-operable`,
        {
          headers,
          data: { requestId: "larder", baseUrl: "https://larder.example/ops" },
        },
      )
    ).json();
    const mine = (operation: string) => (w: any) =>
      w.id === `resource:${made.id}` && w.operation === operation;
    await report(await claim(mine("key")), {
      publicKey: "R".repeat(43),
      keyId: "kid-r",
    });
    await report(await claim(mine("conformance")), {
      outcome: "ok",
      reachable: true,
      problems: [],
      contract: {
        format: "workbench-ops/1",
        app: "larder",
        capabilities: ["health", "operations"],
      },
    });
    await report(await claim(mine("health")), {
      outcome: "ok",
      status: "pass",
    });
    const field = { name: "value", kind: "string", required: true };
    await report(await claim(mine("catalogue")), {
      outcome: "ok",
      operations: [
        {
          id: "shelf.label",
          title: "Label a shelf",
          kind: "write",
          reversible: true,
          destructive: false,
          fields: [field],
        },
        {
          id: "shelf.empty",
          title: "Empty a shelf",
          kind: "write",
          reversible: false,
          destructive: true,
          fields: [field],
        },
      ],
    });

    // A Workspace automation, which access names as the Workspace's.
    const { projects } = await (await request.get("/api/state")).json();
    const workspaceId = projects.find((p: { scope?: string }) => p.scope).id;
    expect(
      (
        await request.post("/api/automations", {
          headers,
          data: {
            projectId: workspaceId,
            name: "Pantry rounds",
            trigger: { kind: "schedule.fired" },
            schedule: { cron: "0 6 * * *", tz: "UTC" },
            action: { prompt: "Check the shelves" },
            grant: "build",
          },
        })
      ).status(),
    ).toBe(200);

    // Settings: a passkey first, which the runner verifies.
    await page.goto("/");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const keys = page.getByRole("region", { name: "Passkeys" });
    await keys.getByRole("button", { name: "Add passkey" }).click();
    const enrolled = await claim((w) => w.adapter === "passkeys");
    await report(
      enrolled,
      runPasskey(enrolled.operation, enrolled.input, passkeys),
    );
    await expect(keys.getByRole("status")).toContainText(
      "The runner verified it",
      { timeout: 15_000 },
    );
    await page.reload();
    await page.getByRole("button", { name: "Settings", exact: true }).click();

    // Access on the app's connection: a write that may run on its own for
    // the project's turns, and a destructive one that always asks.
    const section = page.getByRole("region", { name: "Access" });
    const row = section.getByRole("listitem").filter({ hasText: "Larder" });
    await expect(row).toContainText("Only what's built in");
    await row.getByRole("button", { name: "Add access" }).click();
    // The form is a page of its own: the rest of Accounts is out of the way.
    await expect(
      section.getByRole("heading", { name: "Add access to Larder" }),
    ).toBeFocused();
    await expect(keys).toBeHidden();
    const form = section.getByRole("form", { name: "Access on Larder" });
    const sign = form.getByRole("button", { name: "Sign with passkey" });
    await expect(form).toContainText(
      "Choose the projects or automations it's for.",
    );
    await expect(sign).toBeDisabled();
    // Its resources follow the projects it's for; everything the connection
    // finds later is the owner's own, visible, choice.
    const resources = form.getByRole("group", {
      name: "Resources",
      exact: true,
    });
    await expect(
      resources.getByLabel("All of Larder, including any added later"),
    ).not.toBeChecked();
    await expect(
      resources.getByLabel("Those linked to what I chose above"),
    ).toBeChecked();
    // One choice for each write; a destructive one can't run without asking.
    await form.getByLabel("Label a shelf").selectOption("Without asking");
    const empty = form.getByLabel("Empty a shelf");
    await expect(empty.getByRole("option")).toHaveText([
      "Not allowed",
      "Ask me each time",
    ]);
    await empty.selectOption("Ask me each time");
    await expect(form).toContainText("Destructive: always asks you");
    await expect(
      form.getByLabel("Pantry rounds · Workspace"),
    ).not.toBeChecked();
    await form
      .getByRole("group", { name: "Projects" })
      .getByLabel("Larder")
      .check();
    // What's about to be signed, in words.
    await expect(form).toContainText("Work in “Larder” can");
    await expect(form).toContainText("Asks you each time: “Empty a shelf”.");
    await expect(form).toContainText("Runs without asking: “Label a shelf”.");
    await form.getByRole("button", { name: "Sign with passkey" }).click();
    // The runner checks the signature over exactly what was signed.
    const signed = await claim(
      (w) => w.adapter === "passkeys" && w.operation === "grant",
    );
    expect(signed.input.grant.scope.autoApprove).toEqual(["shelf.label"]);
    expect(signed.input.grant.scope.resources).toEqual([
      { id: made.id, address: "https://larder.example/ops" },
    ]);
    expect(signed.input.grant.scope.to).toEqual({
      projects: [created.id],
      automations: [],
    });
    const verdict = runAccess("grant", signed.input, access);
    expect(verdict).toEqual({ ok: true });
    await report(signed, verdict);
    await expect(section.getByRole("status")).toContainText(
      "Access on Larder is active.",
      { timeout: 15_000 },
    );
    const grant = row.locator(".access-grant");
    await expect(grant).toContainText("Active");
    await expect(grant).toContainText("Runs without asking: “Label a shelf”.");

    // Narrowing takes away with no passkey, and the runner is told.
    await grant.getByRole("button", { name: "Change" }).click();
    // Nothing to save until something changes.
    const save = form.getByRole("button", { name: "Save" });
    await expect(save).toBeDisabled();
    await form.getByLabel("Label a shelf").selectOption("Ask me each time");
    await expect(form).toContainText("so it needs no passkey");
    await save.click();
    const narrowed = await claim(
      (w) => w.adapter === "passkeys" && w.operation === "narrow",
    );
    expect(narrowed.input.scope.autoApprove).toEqual([]);
    await report(narrowed, runAccess("narrow", narrowed.input, access));
    await expect(grant).not.toContainText("Runs without asking");

    // A Workspace turn asks for access; the owner signs it from the inbox.
    const state = await (await request.get("/api/state")).json();
    const workspace = state.projects.find((p: any) => p.scope === "workspace");
    const session = await (
      await request.post("/api/sessions", {
        headers,
        data: {
          projectId: workspace.id,
          prompt: "Ask for access",
          mode: "build",
          requestId: "access-ask",
        },
      })
    ).json();
    const execution = await (
      await request.post("/api/test/lease", {
        headers,
        data: { sessionId: session.id },
      })
    ).json();
    const asked = await request.post(
      `/api/worker/executions/${execution.id}/workspace`,
      {
        headers: { Authorization: "Bearer browser-worker" },
        data: {
          leaseToken: execution.leaseToken,
          action: "connection_propose",
          input: {
            projectId: created.id,
            kind: "access",
            connectionId: made.connectionId,
            writes: ["shelf.label"],
            autoApprove: ["shelf.label"],
            reason: "To label new shelves as they arrive.",
          },
        },
      },
    );
    expect(asked.ok(), await asked.text()).toBe(true);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Approvals, 1 waiting" }).click();
    const waiting = page
      .locator(".approval-row")
      .filter({ hasText: "Access to" });
    await expect(waiting).toContainText("To label new shelves");
    await expect(waiting).toContainText("Needs your passkey");
    await waiting.getByRole("button", { name: "Review" }).click();
    // Settings opens at the request, ready to sign as asked or changed.
    const askedForm = page
      .getByRole("region", { name: "Access" })
      .getByRole("form", { name: "Access on Larder" });
    await expect(askedForm).toContainText("Asked for by work in Larder");
    await expect(askedForm.getByLabel("Label a shelf")).toHaveValue("auto");
    await askedForm.getByRole("button", { name: "Sign with passkey" }).click();
    const answered = await claim(
      (w) => w.adapter === "passkeys" && w.operation === "grant",
    );
    expect(answered.input.grant.scope.autoApprove).toEqual(["shelf.label"]);
    await report(answered, runAccess("grant", answered.input, access));
    await expect(section.getByRole("status")).toContainText(
      "Access on Larder is active.",
      { timeout: 15_000 },
    );
    await expect(section.getByText("Asked for", { exact: true })).toHaveCount(
      0,
    );
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Approvals", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Settings", exact: true }).click();

    // Revoking needs no passkey either.
    const newest = row.locator(".access-grant").first();
    page.once("dialog", (d) => void d.accept());
    await newest.getByRole("button", { name: "Revoke" }).click();
    const revoked = await claim(
      (w) => w.adapter === "passkeys" && w.operation === "narrow",
    );
    expect(revoked.input.revoked).toBe(true);
    await report(revoked, runAccess("narrow", revoked.input, access));
    // Once the runner knows, it folds away with what ended.
    const ended = row.locator("details");
    await expect(ended).toContainText("Ended in the last week", {
      timeout: 15_000,
    });
    await ended.locator("summary").click();
    await expect(ended).toContainText("Revoked");

    // A Workspace automation uses none of the connection's resources, so
    // nothing is chosen for it: the owner must, and it's never all of them
    // by omission.
    await row.getByRole("button", { name: "Add access" }).click();
    await form.getByLabel("Pantry rounds · Workspace").check();
    await expect(resources).toContainText("None are linked");
    await expect(sign).toBeDisabled();
    await expect(form).toContainText(
      "Choose the resources it covers, or all of them, including any found later.",
    );
    await resources.getByLabel("Only the ones I choose").check();
    await expect(resources.getByRole("checkbox")).toHaveCount(1);
    await expect(resources.getByRole("checkbox")).not.toBeChecked();
    await resources.getByRole("checkbox").check();
    // Larder's app offers no reads to grant, so there must be a write.
    await form.getByLabel("Label a shelf").selectOption("Ask me each time");
    await expect(form).not.toContainText("Choose the resources it covers");
    await expect(sign).toBeEnabled();
    await sign.click();
    const chosen = await claim(
      (w) => w.adapter === "passkeys" && w.operation === "grant",
    );
    expect(chosen.input.grant.scope.resources).toEqual([
      { id: made.id, address: "https://larder.example/ops" },
    ]);
    expect(chosen.input.grant.scope.to.projects).toEqual([]);
    expect(chosen.input.grant.scope.to.automations).toHaveLength(1);
    await report(chosen, runAccess("grant", chosen.input, access));
    await expect(section.getByRole("status")).toContainText(
      "Access on Larder is active.",
      { timeout: 15_000 },
    );
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

/** Accounts with one GitHub connection, as the server would list it. */
async function listed(page: Page, projects: { id: string }[]) {
  const at = new Date().toISOString();
  const scope = {
    resources: [{ id: "r1" }],
    reads: ["workflow_runs"],
    writes: ["create_tag"],
    autoApprove: [],
    to: { projects: [projects[0].id], automations: ["a1"] },
  };
  const grant = {
    connectionId: "gh",
    connectionName: "GitHub",
    adapter: "github-repos",
    credential: "",
    signed: scope,
    scope,
    expiresAt: new Date(Date.now() + 40 * 86400_000).toISOString(),
    status: "active",
    version: 0,
    runnerVersion: 0,
    syncing: false,
    renewable: false,
    createdAt: at,
    updatedAt: at,
  };
  await page.route("**/api/passkeys", (route) =>
    route.fulfill({
      json: {
        passkeys: [
          { id: "k", credentialId: "a", name: "Laptop", createdAt: at },
        ],
        jobs: [],
      },
    }),
  );
  await page.route("**/api/access", (route) =>
    route.fulfill({
      json: {
        connections: [
          {
            id: "gh",
            name: "GitHub",
            adapter: "github-repos",
            credential: "",
            resources: [
              "larder",
              "orchard",
              "a-repository-with-a-long-name",
            ].map((name, i) => ({
              id: `r${i + 1}`,
              name: `${name} · acme`,
              projects: i < 2 ? [projects[0].id] : [],
            })),
            reads: [
              { id: "tags", title: "Tags", builtIn: true },
              { id: "workflows", title: "Workflows" },
              { id: "workflow_runs", title: "Workflow runs" },
            ],
            writes: [
              { id: "create_tag", title: "Create tag" },
              {
                id: "delete_tag",
                title: "Delete tag",
                alwaysAsks: "Destructive: always asks you",
              },
            ],
          },
        ],
        automations: [
          { id: "a1", name: "Nightly triage", projectId: projects[0].id },
        ],
        grants: [
          { ...grant, id: "g1" },
          { ...grant, id: "g2", status: "revoked", revokedAt: at },
        ],
        requests: [],
      },
    }),
  );
}

for (const phone of [false, true])
  test(`access: choices line up with their words and fit ${phone ? "a phone" : "a desktop"}`, async ({
    page,
    request,
  }) => {
    if (phone) await page.setViewportSize({ width: 375, height: 700 });
    const { projects } = await (await request.get("/api/state")).json();
    await listed(
      page,
      projects.filter((p: { scope?: string }) => !p.scope),
    );
    await page.goto("/");
    if (phone)
      await page
        .getByRole("button", { name: /^Open navigation|menu/i })
        .first()
        .click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    if (phone) await page.getByRole("tab", { name: "Accounts" }).click();
    const section = page.getByRole("region", { name: "Access" });
    const grant = section.locator(".access-grant").first();
    await expect(grant).toContainText(
      /and the automation “Nightly triage · .+” can/,
    );
    await expect(grant).toContainText(
      "read “Workflow runs” on “larder · acme”.",
    );
    await section.getByRole("button", { name: "Add access" }).click();
    const form = section.getByRole("form", { name: "Access on GitHub" });
    await expect(form).toContainText("Always available, without access: Tags.");
    await form.getByLabel("All projects, including new ones").check();
    await expect(form).toContainText("“larder · acme”, “orchard · acme”");
    await form.getByLabel("Only the ones I choose").check();
    await expect(form.getByLabel("larder · acme")).toBeChecked();
    await expect(
      form.getByLabel("a-repository-with-a-long-name"),
    ).not.toBeChecked();
    await form.getByLabel("Only what I choose").check();
    await expect(form.getByLabel("Tags")).toHaveCount(0);
    // Each box is small and beside the first line of its words.
    const wrong = await form.evaluate((el) =>
      [...el.querySelectorAll("label")]
        .filter((label) => {
          const box = label.querySelector("input")!.getBoundingClientRect(),
            words = label.querySelector("span")!.getBoundingClientRect();
          return (
            box.width > 20 ||
            words.left < box.right ||
            Math.abs(words.top - box.top) > 2
          );
        })
        .map((label) => label.textContent),
    );
    expect(wrong).toEqual([]);
    const panel = page.locator(".settings-panel");
    expect(
      await panel.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(0);
    // The button that signs stays in view wherever the page is scrolled.
    await panel.evaluate((el) => (el.scrollTop = 0));
    await expect(
      form.getByRole("button", { name: "Sign with passkey" }),
    ).toBeInViewport({ ratio: 1 });
    // Back leads to the list, at the connection it was for.
    await page.getByRole("button", { name: "Accounts", exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(
      section.getByRole("button", { name: "Add access" }),
    ).toBeFocused();
    // Adding to access says it needs a passkey, keeping its expiry.
    await grant.getByRole("button", { name: "Change" }).click();
    await expect(form.getByLabel("How long it lasts")).toHaveValue("keep");
    await form.getByLabel("Workflows").check();
    await expect(form).toContainText("so it needs your passkey");
  });

test("access: a refresh never changes what's being signed, and grants are told apart", async ({
  page,
  request,
}) => {
  await page.clock.install();
  const { projects } = await (await request.get("/api/state")).json();
  await listed(
    page,
    projects.filter((p: { scope?: string }) => !p.scope),
  );
  // Two grants alike but for the last of their five repositories.
  const names = ["ash", "birch", "cedar", "dogwood", "elm", "fir"];
  let linked = 5;
  let served = 0;
  await page.route("**/api/access", async (route) => {
    const at = new Date().toISOString();
    const grant = (id: string, last: number) => ({
      id,
      connectionId: "gh",
      connectionName: "GitHub",
      scope: {
        resources: [0, 1, 2, 3, last].map((i) => ({ id: `r${i}` })),
        reads: "*",
        writes: [],
        autoApprove: [],
        to: { projects: "*", automations: [] },
      },
      expiresAt: new Date(Date.now() + 40 * 86400_000).toISOString(),
      status: "active",
      updatedAt: at,
    });
    await route.fulfill({
      json: {
        connections: [
          {
            id: "gh",
            name: "GitHub",
            adapter: "github-repos",
            credential: "",
            resources: names.map((name, i) => ({
              id: `r${i}`,
              name,
              projects: i < linked ? ["p"] : [],
            })),
            reads: [{ id: "workflows", title: "Workflows" }],
            writes: [],
          },
        ],
        automations: [],
        grants: [grant("g1", 4), grant("g2", 5)],
        requests: [],
      },
    });
    served++;
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const section = page.getByRole("region", { name: "Access" });
  const grants = section.locator(".access-grant");
  await expect(grants.nth(0)).toContainText("“cedar”, “dogwood” and “elm”.");
  await expect(grants.nth(1)).toContainText("“cedar”, “dogwood” and “fir”.");
  // Revoking names what's revoked.
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await grants.nth(1).getByRole("button", { name: "Revoke" }).click();
  expect(asked).toContain("“cedar”, “dogwood” and “fir”.");

  await section.getByRole("button", { name: "Add access" }).click();
  const form = section.getByRole("form", { name: "Access on GitHub" });
  await form.getByLabel("All projects, including new ones").check();
  const five = "“ash”, “birch”, “cedar”, “dogwood”, “elm”";
  const note = form.getByText(five);
  await expect(note).toHaveText(five);
  // Another is linked while the owner reviews: it isn't in what they sign.
  linked = 6;
  const before = served;
  await page.clock.fastForward(11_000);
  await expect.poll(() => served).toBeGreaterThan(before);
  await page.clock.runFor(500);
  await expect(note).toHaveText(five);
  // Opened again, it is, for them to see.
  await section.getByRole("button", { name: "Cancel" }).click();
  await section.getByRole("button", { name: "Add access" }).click();
  await form.getByLabel("All projects, including new ones").check();
  await expect(form.getByText(five)).toHaveText(`${five}, “fir”`);
});

test("access: a write no longer offered can't be set to run without asking", async ({
  page,
  request,
}) => {
  const { projects } = await (await request.get("/api/state")).json();
  await listed(
    page,
    projects.filter((p: { scope?: string }) => !p.scope),
  );
  const grant = (id: string, autoApprove: string[]) => ({
    id,
    connectionId: "gh",
    connectionName: "GitHub",
    scope: {
      resources: "*",
      reads: "*",
      writes: ["old_write"],
      autoApprove,
      to: { projects: "*", automations: [] },
    },
    expiresAt: new Date(Date.now() + 5 * 86400_000).toISOString(),
    status: "active",
    renewable: true,
    updatedAt: new Date().toISOString(),
  });
  await page.route("**/api/access", (route) =>
    route.fulfill({
      json: {
        connections: [
          {
            id: "gh",
            name: "GitHub",
            adapter: "github-repos",
            credential: "",
            resources: [],
            reads: [{ id: "workflows", title: "Workflows" }],
            writes: [],
          },
        ],
        automations: [],
        grants: [grant("g1", []), grant("g2", ["old_write"])],
        requests: [],
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const section = page.getByRole("region", { name: "Access" });
  const grants = section.locator(".access-grant");
  const write = section.getByLabel("old_write (no longer offered)");
  await grants.nth(0).getByRole("button", { name: "Change" }).click();
  await expect(write.getByRole("option")).toHaveText([
    "Not allowed",
    "Ask me each time",
  ]);
  await section.getByRole("button", { name: "Cancel" }).click();
  // One that ran without asking can't be signed again as it was.
  await grants.nth(1).getByRole("button", { name: "Renew" }).click();
  const sign = section.getByRole("button", { name: "Sign with passkey" });
  await expect(section).toContainText("can't run without asking now");
  await expect(sign).toBeDisabled();
  await write.selectOption("Ask me each time");
  await expect(sign).toBeEnabled();
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, viewport: { width: 375, height: 700 } });
  test("access: a swipe goes back to Accounts, then to the list", async ({
    page,
    request,
  }) => {
    const { projects } = await (await request.get("/api/state")).json();
    await listed(
      page,
      projects.filter((p: { scope?: string }) => !p.scope),
    );
    await page.goto("/");
    await page
      .getByRole("button", { name: /^Open navigation|menu/i })
      .first()
      .click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Accounts" }).click();
    const section = page.getByRole("region", { name: "Access" });
    await section.getByRole("button", { name: "Add access" }).click();
    const form = section.getByRole("form");
    await expect(form).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, x?: number) =>
      cdp.send("Input.dispatchTouchEvent", {
        type: type as "touchStart",
        touchPoints: x === undefined ? [] : [{ x, y: 350 }],
      });
    const swipe = async (to: number) => {
      await touch("touchStart", 60);
      for (let i = 1; i <= 8; i++)
        await touch("touchMove", 60 + ((to - 60) * i) / 8);
    };
    // Midway, the page follows the finger, and the list isn't what's under it.
    await swipe(300);
    expect((await form.boundingBox())!.x).toBeGreaterThan(100);
    await expect(page.locator(".settings-nav")).toBeHidden();
    await touch("touchEnd");
    await expect(form).toHaveCount(0);
    const add = section.getByRole("button", { name: "Add access" });
    await expect(add).toBeInViewport({ ratio: 1 });
    await swipe(300);
    await touch("touchEnd");
    await expect(page.locator(".settings-nav")).toBeVisible();
    await expect(page.locator(".settings-panel")).toBeHidden();
    // Accounts opens again as itself.
    await page.getByRole("tab", { name: "Accounts" }).click();
    await expect(add).toBeVisible();
    await expect(form).toHaveCount(0);
  });
});

test("access: operations and resources that share a name are told apart everywhere", async ({
  page,
  request,
}) => {
  const { projects } = await (await request.get("/api/state")).json();
  await listed(
    page,
    projects.filter((p: { scope?: string }) => !p.scope),
  );
  const scope = (write: string, resource: string) => ({
    resources: [{ id: resource }],
    reads: [],
    writes: [write],
    autoApprove: [write],
    to: { projects: "*", automations: [] },
  });
  const grant = (id: string, write: string, resource: string) => ({
    id,
    connectionId: "app",
    connectionName: "Larder",
    scope: scope(write, resource),
    expiresAt: new Date(Date.now() + 40 * 86400_000).toISOString(),
    status: "active",
    updatedAt: new Date().toISOString(),
  });
  await page.route("**/api/access", (route) =>
    route.fulfill({
      json: {
        connections: [
          {
            id: "app",
            name: "Larder",
            adapter: "ops-app",
            credential: "",
            resources: ["r1", "r2"].map((id) => ({
              id,
              name: "Shop",
              projects: ["p"],
            })),
            reads: [{ id: "summary", title: "everything" }],
            writes: [
              { id: "restart_test", title: "Restart" },
              { id: "restart_live", title: "Restart" },
              // Reads as the one above does with its id.
              { id: "other", title: "Restart (restart_live)" },
              // Reads as the id of one no longer offered.
              { id: "new", title: "old_write" },
            ],
          },
        ],
        automations: [],
        grants: [
          grant("g1", "restart_test", "r1"),
          grant("g2", "restart_live", "r2"),
          grant("g3", "other", "r2"),
          grant("g4", "new", "r2"),
          grant("g5", "old_write", "r2"),
          ...[["summary"], "*"].map((reads, i) => {
            const g = grant(`g${6 + i}`, "new", "r2");
            return { ...g, scope: { ...g.scope, reads } };
          }),
        ],
        requests: [
          {
            id: "q1",
            connectionId: "app",
            projectId: "p",
            reason: "To restart it",
            scope: scope("restart_live", "r2"),
          },
        ],
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const section = page.getByRole("region", { name: "Access" });
  const live = "Runs without asking: “Restart (restart_live)”.";
  await expect(
    section.getByRole("group", { name: "Request q1" }),
  ).toContainText(live);
  const first = section.getByRole("group", { name: "Access g1" });
  await expect(first).toContainText("on “Shop (r1)”.");
  await expect(first).toContainText("“Restart (restart_test)”.");
  const second = section.getByRole("group", { name: "Access g2" });
  await expect(second).toContainText("on “Shop (r2)”.");
  await expect(second).toContainText(live);
  for (const [id, name] of [
    ["g3", "Restart (restart_live) (other)"],
    ["g4", "old_write (new)"],
    ["g5", "old_write (no longer offered)"],
  ])
    await expect(
      section.getByRole("group", { name: `Access ${id}` }),
    ).toContainText(`Runs without asking: “${name}”.`);
  await expect(section.getByRole("group", { name: "Access g6" })).toContainText(
    "can read “everything” on",
  );
  await expect(section.getByRole("group", { name: "Access g7" })).toContainText(
    "can read everything on",
  );
  let asked = "";
  page.once("dialog", (d) => {
    asked = d.message();
    void d.dismiss();
  });
  await second.getByRole("button", { name: "Revoke" }).click();
  expect(asked).toContain(live);
  // Choosing and signing name them the same way.
  await second.getByRole("button", { name: "Change" }).click();
  await expect(
    section.getByLabel("Restart (restart_live)", { exact: true }),
  ).toHaveValue("auto");
  await expect(section.getByLabel("Restart (restart_test)")).toHaveValue("no");
  await expect(section.locator(".access-summary")).toContainText(live);
});
