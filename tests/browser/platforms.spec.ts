import { test, expect } from "./fixtures.ts";
import { runnerProtocol } from "../../server/runner-protocol.ts";
import { createIntakeKey, openSecret } from "../../shared/seal.ts";

// Sealing a token needs WebCrypto, which needs a secure context: localhost.
test.use({ serverHost: "localhost" });

test("operations platforms: a sealed Cloudflare token finds the project's site, its domains and its failed build", async ({
  baseURL,
  page,
  request,
}) => {
  const headers = { origin: baseURL! };
  const runner = {
    Authorization: "Bearer browser-runner",
    "Content-Type": "application/json",
  };
  // This test plays the runner, with an intake key only it can open.
  const intake = await createIntakeKey();
  const claimed: any[] = [];
  const claim = async (match: (w: any) => boolean) => {
    await expect
      .poll(
        async () => {
          const { work } = await (
            await request.post("/api/runner/claim", {
              headers: runner,
              data: {
                protocol: runnerProtocol,
                capacity: 32,
                intakeKey: intake.publicKey,
              },
            })
          ).json();
          claimed.push(...work);
          return claimed.some(match);
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    return claimed.splice(claimed.findIndex(match), 1)[0];
  };
  const report = async (path: string, body: object) => {
    const r = await request.post(`/api/runner${path}/report`, {
      headers: runner,
      data: body,
    });
    expect(r.status(), await r.text()).toBe(200);
  };
  const created = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Almanac Site",
        repositories: [
          {
            id: "almanac-site",
            name: "acme/almanac-site",
            remote: "https://github.com/acme/almanac-site",
          },
        ],
      },
    })
  ).json();
  expect(created.id, JSON.stringify(created)).toBeTruthy();
  // The intake key is known before the owner pastes anything.
  await request.post("/api/runner/claim", {
    headers: runner,
    data: {
      protocol: runnerProtocol,
      capacity: 0,
      intakeKey: intake.publicKey,
    },
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const accounts = page.getByRole("region", { name: "Accounts" });
  const form = accounts.getByRole("form", { name: "Add Cloudflare" });
  await expect(
    form.getByRole("link", { name: /Open Cloudflare with these permissions/ }),
  ).toHaveAttribute("href", /dash\.cloudflare\.com\/profile\/api-tokens/);
  const token = "cf-browser-token-0123456789";
  await form.getByLabel("API token").fill(token);
  await form.getByRole("button", { name: "Connect" }).click();
  await expect(form.getByLabel("API token")).toHaveValue("");

  // The runner's part: it alone can open what the browser sent.
  const add = await claim((w) => w.kind === "account");
  expect(JSON.stringify(add)).not.toContain(token);
  expect(
    await openSecret(
      intake.privateJwk,
      add.sealed,
      add.requestId,
      "cloudflare",
    ),
  ).toBe(token);
  await report(`/account-requests/${add.requestId}`, {
    leaseToken: add.leaseToken,
    ok: true,
    accounts: [{ id: "acc1", name: "Acme" }],
  });
  const list = accounts.getByRole("list", { name: "Connected accounts" });
  await expect(list).toContainText("Connected", { timeout: 15_000 });
  await expect(list).toContainText("Acme");

  const discover = await claim((w) => w.kind === "discover");
  await report(`/accounts/${discover.accountId}`, {
    leaseToken: discover.leaseToken,
    credentialVersion: 1,
    outcome: "ok",
    accounts: [{ id: "acc1", name: "Acme" }],
    proven: ["pages", "workers"],
    missing: ["builds"],
    complete: ["pages", "workers"],
    resources: [
      {
        type: "pages-project",
        externalAccountId: "acc1",
        externalAccountName: "Acme",
        name: "almanac-site",
        repository: { provider: "github", owner: "acme", name: "almanac-site" },
        productionBranch: "main",
        domains: [
          { host: "almanac.example", kind: "custom" },
          {
            host: "almanac-site.pages.dev",
            kind: "platform",
            status: "active",
          },
        ],
        details: { framework: "astro" },
      },
      {
        type: "worker",
        externalAccountId: "acc1",
        name: "loose-worker",
        domains: [],
        details: { deployedFrom: "wrangler" },
      },
    ],
  });
  await expect(list).toContainText("Can't read Workers builds", {
    timeout: 15_000,
  });
  const resources = accounts.getByRole("list", { name: "Platform resources" });
  await expect(
    resources.getByRole("listitem").filter({ hasText: "almanac-site" }),
  ).toContainText("In Almanac Site");
  await expect(
    resources.getByRole("listitem").filter({ hasText: "loose-worker" }),
  ).toContainText("names no repository");

  // Its deployments, with a failed build whose commit message carries markup.
  const deployments = await claim((w) => w.kind === "deployments");
  const now = Date.now();
  await report(`/connections/${deployments.connectionId}`, {
    kind: "deployments",
    leaseToken: deployments.leaseToken,
    outcome: "ok",
    live: "dep-live",
    deployments: [
      {
        id: "dep-new",
        environment: "production",
        status: "failed",
        stage: "build · failure",
        branch: "main",
        commit: "b".repeat(40),
        message: '<img src=x onerror="alert(1)">',
        createdOn: new Date(now - 60_000).toISOString(),
        build: "dep-new",
      },
      {
        id: "dep-live",
        environment: "production",
        status: "live",
        branch: "main",
        commit: "a".repeat(40),
        message: "Ship the almanac",
        createdOn: new Date(now - 3_600_000).toISOString(),
        build: "dep-live",
      },
    ],
    domains: [
      {
        host: "almanac.example",
        kind: "custom",
        status: "active",
        zone: "Cloudflare",
      },
      { host: "almanac-site.pages.dev", kind: "platform", status: "active" },
    ],
  });
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Close dialog" })
    .click();

  await page
    .locator(".project-card", { hasText: "Almanac Site" })
    .getByRole("button", { name: "Open Almanac Site" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const panel = page.getByRole("tabpanel");
  // The Production card: the main domain, what serves it, what's live.
  const production = panel.getByRole("region", { name: "Production" });
  const domains = production.getByRole("list", { name: "Domains" });
  await expect(domains.getByRole("listitem").first()).toContainText(
    "almanac.example",
    { timeout: 15_000 },
  );
  await expect(domains.getByRole("listitem").first()).toContainText(
    "Main domain",
  );
  await expect(domains).toContainText("Served by Pages project almanac-site");
  await expect(
    panel.getByRole("link", { name: "almanac.example" }).first(),
  ).toHaveAttribute("href", "https://almanac.example/");
  const hosting = production.getByRole("list", { name: "Hosting" });
  await expect(hosting).toContainText("acme/almanac-site");
  await expect(hosting).toContainText("Live now:");
  await expect(hosting).toContainText("aaaaaaa");
  await expect(
    hosting.getByRole("link", { name: "Open in Cloudflare" }),
  ).toHaveAttribute(
    "href",
    /dash\.cloudflare\.com\/acc1\/pages\/view\/almanac-site/,
  );
  // The failed build is on the Overview and marks the project's dot.
  const signals = panel.getByRole("list", { name: "Production signals" });
  await expect(signals).toContainText("Latest production build failed");
  await expect(
    page.getByRole("img", { name: "Production needs attention" }).first(),
  ).toBeVisible();

  // Deployments: the failed build and its log, fetched by the runner.
  await panel
    .getByRole("navigation", { name: "Operations views" })
    .getByRole("button", { name: "Deployments" })
    .click();
  const listed = panel.getByRole("list", { name: "Deployment list" });
  const failed = listed.getByRole("listitem").filter({ hasText: "Failed" });
  await expect(failed).toContainText('<img src=x onerror="alert(1)">');
  await expect(failed).toContainText("Production");
  await failed.getByRole("button", { name: "Build log" }).click();
  const log = await claim((w) => w.kind === "build-log");
  expect(log.deploymentId).toBe("dep-new");
  await report(`/connections/${log.connectionId}`, {
    kind: "build-log",
    leaseToken: log.leaseToken,
    deploymentId: "dep-new",
    outcome: "unreachable",
    message: "Temporary upstream timeout",
  });
  await expect(failed).toContainText("Temporary upstream timeout", {
    timeout: 15_000,
  });
  await failed.getByRole("button", { name: "Retry build log" }).click();
  const retry = await claim((w) => w.kind === "build-log");
  expect(retry.deploymentId).toBe("dep-new");
  await expect(failed).toContainText("Fetching the build log…");
  await report(`/connections/${retry.connectionId}`, {
    kind: "build-log",
    leaseToken: retry.leaseToken,
    deploymentId: "dep-new",
    outcome: "ok",
    lines: [
      {
        ts: new Date(now - 70_000).toISOString(),
        line: "Installing dependencies",
      },
      { line: "Error: <script>alert(1)</script> missing script: build" },
    ],
  });
  const lines = panel.getByLabel("Build log of dep-new");
  await expect(lines).toContainText(
    "<script>alert(1)</script> missing script",
    {
      timeout: 20_000,
    },
  );

  // Reopening a cached error also requests a fresh log, without treating the
  // old cached result as the answer to the new request.
  await failed.getByRole("button", { name: "Hide build log" }).click();
  const logPath = `/api/projects/${created.id}/operations/deployments/${log.connectionId}/dep-new/log`;
  expect((await request.post(logPath, { headers })).status()).toBe(202);
  const refresh = await claim((w) => w.kind === "build-log");
  await report(`/connections/${refresh.connectionId}`, {
    kind: "build-log",
    leaseToken: refresh.leaseToken,
    deploymentId: "dep-new",
    outcome: "unreachable",
    message: "Another temporary timeout",
  });
  await failed.getByRole("button", { name: "Build log" }).click();
  const reopened = await claim((w) => w.kind === "build-log");
  await expect(failed).toContainText("Fetching the build log…");
  await report(`/connections/${reopened.connectionId}`, {
    kind: "build-log",
    leaseToken: reopened.leaseToken,
    deploymentId: "dep-new",
    outcome: "ok",
    lines: [{ line: "Fresh build log after reopening" }],
  });
  await expect(lines).toContainText("Fresh build log after reopening", {
    timeout: 15_000,
  });

  // At phone width, nothing runs off the side.
  await page.setViewportSize({ width: 390, height: 844 });
  await panel
    .getByRole("navigation", { name: "Operations views" })
    .getByRole("button", { name: "Overview" })
    .click();
  await expect(production).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
