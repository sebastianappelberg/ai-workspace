import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { command } from "../../server/execution.ts";
import { harnessLogins } from "../../server/logins.ts";
import type { HarnessLoginState } from "../../shared/types.ts";

// Starts each harness's real sign-in in the agent image up to its prompt.
// Nothing is approved, so no login is created.
const until = async (check: () => boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for sign-in");
    await new Promise((done) => setTimeout(done, 200));
  }
};
test("the worker relays each harness's real sign-in prompt and stops it on cancel", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-logins-"));
  const reports: HarnessLoginState[] = [];
  const logins = harnessLogins(
    {
      root,
      repositoryRoot: root,
      image: process.env.AGENT_IMAGE || "workspace-agent:local",
      scope: "container-test",
      codexAuthFile: resolve(root, "codex-auth.json"),
      claudeCredentialsFile: resolve(root, "claude-credentials.json"),
      agyCredentialsFile: resolve(root, "agy-credentials.json"),
    },
    (s) => reports.push(s),
  );
  const latest = (harness: string) =>
    reports.filter((r) => r.harness === harness).at(-1);
  const waitForPrompt = (harness: string) =>
    until(() => {
      const state = latest(harness);
      assert.notEqual(
        state?.status,
        "failed",
        `${harness} sign-in failed: ${state?.message}`,
      );
      return state?.status === "awaiting_user";
    });
  try {
    logins.start("codex");
    logins.start("claude");
    logins.start("antigravity");
    await waitForPrompt("codex");
    await waitForPrompt("claude");
    await waitForPrompt("antigravity");
    // agy's menu is driven to Google's own page, whose code is pasted back.
    const antigravity = latest("antigravity")!;
    assert.equal(new URL(antigravity.url!).hostname, "accounts.google.com");
    assert.equal(
      new URL(antigravity.url!).searchParams.get("redirect_uri"),
      "https://antigravity.google/oauth-callback",
    );
    assert.equal(antigravity.needsCode, true);
    await logins.cancel("antigravity");
    assert.equal(latest("antigravity")!.status, "cancelled");
    const codex = latest("codex")!,
      claude = latest("claude")!;
    assert.equal(new URL(codex.url!).hostname, "auth.openai.com");
    assert.match(codex.userCode!, /^[A-Z0-9]{4,}-[A-Z0-9]{4,}$/);
    assert.equal(claude.needsCode, true);
    assert.match(new URL(claude.url!).pathname, /oauth\/authorize/);
    // A code that is not Claude's makes the harness itself refuse it.
    logins.input("claude", "not-a-real-code#state");
    await until(() =>
      ["failed", "succeeded"].includes(latest("claude")!.status),
    );
    assert.equal(latest("claude")!.status, "failed");
    assert.ok(!existsSync(resolve(root, "claude-credentials.json")));
    await logins.cancel("codex");
    assert.equal(latest("codex")!.status, "cancelled");
    const running = await command("docker", [
      "ps",
      "-q",
      "--filter",
      "label=workbench.worker=container-test",
    ]);
    assert.equal(running.stdout.trim(), "");
    assert.deepEqual(readdirSync(resolve(root, "logins")), []);
    assert.ok(!existsSync(resolve(root, "codex-auth.json")));
    assert.ok(!existsSync(resolve(root, "agy-credentials.json")));
  } finally {
    await logins.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
