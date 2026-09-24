import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentRevision,
  updateAgentImage,
  parseCodexModels,
  parseClaudeEfforts,
} from "../server/harnesses.ts";
import type { command } from "../server/execution.ts";
import { Store } from "../server/store.ts";
import { createApp } from "../server/app.ts";

const registry = (versions: Record<string, string>) =>
  (async (url: string) =>
    new Response(
      JSON.stringify({
        version: url.includes("codex") ? versions.codex : versions.claude,
      }),
    )) as unknown as typeof fetch;

function docker(
  labels: Record<string, string> | undefined,
  fail: (args: string[]) => boolean = () => false,
) {
  const calls: string[][] = [];
  const runner: typeof command = async (_, args) => {
    calls.push(args);
    if (args[0] === "image" && args[1] === "inspect")
      return labels
        ? { code: 0, stdout: JSON.stringify(labels), stderr: "" }
        : { code: 1, stdout: "", stderr: "No such image" };
    if (fail(args)) return { code: 2, stdout: "", stderr: "unexpected flag" };
    return {
      code: 0,
      stdout:
        args.includes("claude") && args.includes("--help")
          ? "--output-format --verbose --model --effort --dangerously-skip-permissions --strict-mcp-config --mcp-config --setting-sources --disable-slash-commands --disallowedTools --resume"
          : "",
      stderr: "",
    };
  };
  return { calls, runner };
}
const config = {
  image: "agent:test",
  dockerfile: "/src/deploy/agent.Dockerfile",
  revision: "rev-1",
};

test("current image is kept when it already has the newest harnesses", async () => {
  const { calls, runner } = docker({
    "workspace.codex-version": "1.2.0",
    "workspace.claude-version": "3.4.0",
    "workspace.agent-revision": "rev-1",
  });
  const result = await updateAgentImage(
    config,
    runner,
    registry({ codex: "1.2.0", claude: "3.4.0" }),
  );
  assert.equal(result.updated, false);
  assert.ok(!calls.some((args) => args[0] === "build"));
});

test("a changed image definition is rebuilt without new harness releases", async () => {
  const { calls, runner } = docker({
    "workspace.codex-version": "1.2.0",
    "workspace.claude-version": "3.4.0",
    "workspace.agent-revision": "rev-0",
  });
  const result = await updateAgentImage(
    config,
    runner,
    registry({ codex: "1.2.0", claude: "3.4.0" }),
  );
  assert.equal(result.updated, true);
  const build = calls.find((args) => args[0] === "build")!;
  assert.ok(build.includes("AGENT_REVISION=rev-1"));
});

test("the revision is a digest of the checked-in Dockerfile", () => {
  assert.match(agentRevision("deploy/agent.Dockerfile"), /^[0-9a-f]{12}$/);
});

test("newer harness releases are built, verified, then swapped in", async () => {
  const { calls, runner } = docker({
    "workspace.codex-version": "1.2.0",
    "workspace.claude-version": "3.4.0",
  });
  const result = await updateAgentImage(
    config,
    runner,
    registry({ codex: "1.3.0", claude: "3.4.0" }),
  );
  assert.deepEqual(result, {
    updated: true,
    versions: { codex: "1.3.0", claude: "3.4.0" },
  });
  const build = calls.find((args) => args[0] === "build")!;
  assert.ok(build.includes("CODEX_VERSION=1.3.0"));
  assert.ok(build.includes("CLAUDE_VERSION=3.4.0"));
  assert.equal(build.at(-1), "/src/deploy");
  const probes = calls.filter((args) => args.includes("agent:test-candidate"));
  assert.ok(
    probes.some((args) => args.includes("resume") && args.includes("--help")),
  );
  // --max-turns is hidden from Claude's help, so the package is searched.
  assert.ok(probes.some((args) => args.at(-1) === "--max-turns"));
  const tag = calls.findIndex((args) => args[0] === "tag");
  assert.deepEqual(calls[tag], ["tag", "agent:test-candidate", "agent:test"]);
  assert.ok(calls.findIndex((args) => args[1] === "rm") > tag);
});

test("a release that rejects the worker's flags never replaces the image", async () => {
  const { calls, runner } = docker(
    {
      "workspace.codex-version": "1.2.0",
      "workspace.claude-version": "3.4.0",
    },
    (args) => args.includes("codex") && args.includes("--ignore-rules"),
  );
  await assert.rejects(
    updateAgentImage(
      config,
      runner,
      registry({ codex: "2.0.0", claude: "3.4.0" }),
    ),
    /Codex no longer accepts/,
  );
  assert.ok(!calls.some((args) => args[0] === "tag"));
  assert.ok(
    calls.some((args) => args.join(" ") === "image rm agent:test-candidate"),
  );
});

test("catalogs keep listed models and only efforts the worker allows", () => {
  const models = parseCodexModels(
    JSON.stringify({
      models: [
        {
          slug: "gpt-next",
          display_name: "GPT-Next",
          visibility: "list",
          default_reasoning_level: "medium",
          supported_reasoning_levels: [
            { effort: "low" },
            { effort: "medium" },
            { effort: "max" },
            { effort: "ultra" },
          ],
        },
        { slug: "internal", visibility: "hide" },
      ],
    }),
  );
  assert.deepEqual(models, [
    {
      id: "gpt-next",
      name: "GPT-Next",
      efforts: ["low", "medium", "max"],
      defaultEffort: "medium",
    },
  ]);
  assert.deepEqual(
    parseClaudeEfforts(
      "  --effort <level>    Effort level for the current session\n        (low, medium, high)\n",
    ),
    ["low", "medium", "high"],
  );
});

test("worker-reported catalogs are stored per harness and exposed in state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-harnesses-"));
  try {
    const store = new Store();
    const origin = "http://localhost:5173";
    const app = createApp(store, {
      origin,
      previewOrigin: "http://preview.localhost:3000",
      devAuth: true,
      dataDir: dir,
      allowedLogin: "owner",
      githubClientId: "",
      githubClientSecret: "",
      workerToken: "worker-secret",
    });
    const report = (token: string) =>
      app.request(`${origin}/api/worker/harnesses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          catalogs: [
            {
              harness: "codex",
              version: "1.3.0",
              checkedAt: new Date().toISOString(),
              models: [{ id: "gpt-next", name: "GPT-Next", efforts: ["high"] }],
              updateError: "build failed",
            },
          ],
        }),
      });
    assert.equal((await report("wrong")).status, 401);
    assert.equal((await report("worker-secret")).status, 200);
    const state = await (await app.request(`${origin}/api/state`)).json();
    assert.equal(state.harnesses.length, 1);
    assert.equal(state.harnesses[0].id, "codex");
    assert.equal(state.harnesses[0].models[0].id, "gpt-next");
    assert.equal(state.harnesses[0].updateError, "build failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
