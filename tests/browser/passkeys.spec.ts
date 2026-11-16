import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test, expect } from "./fixtures.ts";
import { createPasskeys } from "../../runner/passkeys.ts";
import { runPasskey } from "../../runner/adapters/passkeys.ts";
import { runnerProtocol } from "../../contract/runner-protocol.ts";
import { applyStatement } from "../../contract/approvals.ts";
import { bodyHash } from "../../docs/operations/check.mjs";

/** The statement a runner rebuilds from a batch's requests. */
const statementOf = (work: any) =>
  applyStatement({
    batchId: work.batchId,
    baseUrl: work.baseUrl,
    items: work.requests.map((r: any) => ({
      index: r.index,
      path: r.path,
      bdh: bodyHash(r.body),
    })),
    ...(work.sealKey && { sealKey: work.sealKey }),
    expiresAt: work.approval.expiresAt,
  });

// Passkeys bind to a name, never an address, so this worker runs at localhost.
test.use({ serverHost: "localhost" });

test("operations queues: a passkey from Settings applies decisions, and the runner verifies exactly what it sends", async ({
  baseURL,
  browser,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const runner = {
    Authorization: "Bearer browser-runner",
    "Content-Type": "application/json",
  };
  // This test plays the runner, with the runner's own passkey checks.
  const vault = mkdtempSync(resolve(tmpdir(), "browser-passkeys-"));
  const passkeys = createPasskeys(vault, baseURL);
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
  /** The runner's part in a passkey request: verify, store, report. */
  const verifyPasskey = async () => {
    const job = await claim((w) => w.adapter === "passkeys");
    const result = runPasskey(job.operation, job.input, passkeys);
    await report(job, result);
    return result;
  };

  /** A device of its own, with a platform passkey authenticator. */
  const authenticator = async (on: typeof page) => {
    const cdp = await on.context().newCDPSession(on);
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
  };

  try {
    await authenticator(page);

    // A connected app that offers a queue.
    const created = await (
      await request.post("/api/projects", {
        headers,
        data: {
          name: "Agora",
          repositories: [
            {
              id: "agora",
              name: "acme/agora",
              remote: "https://github.com/acme/agora",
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
          data: { requestId: "agora", baseUrl: "https://agora.example/ops" },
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
        app: "agora",
        capabilities: ["health", "queues"],
      },
    });
    await reportConnection(await claim(mine("health")), {
      outcome: "ok",
      status: "pass",
    });
    const pair = (id: string, a: string, b: string) => ({
      id,
      title: `${a} / ${b}`,
      fields: [{ label: "Similarity", value: "0.91" }],
      sections: [
        { title: "First", fields: [{ label: "Title", value: a }] },
        { title: "Second", fields: [{ label: "Title", value: b }] },
      ],
      actions: [
        { id: "merge", label: "Merge", reversible: false },
        { id: "reject", label: "Not duplicates", reversible: false },
      ],
    });
    await reportConnection(await claim(mine("queues")), {
      outcome: "ok",
      queues: [
        {
          id: "duplicates",
          title: "Possible duplicates",
          open: 3,
          items: [
            pair("pair-1", "Kant lecture", "Lecture on Kant"),
            pair("pair-2", "Spinoza group", "Plato group"),
            pair("pair-3", '<img src=x onerror="alert(1)">', "Unsure"),
          ],
        },
      ],
    });

    // Settings: add a passkey, which the runner verifies, then try it.
    await page.goto("/");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("region", { name: "Passkeys" });
    // The name field lines up with the buttons beside it.
    const field = (await settings.getByLabel("Name").boundingBox())!;
    const button = (await settings
      .getByRole("button", { name: "Add passkey" })
      .boundingBox())!;
    expect(
      Math.abs(field.y + field.height - (button.y + button.height)),
    ).toBeLessThan(1);
    expect(Math.abs(field.height - button.height)).toBeLessThan(1);
    await settings.getByRole("button", { name: "Add passkey" }).click();
    expect((await verifyPasskey()).ok).toBe(true);
    await expect(settings.getByRole("status")).toContainText(
      "The runner verified it",
      {
        timeout: 15_000,
      },
    );
    await expect(
      settings
        .getByRole("list", { name: "Enrolled passkeys" })
        .getByRole("listitem"),
    ).toHaveCount(1, { timeout: 15_000 });
    await settings.getByRole("button", { name: "Try" }).click();
    expect((await verifyPasskey()).ok).toBe(true);
    await expect(settings.getByRole("status")).toContainText(
      "Verified by the runner",
      {
        timeout: 15_000,
      },
    );

    // Another device, such as a PC that can't reach the phone's passkey: its
    // new passkey waits, and the phone approves it from its own Settings.
    const pc = await browser.newContext();
    try {
      await pc.addCookies(await page.context().cookies());
      const desk = await pc.newPage();
      await authenticator(desk);
      await desk.goto(`${baseURL}/`);
      await desk.getByRole("button", { name: "Settings", exact: true }).click();
      const deskSettings = desk.getByRole("region", { name: "Passkeys" });
      await deskSettings.getByLabel("Name").fill("Windows");
      await deskSettings.getByRole("button", { name: "Add passkey" }).click();
      const waiting = deskSettings.getByRole("group", {
        name: "Waiting for approval",
      });
      await expect(waiting).toContainText("Approve “Windows”", {
        timeout: 15_000,
      });
      const code = (await waiting.locator(".passkey-code").textContent())!;
      expect(code).toMatch(/^\d{3} \d{3}$/);
      const asking = settings.getByRole("listitem", {
        name: "Windows waiting for approval",
      });
      await expect(asking).toContainText(code, { timeout: 15_000 });
      await asking.getByRole("button", { name: "Approve" }).click();
      expect((await verifyPasskey()).ok).toBe(true);
      await expect(settings.getByRole("status")).toContainText(
        "Added Windows. The runner verified it.",
        { timeout: 15_000 },
      );
      await expect(deskSettings.getByRole("status")).toContainText(
        "Passkey added",
        { timeout: 15_000 },
      );
      await expect(waiting).toHaveCount(0);
      await expect(
        settings
          .getByRole("list", { name: "Enrolled passkeys" })
          .getByRole("listitem"),
      ).toHaveCount(2, { timeout: 15_000 });
    } finally {
      await pc.close();
    }
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Close dialog" })
      .click();

    // The project's queue: choose decisions, review them, apply with the passkey.
    await page
      .locator(".project-card", { hasText: "Agora" })
      .getByRole("button", { name: "Open Agora" })
      .click();
    await page.getByRole("tab", { name: "Operations", exact: true }).click();
    const panel = page.getByRole("tabpanel");
    await panel
      .getByRole("navigation", { name: "Operations views" })
      .getByRole("button", { name: /Queues/ })
      .click();
    const queue = panel.getByRole("region", { name: "Possible duplicates" });
    const items = queue.getByRole("list", {
      name: "Items in Possible duplicates",
    });
    await expect(items.getByRole("listitem")).toHaveCount(3, {
      timeout: 15_000,
    });
    // A planted tag stays text.
    await expect(items).toContainText('<img src=x onerror="alert(1)">');
    await items.getByRole("button", { name: "Details" }).first().click();
    await expect(items.getByLabel("Second").first()).toContainText(
      "Lecture on Kant",
    );
    await queue
      .getByLabel("Decision for Kant lecture / Lecture on Kant")
      .selectOption("merge");
    await queue
      .getByLabel("Decision for Spinoza group / Plato group")
      .selectOption("reject");
    await queue.getByLabel(/Decision for <img/).selectOption("leave");
    await queue.getByLabel("Reason (optional)").fill("Checked by hand");
    await queue.getByRole("button", { name: "Review 3 decisions" }).click();
    const card = panel.getByRole("listitem", {
      name: "Batch on Possible duplicates",
    });
    await expect(card).toContainText("Waiting for Apply");
    await expect(card).toContainText("2 of these can't be undone");
    await expect(card).toContainText("Reason: Checked by hand");
    // The inbox lists it beside the Workspace's proposals and opens it here.
    await page.getByRole("button", { name: "Approvals, 1 waiting" }).click();
    const row = page.locator(".approval-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(/2 decisions on Possible duplicates in \S/);
    await expect(row).toContainText("Proposed by you");
    await expect(row).toContainText("Needs your passkey");
    await expect(row).toContainText("Merge: Kant lecture / Lecture on Kant");
    await row.getByRole("button", { name: "Review" }).click();
    await expect(
      page.getByRole("tab", { name: "Operations", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await panel
      .getByRole("navigation", { name: "Operations views" })
      .getByRole("button", { name: /Queues/ })
      .click();
    await expect(card).toContainText("Waiting for Apply");
    const apply = card.getByRole("button", {
      name: "Apply 2 with passkey (2 can't be undone)",
    });
    await expect(apply).toBeEnabled({ timeout: 15_000 });
    await apply.click();
    await expect(card).toContainText(
      /Applied, waiting for the runner|Running/,
      {
        timeout: 15_000,
      },
    );

    // The runner's check: it rebuilds the statement from the exact bodies it
    // would send, which the browser built and signed.
    const job = await claim((w) => w.operation === "apply");
    const work = job.input;
    expect(work.requests.map((r: any) => [r.path, r.body])).toEqual([
      [
        "/queues/duplicates/items/pair-1/actions/merge",
        '{"reason":"Checked by hand"}',
      ],
      [
        "/queues/duplicates/items/pair-2/actions/reject",
        '{"reason":"Checked by hand"}',
      ],
    ]);
    expect(
      passkeys.approve(work.batchId, statementOf(work), work.approval),
    ).toBe("start");
    for (const index of work.pending)
      await report(job, {
        kind: "item",
        index,
        status: index === 0 ? "done" : "conflict",
        ...(index === 1 && { message: "Decided elsewhere" }),
      });
    await report(job, {
      kind: "finished",
      outcome: "ok",
    });
    const history = panel.getByRole("region", { name: "Batch history" });
    await expect(history).toContainText("Partly done", { timeout: 15_000 });
    await expect(history).toContainText("Conflict: Decided elsewhere");
    await expect(history).toContainText("Left queued");

    // At phone width the queue and its batch still fit.
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(history).toBeVisible();
    const width = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    expect(width).toBeLessThanOrEqual(390);

    // The activity feed on the Overview tells what happened.
    await panel
      .getByRole("navigation", { name: "Operations views" })
      .getByRole("button", { name: "Overview" })
      .click();
    await expect(panel.getByRole("region", { name: "Activity" })).toContainText(
      "Applied a batch on Possible duplicates: 1 done, 1 conflict, 1 left queued",
    );
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
