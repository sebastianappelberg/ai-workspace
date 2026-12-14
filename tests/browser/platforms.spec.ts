import { test, expect } from "./fixtures.ts";
import { runnerProtocol } from "../../contract/runner-protocol.ts";
import { createIntakeKey, openSecret } from "../../contract/seal.ts";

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
          const { jobs } = await (
            await request.post("/api/runner/claim", {
              headers: runner,
              data: {
                protocol: runnerProtocol,
                capacity: 32,
                intakeKey: intake.publicKey,
              },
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
  const report = async (job: any, output: object) => {
    const r = await request.post(`/api/runner/jobs/${job.id}/report`, {
      headers: runner,
      data: { leaseToken: job.leaseToken, operation: job.operation, output },
    });
    expect(r.status(), await r.text()).toBe(200);
  };
  const created = await (
    await request.post("/api/projects", {
      headers,
      data: {
        name: "Almanac Site",
        sources: [
          {
            id: "almanac-site",
            name: "acme/almanac-site",
            profile: "git_source",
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
  const connections = page.getByRole("region", { name: "Connections" });
  const form = connections.getByRole("form", { name: "Add Cloudflare" });
  await expect(
    form.getByRole("link", { name: /Open Cloudflare with these permissions/ }),
  ).toHaveAttribute("href", /dash\.cloudflare\.com\/profile\/api-tokens/);
  const token = "cf-browser-token-0123456789";
  await form.getByLabel("API token").fill(token);
  await form.getByRole("button", { name: "Connect" }).click();
  await expect(form.getByLabel("API token")).toHaveValue("");

  // The runner's part: it alone can open what the browser sent.
  const add = await claim((w) => w.operation === "connect");
  expect(JSON.stringify(add)).not.toContain(token);
  expect(
    await openSecret(
      intake.privateJwk,
      add.input.sealed,
      add.input.requestId,
      "cloudflare",
    ),
  ).toBe(token);
  await report(add, {
    ok: true,
    accounts: [{ id: "acc1", name: "Acme" }],
  });
  const list = connections.getByRole("list", { name: "Your connections" });
  await expect(list).toContainText("Connected", { timeout: 15_000 });
  await expect(list).toContainText("Acme");

  // The project's repository is listed with the sources' credential too.
  const discover = await claim(
    (w) => w.operation === "resources" && w.adapter === "cloudflare",
  );
  await report(discover, {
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
  const resources = connections.getByRole("list", {
    name: "Platform resources",
  });
  await expect(
    resources.getByRole("listitem").filter({ hasText: "almanac-site" }),
  ).toContainText("In Almanac Site");
  await expect(
    resources.getByRole("listitem").filter({ hasText: "loose-worker" }),
  ).toContainText("names no repository");

  // Its deployments, with a failed build whose commit message carries markup.
  const deployments = await claim((w) => w.operation === "deployments");
  const now = Date.now();
  await report(deployments, {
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
  const log = await claim((w) => w.operation === "build-log");
  expect(log.input.deploymentId).toBe("dep-new");
  await report(log, {
    deploymentId: "dep-new",
    outcome: "unreachable",
    message: "Temporary upstream timeout",
  });
  await expect(failed).toContainText("Temporary upstream timeout", {
    timeout: 15_000,
  });
  await failed.getByRole("button", { name: "Retry build log" }).click();
  const retry = await claim((w) => w.operation === "build-log");
  expect(retry.input.deploymentId).toBe("dep-new");
  await expect(failed).toContainText("Fetching the build log…");
  await report(retry, {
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
  const logPath = `/api/projects/${created.id}/operations/deployments/${log.id.replace(/^resource:/, "")}/dep-new/log`;
  expect((await request.post(logPath, { headers })).status()).toBe(202);
  const refresh = await claim((w) => w.operation === "build-log");
  await report(refresh, {
    deploymentId: "dep-new",
    outcome: "unreachable",
    message: "Another temporary timeout",
  });
  await failed.getByRole("button", { name: "Build log" }).click();
  const reopened = await claim((w) => w.operation === "build-log");
  await expect(failed).toContainText("Fetching the build log…");
  await report(reopened, {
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

test("operations platforms: a project's GitHub repository is linked with no setup, and its Actions offer create_tag and create_release under its label", async ({
  baseURL,
  page,
  request,
}) => {
  const runner = {
    Authorization: "Bearer browser-runner",
    "Content-Type": "application/json",
  };
  const intake = await createIntakeKey();
  const created = await (
    await request.post("/api/projects", {
      headers: { origin: baseURL! },
      data: {
        name: "Seed Vault",
        sources: [
          {
            id: "seed-vault",
            name: "acme/seed-vault",
            profile: "git_source",
            remote: "https://github.com/acme/seed-vault.git",
          },
        ],
      },
    })
  ).json();
  expect(created.id, JSON.stringify(created)).toBeTruthy();
  // The runner's part: a listing of exactly the project's repository, asked
  // for with nothing set up.
  let listing: any;
  await expect
    .poll(
      async () => {
        const { jobs } = await (
          await request.post("/api/runner/claim", {
            headers: runner,
            data: {
              protocol: runnerProtocol,
              capacity: 32,
              intakeKey: intake.publicKey,
            },
          })
        ).json();
        listing ??= jobs.find(
          (j: any) =>
            j.operation === "resources" && j.adapter === "github-repos",
        );
        return !!listing;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  expect(listing.input.repositories).toContain("acme/seed-vault");
  const reported = await request.post(`/api/runner/jobs/${listing.id}/report`, {
    headers: runner,
    data: {
      leaseToken: listing.leaseToken,
      operation: "resources",
      output: {
        credentialVersion: listing.input.credentialVersion,
        outcome: "ok",
        accounts: [{ id: "acme", name: "acme" }],
        proven: [],
        missing: [],
        complete: [],
        resources: [
          {
            type: "repository",
            externalAccountId: "acme",
            name: "seed-vault",
            repository: {
              provider: "github",
              owner: "acme",
              name: "seed-vault",
            },
            domains: [],
            details: {},
          },
        ],
      },
    },
  });
  expect(reported.status(), await reported.text()).toBe(200);

  await page.goto("/");
  await page
    .locator(".project-card", { hasText: "Seed Vault" })
    .getByRole("button", { name: "Open Seed Vault" })
    .click();
  await page.getByRole("tab", { name: "Operations", exact: true }).click();
  const panel = page.getByRole("tabpanel");
  await panel
    .getByRole("navigation", { name: "Operations views" })
    .getByRole("button", { name: /Actions/ })
    .click();
  const actions = panel.getByRole("region", {
    name: "Actions of seed-vault · acme",
  });
  await expect(actions).toContainText("Create tag", { timeout: 15_000 });
  const row = actions.getByRole("listitem").filter({ hasText: "Create tag" });
  await expect(row).toContainText("Acts outside the app");
  await row.getByRole("button", { name: "Open" }).click();
  const form = actions.getByRole("form", { name: "Create tag" });
  await expect(
    form.getByRole("textbox", { name: "Tag", exact: true }),
  ).toBeVisible();
  await expect(form.getByRole("textbox", { name: /^Commit\b/ })).toBeVisible();
  // Create release: for a tag, and whether it's a draft.
  const release = actions
    .getByRole("listitem")
    .filter({ hasText: "Create release" });
  await expect(release).toContainText("Acts outside the app");
  await release.getByRole("button", { name: "Open" }).click();
  const releaseForm = actions.getByRole("form", { name: "Create release" });
  await expect(
    releaseForm.getByRole("textbox", { name: "Tag", exact: true }),
  ).toBeVisible();
  await expect(
    releaseForm.getByRole("textbox", { name: /^Target\b/ }),
  ).toHaveCount(0);
  await expect(
    releaseForm.getByRole("checkbox", { name: "Draft" }),
  ).toBeVisible();
});
