import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  existsSync,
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
      {
        container: container.name,
        stop: () => stopSubscriptionContainer(container.name),
      },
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

test("a failed stop cannot recover or reseed a home mounted by a live container", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-subscription-stop-"));
  const home = resolve(root, "home"),
    empty = resolve(root, "empty");
  mkdirSync(empty);
  const source = resolve(root, "login.json");
  const config = {
    root,
    repositoryRoot: root,
    image: process.env.AGENT_IMAGE || "workspace-agent:local",
    claudeCredentialsFile: source,
  };
  const initial = {
    claudeAiOauth: {
      accessToken: "fixture-initial",
      refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3600000,
    },
  };
  writeFileSync(source, JSON.stringify(initial));
  const container = subscriptionContainer(config, home);
  const target = resolve(home, ".claude", ".credentials.json");
  const ready = resolve(home, "refresh-ready");
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const original = new Error("fixture client disconnected");
  try {
    await assert.rejects(
      runWithCredentials(
        config,
        "claude",
        home,
        async () => {
          const started = await command("docker", [
            "run",
            "--detach",
            "--rm",
            "--name",
            container.name,
            ...container.labels,
            ...isolationArgs(config, empty, home, empty, false),
            config.image,
            "python3",
            "-c",
            `
import json,os,time
p='/home/agent/.claude/.credentials.json'
v=json.load(open(p))
v['claudeAiOauth']['accessToken']='fixture-pending'
with open(p+'.new','w') as f: json.dump(v,f)
os.replace(p+'.new',p)
open('/home/agent/refresh-ready','w').close()
while True: time.sleep(1)
`,
          ]);
          assert.equal(started.code, 0, started.stderr);
          const deadline = Date.now() + 10000;
          while (!existsSync(ready) && Date.now() < deadline)
            await new Promise((done) => setTimeout(done, 20));
          assert.ok(
            existsSync(ready),
            "container must finish its private refresh",
          );
          throw original;
        },
        {
          container: container.name,
          stop: async () => {
            throw new Error("fixture stop unavailable");
          },
        },
      ),
      (error) => error === original,
    );
    const pending = read(target);
    assert.equal(pending.claudeAiOauth.accessToken, "fixture-pending");
    let calls = 0;
    await assert.rejects(
      runWithCredentials(
        config,
        "claude",
        home,
        async () => {
          calls++;
        },
        {
          container: "fixture-next",
          stopContainer: async (name) => {
            assert.equal(name, container.name);
            const running = await command("docker", [
              "inspect",
              "--format",
              "{{.State.Running}}",
              name,
            ]);
            assert.equal(running.code, 0);
            assert.equal(running.stdout.trim(), "true");
            throw new Error("fixture stop still unavailable");
          },
        },
      ),
      /Cannot recover/,
    );
    assert.equal(calls, 0);
    assert.deepEqual(read(source), initial);
    assert.deepEqual(read(target), pending);
    await runWithCredentials(
      config,
      "claude",
      home,
      async () => {
        const running = await command("docker", [
          "inspect",
          "--format",
          "{{.State.Running}}",
          container.name,
        ]);
        assert.ok(running.code !== 0 || running.stdout.trim() === "false");
        assert.equal(read(source).claudeAiOauth.accessToken, "fixture-pending");
        assert.equal(read(target).claudeAiOauth.accessToken, "fixture-pending");
        calls++;
      },
      { container: "fixture-next" },
    );
    assert.equal(calls, 1);
  } finally {
    await stopSubscriptionContainer(container.name).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
