import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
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
    const form = row.getByRole("form", { name: "Access on Larder" });
    // Its one resource is shown, and chosen by name once the project that
    // uses it is; everything the connection finds later is the owner's own,
    // visible, choice.
    const resources = form.getByRole("group", { name: "Resources" });
    await expect(
      resources.getByLabel("All of Larder, including any found later"),
    ).not.toBeChecked();
    await expect(resources.getByRole("checkbox")).toHaveCount(2);
    await expect(resources.getByRole("checkbox").nth(1)).not.toBeChecked();
    await form.getByLabel("Label a shelf", { exact: true }).check();
    await form.getByLabel("Run Label a shelf without asking").check();
    await form.getByLabel("Empty a shelf", { exact: true }).check();
    await expect(
      form.getByLabel("Run Empty a shelf without asking"),
    ).toBeDisabled();
    await expect(form).toContainText("Destructive: always asks you");
    await expect(
      form.getByLabel("Workspace automation Pantry rounds"),
    ).not.toBeChecked();
    await form.getByLabel("Turns in Larder").check();
    await expect(resources.getByRole("checkbox").nth(1)).toBeChecked();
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
    await expect(grant).toContainText("Without asking: shelf.label");

    // Narrowing takes away with no passkey, and the runner is told.
    await grant.getByRole("button", { name: "Change" }).click();
    await form.getByLabel("Run Label a shelf without asking").uncheck();
    await form
      .getByRole("button", { name: "Save: it only takes access away" })
      .click();
    const narrowed = await claim(
      (w) => w.adapter === "passkeys" && w.operation === "narrow",
    );
    expect(narrowed.input.scope.autoApprove).toEqual([]);
    await report(narrowed, runAccess("narrow", narrowed.input, access));
    await expect(grant).not.toContainText("Without asking");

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
    await expect(
      askedForm.getByLabel("Run Label a shelf without asking"),
    ).toBeChecked();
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
    await expect(newest).toContainText("Revoked", { timeout: 15_000 });

    // A Workspace automation uses none of the connection's resources, so
    // nothing is chosen for it: the owner must, and it's never all of them
    // by omission.
    await row.getByRole("button", { name: "Add access" }).click();
    await form.getByLabel("Workspace automation Pantry rounds").check();
    await expect(resources.getByRole("checkbox").nth(0)).not.toBeChecked();
    await expect(resources.getByRole("checkbox").nth(1)).not.toBeChecked();
    const sign = form.getByRole("button", { name: "Sign with passkey" });
    await expect(sign).toBeDisabled();
    await expect(form).toContainText(
      "Choose the resources it covers, or all of them, including any found later.",
    );
    await resources.getByRole("checkbox").nth(1).check();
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
