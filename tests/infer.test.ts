import test from "node:test";
import assert from "node:assert/strict";
import { inferDefinition } from "../server/infer.ts";
import { defaultDefinition } from "../shared/types.ts";

const repo =
  (files: Record<string, unknown>) =>
  (path: string): string | undefined =>
    path in files
      ? typeof files[path] === "string"
        ? (files[path] as string)
        : JSON.stringify(files[path])
      : undefined;

test("framework development servers listen on all interfaces at their own port", () => {
  const vite = inferDefinition(
    defaultDefinition(),
    repo({
      "package.json": { scripts: { dev: "vite", test: "vitest run" } },
      "package-lock.json": "{}",
    }),
  );
  assert.equal(vite.setup, "npm ci");
  assert.equal(
    vite.start,
    "npm run dev -- --host 0.0.0.0 --port 5173 --strictPort",
  );
  assert.deepEqual(vite.ports, [5173]);
  assert.equal(vite.test, "npm run test");
  assert.equal(vite.testOnTurn, undefined);
  const next = inferDefinition(
    defaultDefinition(),
    repo({
      "package.json": { scripts: { dev: "next dev --turbopack" } },
      "pnpm-lock.yaml": "",
    }),
  );
  assert.equal(next.setup, "corepack pnpm install --frozen-lockfile");
  assert.equal(next.start, "corepack pnpm run dev -H 0.0.0.0 -p 3000");
  assert.deepEqual(next.ports, [3000]);
  const astro = inferDefinition(
    defaultDefinition(),
    repo({
      "package.json": { scripts: { dev: "astro dev" } },
      "yarn.lock": "",
    }),
  );
  assert.equal(astro.start, "corepack yarn run dev --host 0.0.0.0 --port 4321");
  assert.deepEqual(astro.ports, [4321]);
});
test("flags a framework script already sets are kept and composite scripts get HOST and PORT", () => {
  const set = (dev: string) =>
    inferDefinition(
      defaultDefinition(),
      repo({ "package.json": { scripts: { dev } } }),
    );
  const configured = set("vite --host 0.0.0.0 --port 5174");
  assert.equal(configured.setup, "npm install");
  assert.equal(configured.start, "npm run dev");
  assert.deepEqual(configured.ports, [5174]);
  const port = set("vite --port=4000");
  assert.equal(port.start, "npm run dev -- --host 0.0.0.0");
  assert.deepEqual(port.ports, [4000]);
  const composite = set(
    "concurrently 'tsx watch server.ts' 'vite --host 127.0.0.1'",
  );
  assert.equal(composite.start, "HOST=0.0.0.0 PORT=3000 npm run dev");
  assert.deepEqual(composite.ports, [3000]);
  const server = inferDefinition(
    defaultDefinition(),
    repo({ "package.json": { scripts: { start: "node server.js" } } }),
  );
  assert.equal(server.start, "HOST=0.0.0.0 PORT=3000 npm run start");
});
test("CLIs and libraries have no preview and record their tests every turn", () => {
  const cli = inferDefinition(
    defaultDefinition(),
    repo({
      "package.json": {
        bin: { tool: "cli.js" },
        scripts: { test: "node --test" },
      },
      "package-lock.json": "{}",
    }),
  );
  assert.equal(cli.setup, "npm ci");
  assert.equal(cli.start, "");
  assert.deepEqual(cli.ports, []);
  assert.equal(cli.testOnTurn, true);
  const go = inferDefinition(
    defaultDefinition(),
    repo({ "go.mod": "module x" }),
  );
  // The image has no Go; setup installs go.mod's release into the toolchains cache.
  assert.match(go.setup, /\$WORKBENCH_TOOLCHAINS\/go\$v/);
  assert.match(go.setup, /sha256sum -c/);
  assert.match(go.setup, /\ngo mod download$/);
  assert.equal(go.test, "go test ./...");
  assert.deepEqual(go.ports, []);
  assert.equal(go.testOnTurn, true);
});
test("configured commands, unknown stacks and broken manifests keep the definition", () => {
  const configured = { ...defaultDefinition(), setup: "make deps" };
  assert.deepEqual(
    inferDefinition(
      configured,
      repo({ "package.json": { scripts: { dev: "vite" } } }),
    ),
    configured,
  );
  assert.deepEqual(
    inferDefinition(defaultDefinition(), repo({})),
    defaultDefinition(),
  );
  assert.deepEqual(
    inferDefinition(defaultDefinition(), repo({ "package.json": "{not json" })),
    defaultDefinition(),
  );
});
