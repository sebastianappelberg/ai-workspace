import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  harnessCatalogs,
  parseClaudeModels,
  updateAgentImage,
} from "../server/harnesses.ts";
import { modelDisplayName } from "../shared/models.ts";

const catalog = [
  {
    value: "default",
    displayName: "Default (recommended)",
    resolvedModel: "claude-opus-4-6",
  },
  {
    value: "opus",
    displayName: "Opus",
    resolvedModel: "claude-opus-4-6",
    supportedEffortLevels: ["low", "high", "max", "ultra"],
  },
  {
    value: "sonnet",
    displayName: "Sonnet",
    resolvedModel: "claude-sonnet-4-6",
  },
  {
    value: "haiku",
    displayName: "Haiku",
    resolvedModel: "claude-haiku-4-5-20251001",
  },
];

test("Claude catalog exposes only family aliases named by their current version with supported efforts", () => {
  const models = parseClaudeModels(JSON.stringify(catalog), ["low", "high"]);
  assert.deepEqual(
    models.map(({ id, name }) => ({ id, name })),
    [
      { id: "opus", name: "Opus 4.6" },
      { id: "sonnet", name: "Sonnet 4.6" },
      { id: "haiku", name: "Haiku 4.5" },
    ],
  );
  assert.deepEqual(models[0].efforts, ["low", "high", "max"]);
  assert.deepEqual(models[1].efforts, ["low", "high"]);
  assert.deepEqual(
    parseClaudeModels(
      JSON.stringify([
        {
          value: "claude-fable-5-1[1m]",
          resolvedModel: "claude-fable-5-1",
          displayName: "Fable",
        },
        {
          value: "claude-opus-5-5",
          resolvedModel: "claude-opus-5-5",
          displayName: "Opus 5.5",
        },
        {
          value: "opus",
          resolvedModel: "claude-opus-5-5",
          displayName: "Opus",
        },
      ]),
    ).map(({ id, name }) => ({ id, name })),
    [
      { id: "fable[1m]", name: "Fable 5.1 (1M context)" },
      { id: "opus", name: "Opus 5.5" },
    ],
  );
  assert.equal(
    modelDisplayName("claude-sonnet-4-6[1m]"),
    "Sonnet 4.6 (1M context)",
  );
  assert.equal(modelDisplayName("custom-model"), "custom-model");
});

test("older Claude catalogs keep their reported versions and invalid catalogs fail without fabricated models", () => {
  assert.equal(
    parseClaudeModels(
      JSON.stringify([
        {
          value: "opus",
          displayName: "Opus",
          description: "Opus 4.6 · Most capable",
        },
      ]),
    )[0].name,
    "Opus 4.6",
  );
  for (const invalid of [
    "[]",
    "{}",
    '[{"value":"opus"}]',
    '[{"value":"default","displayName":"Default"}]',
  ])
    assert.throws(() => parseClaudeModels(invalid), /model|catalog/);
});

test("catalog discovery probes the installed Claude CLI in isolation without sending an inference prompt", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-catalog-"));
  const calls: string[][] = [];
  try {
    const catalogs = await harnessCatalogs(
      { root, repositoryRoot: root, image: "test-image" },
      async (executable, args) => {
        assert.equal(executable, "docker");
        calls.push(args);
        const stdout =
          args[0] === "image"
            ? JSON.stringify({
                "workspace.codex-version": "1",
                "workspace.claude-version": "2",
              })
            : args.includes("python3")
              ? JSON.stringify(catalog)
              : args.includes("--help")
                ? "--effort <level> (low, medium, high, max)"
                : JSON.stringify({
                    models: [{ slug: "codex-test", visibility: "list" }],
                  });
        return { code: 0, stdout, stderr: "" };
      },
    );
    assert.equal(catalogs[1].models[0].name, "Opus 4.6");
    const probe = calls.find((args) => args.includes("python3"))!;
    assert.ok(probe.includes("--read-only"));
    assert.ok(probe.includes("/tmp:rw,nosuid,noexec,size=512m"));
    assert.match(probe.at(-1)!, /"subtype":"initialize"/);
    assert.doesNotMatch(probe.at(-1)!, /"type":"user"/);
    assert.doesNotMatch(
      probe.join(" "),
      /docker.sock|WORKER_TOKEN|DELIVERY_TOKEN/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("catalog discovery reports a timed-out probe instead of a generic Docker failure", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-catalog-"),
  );
  const root = rootDir.path;
  await assert.rejects(
    harnessCatalogs(
      { root, repositoryRoot: root, image: "test-image" },
      async (_executable, args) =>
        args[0] === "image"
          ? {
              code: 0,
              stdout: JSON.stringify({
                "workspace.codex-version": "1",
                "workspace.claude-version": "2",
              }),
              stderr: "",
            }
          : { code: 1, stdout: "", stderr: "", timedOut: true },
    ),
    /^Error: docker run timed out after 45s$/,
  );
});

test("a failed agent image build reports its error and asks Docker to remove the failed step's container", async () => {
  const calls: string[][] = [];
  const lease = "unable to lease content: lease does not exist: not found";
  const fetcher = (async (url: string) =>
    new Response(
      JSON.stringify(
        url.includes("/manifests/")
          ? {
              version: "3.0.0",
              url: "https://storage.googleapis.com/antigravity-public/agy.tar.gz",
              sha512: "a".repeat(128),
            }
          : { version: url.includes("codex") ? "1.0.0" : "2.0.0" },
      ),
    )) as unknown as typeof fetch;
  await assert.rejects(
    updateAgentImage(
      { image: "agent", dockerfile: "/x/agent.Dockerfile", revision: "r" },
      async (_cmd, args) => {
        calls.push(args);
        return args[0] === "build"
          ? { code: 1, stdout: "", stderr: lease }
          : { code: 1, stdout: "", stderr: "No such image" };
      },
      fetcher,
    ),
    new RegExp(lease),
  );
  const build = calls.find((a) => a[0] === "build")!;
  // The legacy builder otherwise keeps the failed step's container.
  assert.ok(build.includes("--force-rm"), build.join(" "));
  // Antigravity installs the manifest's download, checked against its sha512.
  for (const arg of [
    "CODEX_VERSION=1.0.0",
    "CLAUDE_VERSION=2.0.0",
    "AGY_VERSION=3.0.0",
    "AGY_URL=https://storage.googleapis.com/antigravity-public/agy.tar.gz",
    `AGY_SHA512=${"a".repeat(128)}`,
  ])
    assert.ok(build.includes(arg), arg);
});
