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
      "server/automation-machine.ts",
      "server/delivery-machine.ts",
      "server/follow-machine.ts",
      "server/validation.ts",
    ],
    imports: [
      "server/automation-machine.ts",
      "server/delivery-machine.ts",
      "server/follow-machine.ts",
      "server/validation.ts",
      "shared/models.ts",
      "shared/review.ts",
      "shared/signals.ts",
      "shared/types.ts",
      "contract/approvals.ts",
    ],
    packages: ["zod"],
    builtins: ["crypto"],
    exposes: "all",
  },
  // Shared types and pure helpers used by server, worker, and browser UI:
  // depends only on itself, contract/, and zod (no server, web, or Node builtins).
  shared: {
    files: ["shared/"],
    imports: ["shared/", "contract/"],
    packages: ["zod"],
    builtins: [],
    exposes: "all",
  },
  // Browser UI: reaches only shared/, contract/, and integration descriptions
  // (never server/, runner/, integration adapters, or Node builtins).
  web: {
    files: ["web/"],
    imports: ["web/", "shared/", "contract/", "integrations/index.ts"],
    packages: [
      "@codemirror/lang-javascript",
      "@codemirror/language",
      "@codemirror/state",
      "@fontsource-variable/dm-sans",
      "@fontsource-variable/manrope",
      "@lezer/highlight",
      "@xterm/addon-fit",
      "@xterm/xterm",
      "codemirror",
      "lucide-react",
      "react",
      "react-dom",
      "react-markdown",
      "remark-gfm",
    ],
    builtins: [],
    exposes: [],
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
interface ImportEdge {
  specifier: string;
  typeOnly: boolean;
}
/**
 * Replace comments with spaces (keeping newlines) and optionally mask string
 * interiors with spaces so syntax scans ignore text inside comments/strings.
 */
function stripSource(source: string, maskStrings: boolean) {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i++;
      }
      if (i < source.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < source.length) {
        out += "  ";
        i++;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += quote;
      i++;
      while (
        i < source.length &&
        source[i] !== quote &&
        (quote === "`" || source[i] !== "\n")
      ) {
        if (source[i] === "\\") {
          out += maskStrings ? "  " : source[i] + (source[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += maskStrings && source[i] !== "\n" ? " " : source[i];
        i++;
      }
      if (i < source.length) out += source[i];
      continue;
    }
    out += ch;
  }
  return out;
}
function isTypeOnlyClause(clause: string) {
  const trimmed = clause.trim();
  if (/^type\b/.test(trimmed)) return true;
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  const items = trimmed
    .slice(1, -1)
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return items.length > 0 && items.every((part) => /^type\s+/.test(part));
}
/** Every module import a file makes: static, re-exported, or dynamic. */
function importsOf(
  file: string,
  source = readFileSync(resolve(root, file), "utf8"),
): ImportEdge[] {
  const clean = stripSource(source, false);
  const masked = stripSource(source, true);
  const edges: ImportEdge[] = [];
  // Static side-effect imports: `import "spec"`
  for (const match of clean.matchAll(/^[ \t]*import[ \t]*["']([^"']+)["']/gm))
    edges.push({ specifier: match[1], typeOnly: false });
  // Static imports and re-exports with `from "spec"`
  for (const match of clean.matchAll(
    /^[ \t]*(?:import|export)\b([^;]*?)\bfrom[ \t]*["']([^"']+)["']/gm,
  ))
    edges.push({
      specifier: match[2],
      typeOnly: isTypeOnlyClause(match[1]),
    });
  // Dynamic `import(...)` and `require(...)` outside comments and strings
  for (const match of masked.matchAll(/(?<![.\w$])(?:import|require)\s*\(/g)) {
    const start = match.index + match[0].length;
    const arg = clean.slice(start);
    const literal = arg.match(/^\s*["'`]([^"'`]+)["'`]\s*[,)]/);
    if (literal) edges.push({ specifier: literal[1], typeOnly: false });
    else if (/^\s*[^"'`\s)]/.test(arg))
      edges.push({ specifier: "<dynamic module>", typeOnly: false });
  }
  return edges;
}
/** Every module specifier a file names: static, re-exported or dynamic. */
function specifiers(
  file: string,
  source = readFileSync(resolve(root, file), "utf8"),
) {
  return importsOf(file, source).map((edge) => edge.specifier);
}
function runtimeCycles(graph: Map<string, string[]>) {
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const cycles: string[] = [];
  const seen = new Set<string>();
  const visit = (node: string) => {
    state.set(node, "visiting");
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const s = state.get(next);
      if (!s) visit(next);
      else if (s === "visiting") {
        const cycle = stack.slice(stack.indexOf(next));
        const smallest = cycle.reduce((a, b) => (a < b ? a : b));
        const shift = cycle.indexOf(smallest);
        const canonical = [...cycle.slice(shift), ...cycle.slice(0, shift)];
        const label = [...canonical, canonical[0]].join(" -> ");
        if (!seen.has(label)) {
          seen.add(label);
          cycles.push(label);
        }
      }
    }
    stack.pop();
    state.set(node, "done");
  };
  for (const node of [...graph.keys()].sort())
    if (!state.has(node)) visit(node);
  return cycles;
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

test("module discovery ignores string literals and distinguishes type-only imports", () => {
  assert.deepEqual(
    importsOf(
      "fixture.ts",
      `
    // import './commented.ts';
    import type { A } from './type-only.ts';
    import { type B, type C } from './inline-types.ts';
    import { type D, value } from './mixed.ts';
    export type { E } from './reexport-type.ts';
    const query = new URLSearchParams();
    query.set("from", "2026-01-01");
    const quotePattern = /'/g;
    const text = "import('./inside-string.ts')";
    const loaded = import("./after-regex.ts");
  `,
    ),
    [
      { specifier: "./type-only.ts", typeOnly: true },
      { specifier: "./inline-types.ts", typeOnly: true },
      { specifier: "./mixed.ts", typeOnly: false },
      { specifier: "./reexport-type.ts", typeOnly: true },
      { specifier: "./after-regex.ts", typeOnly: false },
    ],
  );
});

test("runtime imports across source files have no circular dependencies", () => {
  const files = filesOf([
    "contract/",
    "integrations/",
    "runner/",
    "server/",
    "shared/",
    "web/",
    "scripts/",
    opsKit,
  ]);
  const known = new Set(files);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const deps = new Set<string>();
    for (const edge of importsOf(file)) {
      if (edge.typeOnly || !edge.specifier.startsWith(".")) continue;
      const target = resolved(file, edge.specifier);
      if (known.has(target)) deps.add(target);
    }
    graph.set(file, [...deps].sort());
  }
  assert.deepEqual(runtimeCycles(graph), []);
});

test("cycle detection catches runtime cycles and ignores type-only imports", () => {
  const graph = new Map<string, string[]>([
    ["a.ts", ["b.ts"]],
    ["b.ts", ["c.ts"]],
    ["c.ts", ["a.ts"]],
  ]);
  assert.deepEqual(runtimeCycles(graph), ["a.ts -> b.ts -> c.ts -> a.ts"]);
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
