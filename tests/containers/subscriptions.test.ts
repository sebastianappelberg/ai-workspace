import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  command,
  isolationArgs,
  runWithCredentials,
  subscriptionContainer,
  stopSubscriptionContainer,
} from "../../server/execution.ts";

test("provider containers can refresh their private login without accessing trusted receipts", async () => {
  const root = mkdtempSync(
    resolve(tmpdir(), "workbench-subscription-boundary-"),
  );
  const home = resolve(root, "home"),
    empty = resolve(root, "empty");
  mkdirSync(empty);
  const source = resolve(root, "login.json");
  const image = process.env.AGENT_IMAGE || "workspace-agent:local";
  const config = {
    root,
    repositoryRoot: root,
    image,
    claudeCredentialsFile: source,
  };
  writeFileSync(
    source,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "fixture-old-access",
        refreshToken: "fixture-old-refresh",
        expiresAt: Date.now() + 3600000,
      },
      ownerField: "preserve",
    }),
  );
  const container = subscriptionContainer(config, home);
  try {
    const result = await runWithCredentials(
      config,
      "claude",
      home,
      async () => {
        return command("docker", [
          "run",
          "--rm",
          "--name",
          container.name,
          ...container.labels,
          ...isolationArgs(config, empty, home, empty, false),
          image,
          "python3",
          "-c",
          `
import json,os
assert not os.path.exists('/home/agent/subscription-receipts')
assert not os.path.exists(${JSON.stringify(resolve(root, "subscription-receipts"))})
p='/home/agent/.claude/.credentials.json'
v=json.load(open(p))
v['claudeAiOauth']['accessToken']='fixture-refreshed-access'
v['claudeAiOauth']['refreshToken']='fixture-refreshed-refresh'
with open(p+'.new','w') as f: json.dump(v,f)
os.replace(p+'.new',p)
print('Private refresh complete')
`,
        ]);
      },
      { stop: () => stopSubscriptionContainer(container.name) },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Private refresh complete/);
    const login = JSON.parse(readFileSync(source, "utf8"));
    assert.equal(login.claudeAiOauth.accessToken, "fixture-refreshed-access");
    assert.equal(login.ownerField, "preserve");
  } finally {
    await stopSubscriptionContainer(container.name).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
