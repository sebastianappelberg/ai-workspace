// Module boundaries, as an allowlist: each module lists what it may import and
// anything else fails. This is what lets the runner and the connections module
// move to their own servers by changing only their wiring.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const posix = (path: string) => path.split(sep).join("/");

/** The published workbench-ops/1 kit: dependency-free, part of the contract. */
const opsKit = "docs/operations/check.mjs";

interface Module {
  /** Its files: a directory (ending in "/") or single files. */
  files: string[];
  /** Repository paths, directories ending in "/", its files may import. */
  imports: string[];
  /** npm packages its files may import. */
  packages: string[];
  /** When present, only these Node built-ins are allowed (without node:). */
  builtins?: string[];
  /**
   * What code outside it (other than tests) may import: "all", or nothing.
   * A module with a public entry lists that file.
   */
  exposes: "all" | string[];
}

/**
 * Each integration's folder: it imports only the contract and the shared
 * helpers, never another integration or the core, and only the registries
 * reach it.
 */
function integrationModules(): Record<string, Module> {
  return Object.fromEntries(
    readdirSync(resolve(root, "integrations"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== "shared")
      .map((e) => [
        `integrations/${e.name}`,
        {
          files: [`integrations/${e.name}/`],
          imports: [
            `integrations/${e.name}/`,
            "integrations/shared/",
            "contract/",
            opsKit,
          ],
          packages: ["zod"],
          exposes: [],
        },
      ]),
  );
}
const modules: Record<string, Module> = {
  // Schemas and statements only, shared by every side, depending on nothing.
  contract: {
    files: ["contract/", opsKit],
    imports: ["contract/", opsKit],
    packages: ["zod"],
    exposes: "all",
  },
  // The operations runner: a separate service that speaks only the contract,
  // and runs the integrations' adapters from their registry.
  runner: {
    files: ["runner/"],
    imports: ["runner/", "contract/", opsKit, "integrations/adapters.ts"],
    packages: ["zod"],
    exposes: [],
  },
  // The connections module: hosted by the application, reached only through
  // its entry, and reaching its host only through its ports. The lease helper
  // is a dependency-free library it uses.
  connections: {
    files: ["server/connections/"],
    imports: [
      "server/connections/",
      "contract/",
      opsKit,
      "server/leases.ts",
      "integrations/index.ts",
    ],
    packages: ["zod"],
    exposes: ["server/connections/index.ts"],
  },
  // The integrations' registries: descriptions for the application and the
  // UI, and adapters for the runner alone.
  registries: {
    files: ["integrations/index.ts", "integrations/adapters.ts"],
    imports: ["integrations/", "contract/"],
    packages: [],
    exposes: ["integrations/index.ts"],
  },
  // Code shared by integrations, such as what token platforms have in common.
  "integrations/shared": {
    files: ["integrations/shared/"],
    imports: ["integrations/shared/", "contract/", opsKit],
    packages: ["zod"],
    exposes: [],
  },
  ...integrationModules(),
  // The lease helper, a library the connections module uses: it must stay
  // free of the application to go along with it.
  leases: {
    files: ["server/leases.ts"],
    imports: ["server/leases.ts", "contract/"],
    packages: [],
    exposes: "all",
  },
  machines: {
    files: [
      "server/delivery-machine.ts",
      "server/follow-machine.ts",
      "server/validation.ts",
    ],
    imports: [
      "server/delivery-machine.ts",
      "server/follow-machine.ts",
      "server/validation.ts",
      "shared/types.ts",
      "shared/review.ts",
      "contract/approvals.ts",
    ],
    packages: ["zod"],
    builtins: ["crypto"],
    exposes: "all",
  },
  installation: {
    files: ["server/installation.ts"],
    imports: [],
    packages: [],
    builtins: ["fs", "path", "sqlite"],
    exposes: "all",
  },
  // The built UI's files and caching, served by the application and the
  // browser fixture alike.
  staticUi: {
    files: ["server/static-ui.ts"],
    imports: [],
    packages: ["hono", "@hono/node-server"],
    builtins: ["path"],
    exposes: "all",
  },
  // Each harness's adapter: what the worker runs and parses for it. Adapters
  // depend on nothing in the worker, which reaches them through the registry.
  harness: {
    files: ["server/harness/"],
    imports: ["server/harness/", "shared/"],
    packages: [],
    builtins: [],
    exposes: ["server/harness/index.ts"],
  },
  repositoryInstructions: {
    files: ["server/repository-instructions.ts"],
    imports: [],
    packages: [],
    builtins: ["fs", "path"],
    exposes: "all",
  },
};

const sourceFile = /\.(?:tsx?|mjs)$/;
const inside = (path: string, entries: string[]) =>
  entries.some((entry) =>
    entry.endsWith("/") ? path.startsWith(entry) : path === entry,
  );
function filesOf(entries: string[]) {
  return entries.flatMap((entry) =>
    entry.endsWith("/")
      ? readdirSync(resolve(root, entry), { recursive: true, encoding: "utf8" })
          .filter((name) => sourceFile.test(name))
          .map((name) => posix(entry + name))
      : [entry],
  );
}
/** Every module specifier a file names: static, re-exported or dynamic. */
function specifiers(
  file: string,
  source = readFileSync(resolve(root, file), "utf8"),
) {
  const literals = [
    ...source.matchAll(
      /\b(?:from\s*["']([^"']+)["']|(?:import|require)\s*\(?\s*["'`]([^"'`]+)["'`])/g,
    ),
  ].map((match) => match[1] ?? match[2]);
  const dynamic = [
    ...source.matchAll(/\b(?:import|require)\s*\(\s*([^"'`\s])/g),
  ].map(() => "<dynamic module>");
  return [...literals, ...dynamic];
}
const resolved = (file: string, specifier: string) =>
  posix(relative(root, resolve(root, dirname(file), specifier)));
const packageOf = (specifier: string) =>
  specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
const builtin = (specifier: string) =>
  specifier.startsWith("node:") || builtinModules.includes(specifier);

/** Each import a module's files make that its allowlist doesn't cover. */
function violations(name: string) {
  const module = modules[name];
  const found: string[] = [];
  for (const file of filesOf(module.files))
    for (const specifier of specifiers(file)) {
      if (specifier.startsWith(".")) {
        const target = resolved(file, specifier);
        if (!inside(target, module.imports))
          found.push(`${file} imports ${target}`);
      } else if (builtin(specifier)) {
        if (
          module.builtins &&
          !module.builtins.includes(specifier.replace(/^node:/, ""))
        )
          found.push(`${file} imports the builtin ${specifier}`);
      } else if (!module.packages.includes(packageOf(specifier)))
        found.push(`${file} imports the package ${specifier}`);
    }
  return found;
}

for (const name of Object.keys(modules))
  test(`${name} imports only what its allowlist names`, () => {
    assert.ok(filesOf(modules[name].files).length > 0);
    assert.deepEqual(violations(name), []);
  });

test("code outside a module reaches it only through what it exposes", () => {
  const owned = Object.values(modules).flatMap((module) => module.files);
  const found: string[] = [];
  for (const file of filesOf(["server/", "shared/", "web/", "scripts/"])) {
    if (inside(file, owned)) continue;
    for (const specifier of specifiers(file)) {
      if (!specifier.startsWith(".")) continue;
      const target = resolved(file, specifier);
      for (const [name, module] of Object.entries(modules))
        if (
          inside(target, module.files) &&
          module.exposes !== "all" &&
          !module.exposes.includes(target)
        )
          found.push(`${file} reaches into ${name}: ${target}`);
    }
  }
  assert.deepEqual(found, []);
});

test("the allowlist catches an import it doesn't name", () => {
  const module = modules.runner;
  const saved = module.imports;
  module.imports = ["runner/"];
  try {
    assert.ok(
      violations("runner").some((line) => line.includes("contract/")),
      "Narrowing the runner's allowlist reports its contract imports",
    );
  } finally {
    module.imports = saved;
  }
});

test("module discovery covers side effects, reexports and dynamic imports", () => {
  assert.deepEqual(
    specifiers(
      "fixture.ts",
      `
    import 'node:path';
    export { readFile } from 'node:fs/promises';
    import type { Store } from './store.ts';
    const a = import(\`node:net\`);
    const b = require('node:child_process');
    const c = import(variable);
  `,
    ),
    [
      "node:path",
      "node:fs/promises",
      "./store.ts",
      "node:net",
      "node:child_process",
      "<dynamic module>",
    ],
  );
});

test("the machine allowlist refuses I/O builtins and store imports", () => {
  const machine = modules.machines;
  const saved = machine.builtins;
  // Its actual crypto import exercises the same rule as fs, net or process.
  machine.builtins = [];
  try {
    assert.ok(
      violations("machines").some((line) =>
        line.includes("builtin node:crypto"),
      ),
    );
    assert.ok(!inside("server/store.ts", machine.imports));
    assert.ok(
      !saved?.some((name) =>
        ["fs", "net", "http", "child_process", "process"].includes(name),
      ),
    );
  } finally {
    machine.builtins = saved;
  }
});
