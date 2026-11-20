import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test, expect } from "./fixtures.ts";
import { createPasskeys } from "../../runner/passkeys.ts";
import { runPasskey } from "../../runner/adapters/passkeys.ts";
import { runnerProtocol } from "../../contract/runner-protocol.ts";
import { statementOf } from "../../runner/approvals.ts";
import {
  openValue,
  readCatalogue,
  sealThumbprint,
  sealValue,
} from "../../docs/operations/check.mjs";
import { operationsState } from "../operations-fake.ts";

// Passkeys bind to a name, never an address, so this worker runs at localhost.
test.use({ serverHost: "localhost" });

test("operations actions: a read runs from its form, and a passkey applies writes whose secrets only the app and this device open", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const runner = {
    Authorization: "Bearer browser-runner",
    "Content-Type": "application/json",
  };
  // This test plays the runner, and holds the app's sealing key as the app would.
  const vault = mkdtempSync(resolve(tmpdir(), "browser-actions-"));
  const passkeys = createPasskeys(vault, baseURL);
  const app = operationsState();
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
  /** Reports a job's output, as the runner does. */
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
    // A connected app that offers operations.
    const created = await (
      await request.post("/api/projects", {
        headers,
        data: {
          name: "Lyceum",
          sources: [
            {
              id: "lyceum",
              name: "acme/lyceum",
              profile: "git_source",
              remote: "https://github.com/acme/lyceum",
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
          data: { requestId: "lyceum", baseUrl: "https://lyceum.example/ops" },
        },
      )
    ).json();
    const mine = (operation: string) => (w: any) =>
      w.id === `resource:${made.id}` && w.operation === operation;
    const reportConnection = report;
    await reportConnection(await claim(mine("key")), {
      publicKey: "Q".repeat(43),
      keyId: "kid-q",
    });
    await reportConnection(await claim(mine("conformance")), {
      outcome: "ok",
      reachable: true,
      problems: [],
      contract: {
        format: "workbench-ops/1",
        app: "lyceum",
        capabilities: ["health", "operations"],
      },
    });
    await reportConnection(await claim(mine("health")), {
      outcome: "ok",
      status: "pass",
    });
    // The catalogue as the runner normalises it.
    const { catalogue } = readCatalogue(app.catalogue());
    await reportConnection(await claim(mine("catalogue")), {
      outcome: "ok",
      ...catalogue,
    });

    // Settings: add a passkey, which the runner verifies.
    await page.goto("/");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("region", { name: "Passkeys" });
    await settings.getByRole("button", { name: "Add passkey" }).click();
    const enrolling = await claim((w) => w.adapter === "passkeys");
    await report(
      enrolling,
      runPasskey(enrolling.operation, enrolling.input, passkeys),
    );
    await expect(
      settings
        .getByRole("list", { name: "Enrolled passkeys" })
        .getByRole("listitem"),
    ).toHaveCount(1, { timeout: 15_000 });
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Close dialog" })
      .click();

    await page
      .locator(".project-card", { hasText: "Lyceum" })
      .getByRole("button", { name: "Open Lyceum" })
      .click();
    await page.getByRole("tab", { name: "Operations", exact: true }).click();
    const panel = page.getByRole("tabpanel");
    await panel
      .getByRole("navigation", { name: "Operations views" })
      .getByRole("button", { name: /Actions/ })
      .click();
    const actions = panel.getByRole("region", { name: "Actions of Lyceum" });
    await expect(actions).toContainText("Search notes", { timeout: 15_000 });
    // An operation outside the subset is shown, not drawn.
    await expect(actions).toContainText("Can't be shown");
    await panel.getByLabel("Filter actions").fill("account");
    await expect(actions).not.toContainText("Search notes");
    await panel.getByLabel("Filter actions").fill("");

    // A read runs from its form; the runner's answer shows at once.
    const row = (title: string) =>
      actions.getByRole("listitem").filter({ hasText: title });
    await row("Search notes").getByRole("button", { name: "Open" }).click();
    const search = actions.getByRole("form", { name: "Search notes" });
    await search.getByLabel(/^q/).fill("kant");
    await search.getByRole("button", { name: "Run" }).click();
    const read = await claim((w) => w.operation === "read");
    expect([read.input.operation, read.input.query]).toEqual([
      "notes.search",
      "q=kant",
    ]);
    await report(read, {
      outcome: "ok",
      output: { notes: ["Kant lecture, room 3"] },
    });
    await expect(search.getByLabel("Output of Search notes")).toContainText(
      "Kant lecture, room 3",
      { timeout: 15_000 },
    );

    // Two writes into one batch: the password is typed only when applying.
    await row("Create an account")
      .getByRole("button", { name: "Open" })
      .click();
    const create = actions.getByRole("form", { name: "Create an account" });
    await expect(create).toContainText("Secret: you type it when applying");
    await create.getByLabel(/^username/).fill("maria");
    await create.getByLabel("Reason (optional)").fill("New moderator");
    await create.getByRole("button", { name: "Add to batch" }).click();
    await row("Mint a token").getByRole("button", { name: "Open" }).click();
    const mint = actions.getByRole("form", { name: "Mint a token" });
    await mint.getByLabel(/^account/).fill("1");
    await mint.getByRole("button", { name: "Add to batch" }).click();
    await actions.getByRole("button", { name: "Review 2 writes" }).click();
    const card = panel
      .getByRole("listitem", { name: "Actions for Lyceum" })
      .filter({ hasText: "maria" });
    await expect(card).toContainText("Type the secret fields to apply");

    // Review targets this batch even with another waiting on the same app.
    await mint.getByLabel(/^account/).fill("2");
    await mint.getByRole("button", { name: "Add to batch" }).click();
    await actions
      .getByRole("button", { name: "Review 1 write", exact: true })
      .click();
    await page.getByRole("button", { name: "Approvals, 2 waiting" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .locator(".approval-row")
      .filter({ hasText: "2 operations on Lyceum" })
      .getByRole("button", { name: "Review" })
      .click();
    await expect(card).toBeFocused();
    await expect(card).toBeInViewport();
    await page.goBack();
    await expect(
      page.getByRole("heading", { name: "Approvals" }),
    ).toBeVisible();
    await page.goForward();
    await expect(card).toBeFocused();
    await page.reload();
    await expect(card).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 720 });
    await panel
      .getByRole("listitem", { name: "Actions for Lyceum" })
      .filter({ hasText: "1 action for Lyceum" })
      .getByRole("button", { name: "Discard", exact: true })
      .click();
    const apply = card.getByRole("button", {
      name: "Apply 2 with passkey (1 can't be undone)",
    });
    // The optional secret can stay empty; it isn't sent.
    await expect(
      card.getByLabel("recovery for Create an account"),
    ).toHaveAttribute("placeholder", "Optional");
    const typo = "a password typed first";
    await card.getByLabel("password for Create an account").fill(typo);
    await expect(apply).toBeEnabled({ timeout: 15_000 });
    // Changing it takes back what was sealed before at once: Apply waits for
    // the new value, so it's what goes.
    const password = "correct horse battery staple";
    await card.getByLabel("password for Create an account").fill(password);
    await expect(apply).toBeDisabled();
    await apply.click();
    await expect(card).toContainText(
      /Applied, waiting for the runner|Running/,
      { timeout: 15_000 },
    );

    // The runner verifies the exact inputs, which carry the password sealed
    // to the app: the app's key opens it, and nothing on the way saw it.
    const job = await claim((w) => w.operation === "apply");
    const approval = job.approval;
    expect(
      passkeys.approve(approval.id, statementOf(approval), {
        ...approval.assertion,
        expiresAt: approval.expiresAt,
      }),
    ).toBe("start");
    expect(approval.sealKey).toBe(sealThumbprint(app.sealKey));
    const [createBody, mintBody] = approval.items.map((i: any) => i.input);
    expect(createBody.input.username).toBe("maria");
    expect(createBody.reason).toBe("New moderator");
    expect(createBody.input.password).not.toContain(password);
    expect(
      openValue(app.sealKey, createBody.input.password, {
        kid: app.sealKey.kid,
      }),
    ).toBe(password);
    expect(createBody.input).not.toHaveProperty("recovery");
    // The token goes back sealed to this device's one-time key.
    await report(job, {
      kind: "item",
      index: 0,
      status: "done",
      message: "Account maria created.",
      output: { id: 1 },
    });
    await report(job, {
      kind: "item",
      index: 1,
      status: "done",
      output: { id: 7 },
      sealed: { token: sealValue(mintBody.seal, "tok_live_42") },
    });
    await report(job, {
      kind: "finished",
      outcome: "ok",
    });
    const history = panel.getByRole("region", { name: "Actions history" });
    await expect(history).toContainText("Account maria created.", {
      timeout: 15_000,
    });
    const views = JSON.stringify(
      await (
        await request.get(`/api/projects/${created.id}/operations/batches`, {
          headers,
        })
      ).json(),
    );
    expect(views).not.toContain(password);
    expect(views).not.toContain("tok_live_42");
    const dropped = page.waitForResponse(
      (r) =>
        r.request().method() === "DELETE" &&
        new URL(r.url()).pathname.includes("/sealed/"),
    );
    await history.getByRole("button", { name: "Show token" }).click();
    const secret = history.getByLabel("Secret output");
    await expect(secret).toContainText("tok_live_42");
    await expect(secret).toContainText("Shown once");
    // The workbench drops the sealed value at once, but what's on screen stays
    // through the next refresh, until the owner says it's copied.
    expect((await dropped).ok()).toBe(true);
    await page.waitForResponse(
      (r) =>
        r.request().method() === "GET" &&
        new URL(r.url()).pathname === `/api/projects/${created.id}/operations`,
      { timeout: 15_000 },
    );
    await expect(secret).toContainText("tok_live_42");
    await secret.getByRole("button", { name: "I've copied it" }).click();
    await expect(history.getByLabel("Secret output")).toHaveCount(0);
    await expect(
      history.getByRole("button", { name: "Show token" }),
    ).toHaveCount(0);
    // Shown: once the page reloads, there's nothing left to show.
    await page.reload();
    await page.getByRole("tab", { name: "Operations", exact: true }).click();
    await panel
      .getByRole("navigation", { name: "Operations views" })
      .getByRole("button", { name: /Actions/ })
      .click();
    await expect(
      panel.getByRole("region", { name: "Actions history" }),
    ).toContainText("Account maria created.", { timeout: 15_000 });
    await expect(panel.getByRole("button", { name: "Show token" })).toHaveCount(
      0,
    );

    // At phone width the forms and the batch still fit.
    await page.setViewportSize({ width: 390, height: 800 });
    const width = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(width).toBeLessThanOrEqual(390);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
