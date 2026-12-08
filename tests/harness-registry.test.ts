import test from "node:test";
import assert from "node:assert/strict";
import { harnessIds, harnessInfo, isHarness } from "../shared/harnesses.ts";
import {
  adapterOf,
  adapters,
  harnessEnvArgs,
  harnesses,
} from "../server/harness/index.ts";
import { harnessArgs, harnessCommands } from "../server/execution.ts";

test("every listed harness has one consistent adapter", () => {
  assert.deepEqual(
    adapters().map((a) => a.id),
    [...harnessIds],
  );
  assert.deepEqual(Object.keys(harnesses).sort(), [...harnessIds].sort());
  const unique = <T>(values: T[]) => new Set(values).size === values.length;
  assert.ok(unique(adapters().map((a) => a.credentials.configKey)));
  assert.ok(unique(adapters().map((a) => a.credentials.setting)));
  assert.ok(unique(adapters().map((a) => a.image.buildArg)));
  assert.ok(unique(adapters().map((a) => a.image.label)));
  assert.ok(unique(adapters().map((a) => a.homeDir)));
  for (const adapter of adapters()) {
    const info = harnessInfo[adapter.id];
    assert.ok(info.name && info.product && info.modelEnv, adapter.id);
    // The login, its logs and its variables all live in its own directory.
    assert.ok(adapter.credentials.file.startsWith(`${adapter.homeDir}/`));
    assert.equal(adapter.conversation.root[0], adapter.homeDir);
    for (const value of Object.values(adapter.env))
      assert.equal(value, `/home/agent/${adapter.homeDir}`);
    assert.ok(adapter.login.hosts.length);
    // Harnesses start from absolute, read-only image paths.
    assert.ok(adapter.command[0].startsWith("/"));
    assert.deepEqual(harnessCommands[adapter.id], adapter.command);
  }
});

test("unknown harness names find no adapter", () => {
  for (const value of ["toString", "constructor", "__proto__", "", 1, null])
    assert.equal(adapterOf(value), undefined);
  assert.equal(isHarness("toString"), false);
  for (const id of harnessIds) {
    assert.equal(adapterOf(id), harnesses[id]);
    assert.ok(isHarness(id));
  }
});

test("agent containers get every harness's variables in list order", () => {
  assert.deepEqual(harnessEnvArgs(), [
    "-e",
    "CODEX_HOME=/home/agent/.codex",
    "-e",
    "CLAUDE_CONFIG_DIR=/home/agent/.claude",
  ]);
});

test("a run's argv is the adapter's command and arguments", () => {
  for (const harness of harnessIds) {
    const argv = harnessArgs(
      { harness, model: "m", effort: "high", sessionId: "s" },
      "do it",
    );
    assert.deepEqual(argv.slice(0, harnesses[harness].command.length), [
      ...harnesses[harness].command,
    ]);
    assert.equal(argv.at(-1), "do it");
  }
});
