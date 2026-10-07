import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  loadLocal,
  localEnvironments,
  loginArgs,
  sourceGraph,
} from "../server/local.ts";
import { credentials, returnCredentials } from "../server/execution.ts";
test("fresh launcher profiles and child environments exclude ambient infrastructure credentials", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-local-"));
  try {
    const c = loadLocal(root);
    assert.ok(c.dataDir.endsWith("/.local/workbench-data"));
    assert.ok(c.executionDir.endsWith("/.local/workbench-runtime"));
    const env = localEnvironments(c, {
      PATH: "/bin",
      HOME: "/home/owner",
      OPENAI_API_KEY: "paid",
      GH_TOKEN: "github",
      AWS_SECRET_ACCESS_KEY: "cloud",
      DOCKER_HOST: "unix:///socket",
    });
    assert.equal(env.app.OPENAI_API_KEY, undefined);
    assert.equal(env.worker.AWS_SECRET_ACCESS_KEY, undefined);
    assert.equal(env.app.GH_TOKEN, undefined);
    assert.equal(env.worker.DOCKER_HOST, "unix:///socket");
    assert.equal(env.app.DOCKER_HOST, undefined);
    for (const provider of ["codex", "claude"] as const) {
      const args = loginArgs(c, provider, false).join(" ");
      assert.ok(!args.includes("WORKER_TOKEN"));
      assert.ok(!args.includes(c.executionDir));
      assert.ok(args.includes(c.loginHome));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("provider homes cannot use a symlink to redirect credential adoption or writes", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-auth-"));
  try {
    const source = resolve(root, "source.json"),
      home = resolve(root, "home"),
      outside = resolve(root, "outside");
    mkdirSync(home);
    mkdirSync(outside);
    const original = {
      tokens: { access_token: "fixture-token", account_id: "fixture-account" },
      last_refresh: new Date(Date.now() - 10000).toISOString(),
    };
    writeFileSync(source, JSON.stringify(original));
    writeFileSync(
      resolve(outside, "auth.json"),
      JSON.stringify({ ...original, last_refresh: new Date().toISOString() }),
    );
    symlinkSync(outside, resolve(home, ".codex"));
    const config = {
      root,
      repositoryRoot: root,
      image: "fixture",
      codexAuthFile: source,
    };
    returnCredentials(config, "codex", home);
    assert.equal(readFileSync(source, "utf8"), JSON.stringify(original));
    assert.throws(
      () => credentials(config, "codex", home),
      /Unsafe provider credential path/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("development reload restarts only the service whose source graph changed", () => {
  const graph = (entry: string) => sourceGraph(resolve(entry));
  const app = graph("server/index.ts"),
    worker = graph("server/worker.ts");
  assert.ok(app.has(resolve("server/app.ts")));
  assert.ok(!worker.has(resolve("server/app.ts")));
  assert.ok(worker.has(resolve("server/runtime.ts")));
  assert.ok(!app.has(resolve("server/runtime.ts")));
  for (const shared of [app, worker])
    assert.ok(shared.has(resolve("shared/types.ts")));
  const root = mkdtempSync(resolve(tmpdir(), "workbench-graph-"));
  try {
    mkdirSync(resolve(root, "lib"));
    writeFileSync(
      resolve(root, "entry.ts"),
      'import type { B } from "./lib/b.ts";\nconst c = await import("./c.ts");\nimport "node:fs";\n',
    );
    writeFileSync(resolve(root, "lib/b.ts"), 'export * from "../entry.ts";\n');
    writeFileSync(resolve(root, "c.ts"), "export {};\n");
    writeFileSync(resolve(root, "unused.ts"), "export {};\n");
    assert.deepEqual(
      [...sourceGraph(resolve(root, "entry.ts"))].sort(),
      ["c.ts", "entry.ts", "lib/b.ts"].map((f) => resolve(root, f)).sort(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
