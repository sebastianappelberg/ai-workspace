import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { acquireInstallation } from "../server/installation.ts";

function runPlainNode(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      PATH: process.env.PATH,
      ...env,
    },
  });
}

test("TypeScript config enforces erasable syntax for Node type stripping", () => {
  const tsconfig = JSON.parse(readFileSync("tsconfig.json", "utf8"));
  assert.equal(tsconfig.compilerOptions?.erasableSyntaxOnly, true);
});

test("systemd units, package scripts, and local launcher invoke plain node without tsx", () => {
  const units: [string, string][] = [
    ["deploy/ai-workspace.service", "server/index.ts"],
    ["deploy/ai-workspace-worker.service", "server/worker.ts"],
    ["deploy/ai-workspace-runner.service", "runner/main.ts"],
  ];
  for (const [unit, entry] of units) {
    const content = readFileSync(unit, "utf8");
    assert.match(
      content,
      new RegExp(`^ExecStart=/opt/ai-workspace/bin/node ${entry}$`, "m"),
      unit,
    );
    assert.doesNotMatch(content, /\btsx\b/, unit);
  }

  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const { scripts } = pkg;
  assert.equal(pkg.dependencies?.tsx, undefined, "dependencies.tsx");
  assert.equal(pkg.devDependencies?.tsx, undefined, "devDependencies.tsx");
  const plainScripts = [
    "local",
    ...Object.keys(scripts).filter((name) => name.startsWith("local:")),
    "dev",
    "start",
    "worker",
    "test",
    "test:unit",
    "test:launcher",
    "test:containers",
    "test:operations",
    "format:check",
  ];
  for (const name of plainScripts) {
    assert.doesNotMatch(
      scripts[name],
      /\btsx\b/,
      `package.json script ${name}`,
    );
  }

  const launcher = readFileSync("scripts/local.ts", "utf8");
  assert.doesNotMatch(launcher, /"--import",\s*"tsx"/);
  const launcherFixture = readFileSync("tests/launcher-fixture.ts", "utf8");
  assert.doesNotMatch(launcherFixture, /\btsx\b/);
});

test("backend entrypoints and local launcher run directly under plain node", () => {
  using root = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-plain-node-"),
  );

  const runner = runPlainNode(["runner/main.ts"], {});
  assert.equal(runner.status, 1, runner.stdout + runner.stderr);
  assert.match(runner.stderr, /needs RUNNER_TOKEN and RUNNER_DIR/);

  const worker = runPlainNode(["server/worker.ts"], {
    WORKER_TOKEN: "fixture",
    WORKER_PORT: "0",
    WORKER_PEERS: "172.16.0.0",
    WORKSPACE_URL: "http://127.0.0.1:9",
    EXECUTION_DIR: resolve(root.path, "executions"),
    REPOSITORY_ROOT: root.path,
  });
  assert.equal(worker.status, 1, worker.stdout + worker.stderr);
  assert.match(worker.stderr, /WORKER_PEERS:/);

  const dataDir = resolve(root.path, "data");
  const database = resolve(dataDir, "workbench.sqlite");
  const release = acquireInstallation(database);
  try {
    const app = runPlainNode(["server/index.ts"], {
      DATA_DIR: dataDir,
      APP_ORIGIN: "http://localhost:39992",
      PORT: "39992",
    });
    assert.equal(app.status, 1, app.stdout + app.stderr);
    assert.match(
      app.stderr,
      /Another workbench application owns this database/,
    );
  } finally {
    release();
  }

  const home = resolve(root.path, "home");
  const local = runPlainNode(["scripts/local.ts", "setup"], {
    HOME: home,
    WORKBENCH_HOME: home,
  });
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.match(local.stdout, /Local configuration:/);
});
