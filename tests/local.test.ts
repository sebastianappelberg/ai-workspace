import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadLocal,
  localEnvironments,
  localChecks,
  loginArgs,
} from "../server/local.ts";
import { Store } from "../server/store.ts";
import { seed } from "../server/seed.ts";

test("local setup is private, idempotent and independent of deployment configuration", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-local-"));
  try {
    writeFileSync(
      join(root, ".env"),
      "DEV_AUTH=false\nAPP_ORIGIN=https://production.example\n",
    );
    const before = readFileSync(join(root, ".env"), "utf8");
    const first = loadLocal(root),
      second = loadLocal(root);
    assert.equal(first.workerToken.length, 64);
    assert.equal(first.workerToken, second.workerToken);
    assert.equal(statSync(first.envFile).mode & 0o777, 0o600);
    assert.equal(first.origin, "http://localhost:3080");
    assert.notEqual(
      new URL(first.origin).hostname,
      new URL(first.previewOrigin).hostname,
    );
    assert.equal(first.dataDir, join(root, ".local/data"));
    assert.equal(readFileSync(join(root, ".env"), "utf8"), before);
    const environments = localEnvironments(first, {
      PATH: "/bin",
      HOME: "/user",
      ANTHROPIC_API_KEY: "paid-key",
      OPENAI_API_KEY: "paid-key",
      HCLOUD_TOKEN: "cloud-secret",
      GITHUB_CLIENT_SECRET: "oauth-secret",
      DOCKER_CONTEXT: "desktop-linux",
      NODE_ENV: "production",
    });
    assert.equal(environments.app.DEV_AUTH, "true");
    assert.equal(
      environments.app.WORKER_TOKEN,
      environments.worker.WORKER_TOKEN,
    );
    assert.equal(environments.worker.DOCKER_CONTEXT, "desktop-linux");
    assert.equal(environments.app.DOCKER_CONTEXT, undefined);
    assert.ok(!JSON.stringify(environments).includes("paid-key"));
    assert.ok(!JSON.stringify(environments).includes("cloud-secret"));
    assert.ok(!JSON.stringify(environments).includes("oauth-secret"));
    const withDelivery = localEnvironments(
      { ...first, deliveryToken: "github-delivery" },
      {},
    );
    assert.equal(withDelivery.app.DELIVERY_TOKEN, undefined);
    assert.equal(withDelivery.worker.DELIVERY_TOKEN, "github-delivery");
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("local configuration rejects unusable ports and weak worker credentials", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-local-invalid-"));
  try {
    const config = loadLocal(root);
    const contents = readFileSync(config.envFile, "utf8");
    writeFileSync(
      config.envFile,
      contents.replace("PORT=3080", "PORT=invalid"),
    );
    assert.throws(() => loadLocal(root), /PORT/);
    writeFileSync(config.envFile, contents.replace(config.workerToken, "weak"));
    assert.throws(() => loadLocal(root), /WORKER_TOKEN/);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("doctor distinguishes missing Docker, subscription credentials and persisted model settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-local-doctor-"));
  try {
    const config = loadLocal(root);
    const unavailable = await localChecks(config, async () => ({
      code: 1,
      stdout: "",
      stderr: "daemon unavailable",
    }));
    assert.ok(unavailable.filter((c) => c.required).every((c) => !c.ok));
    writeFileSync(
      config.codexAuthFile,
      JSON.stringify({ OPENAI_API_KEY: "DO-NOT-PRINT" }),
    );
    writeFileSync(
      config.claudeCredentialsFile,
      JSON.stringify({ apiKey: "DO-NOT-PRINT" }),
    );
    const docker = async () => ({ code: 0, stdout: "test-docker", stderr: "" });
    let checks = await localChecks(config, docker);
    assert.equal(
      checks.find((c) => c.name === "Codex subscription")?.ok,
      false,
    );
    assert.ok(!JSON.stringify(checks).includes("DO-NOT-PRINT"));
    writeFileSync(
      config.codexAuthFile,
      JSON.stringify({ tokens: { access_token: "synthetic-codex" } }),
    );
    writeFileSync(
      config.claudeCredentialsFile,
      JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-claude" } }),
    );
    const store = new Store(join(config.dataDir, "workspace.sqlite"));
    seed(store);
    const settings = store.require("settings", "settings");
    for (const role of Object.values(settings.roles))
      role.model = "explicit-model";
    store.put("settings", settings);
    store.close();
    checks = await localChecks(config, docker);
    assert.ok(checks.filter((c) => c.required).every((c) => c.ok));
    assert.equal(
      checks.find((c) => c.name === "GitHub delivery")?.required,
      false,
    );
    assert.ok(!JSON.stringify(checks).includes("synthetic-codex"));
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("container login shares only a dedicated home and explicitly selects subscriptions", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-local-login-"));
  try {
    const config = loadLocal(root);
    const codex = loginArgs(config, "codex", false),
      claude = loginArgs(config, "claude", true);
    assert.equal(codex.filter((value) => value === "--mount").length, 1);
    assert.ok(codex.includes("--device-auth"));
    assert.ok(codex.includes('cli_auth_credentials_store="file"'));
    assert.ok(claude.includes("--claudeai"));
    assert.ok(!claude.includes("--console"));
    assert.ok(!codex.includes("-t"));
    assert.ok(claude.includes("-t"));
    for (const args of [codex, claude]) {
      assert.ok(!args.join(" ").includes(config.workerToken));
      assert.ok(!args.join(" ").includes(config.repositoryRoot));
      assert.ok(!args.join(" ").includes("docker.sock"));
    }
  } finally {
    rmSync(root, { recursive: true });
  }
});
