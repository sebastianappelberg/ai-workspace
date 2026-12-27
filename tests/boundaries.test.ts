// Module boundaries, as an allowlist: each module lists what it may import and
// anything else fails. This is what lets the runner and the connections module
// move to their own servers by changing only their wiring.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import test from "node:test";
import { parseSync } from "vite";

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
/**
 * Each harness's adapter: what the worker runs and parses for it. Adapters
 * depend only on common.ts and shared/, never another adapter or the worker,
 * and only server/harness/index.ts reaches them.
 */
function harnessAdapterModules(): Record<string, Module> {
  return Object.fromEntries(
    readdirSync(resolve(root, "server/harness"), { withFileTypes: true })
      .filter(
        (e) =>
          e.isFile() &&
          e.name.endsWith(".ts") &&
          e.name !== "index.ts" &&
          e.name !== "common.ts",
      )
      .map((e) => [
        `harness/${e.name.slice(0, -3)}`,
        {
          files: [`server/harness/${e.name}`],
          imports: ["server/harness/common.ts", "shared/"],
          packages: [],
          builtins: [],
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
  // Each harness's directory-wide rule: nothing under server/harness/ may
  // depend on the worker, packages, or builtins, and outside code reaches it
  // only through server/harness/index.ts.
  harness: {
    files: ["server/harness/"],
    imports: ["server/harness/", "shared/"],
    packages: [],
    builtins: [],
    exposes: ["server/harness/index.ts"],
  },
  // Shared harness adapter helpers: never import an adapter or the worker.
  "harness/common": {
    files: ["server/harness/common.ts"],
    imports: ["shared/"],
    packages: [],
    builtins: [],
    exposes: [],
  },
  ...harnessAdapterModules(),
  // Authority policy table: pure rules shared by application and worker prompts.
  authority: {
    files: ["server/authority.ts"],
    imports: ["shared/types.ts"],
    packages: [],
    builtins: [],
    exposes: "all",
  },
  // Application/worker/tool wire contract: pure schemas and types, no I/O.
  protocol: {
    files: ["server/protocol.ts"],
    imports: ["shared/", "server/validation.ts"],
    packages: ["zod"],
    builtins: [],
    exposes: "all",
  },
  // Durable SQLite storage: stays below the domain and never imports server/.
  store: {
    files: ["server/store.ts"],
    imports: ["contract/records.ts", "shared/types.ts"],
    packages: [],
    builtins: ["crypto", "fs", "path", "sqlite"],
    exposes: "all",
  },
  // Forward-only schema migrations: depends only on the store and filesystem.
  migrations: {
    files: ["server/migrations.ts"],
    imports: ["server/store.ts"],
    packages: [],
    builtins: ["fs"],
    exposes: "all",
  },
  repositoryInstructions: {
    files: ["server/repository-instructions.ts"],
    imports: [],
    packages: [],
    builtins: ["fs", "path"],
    exposes: "all",
  },
  // Trusted Docker and session Git runtime: reached only through server/runtime.ts.
  // Omitting "server/runtime.ts" from imports also prevents submodules under
  // server/runtime/ from importing the facade even as a type.
  runtime: {
    files: ["server/runtime.ts", "server/runtime/"],
    imports: [
      "server/runtime/",
      "contract/",
      "shared/types.ts",
      "server/auth.ts",
      "server/engine-dns.ts",
      "server/execution.ts",
      "server/files.ts",
      "server/follow-machine.ts",
      "server/git-credentials.ts",
      "server/harnesses.ts",
      "server/protocol.ts",
      "server/resources.ts",
      "server/sources.ts",
      "server/validation.ts",
    ],
    packages: [],
    builtins: [
      "child_process",
      "crypto",
      "fs",
      "fs/promises",
      "net",
      "path",
      "timers/promises",
    ],
    exposes: ["server/runtime.ts"],
  },
  // Which long-idle sessions give back dependencies: a decision over records,
  // whose work and removal the worker supplies.
  idleDependencies: {
    files: ["server/idle-dependencies.ts"],
    imports: ["contract/redact.ts", "server/runtime.ts", "shared/types.ts"],
    packages: [],
    builtins: [],
    exposes: "all",
  },
  // Shared runtime types and pure helpers: strict leaf with no sibling or I/O imports.
  "runtime/types": {
    files: ["server/runtime/types.ts"],
    imports: [
      "shared/types.ts",
      "server/execution.ts",
      "server/follow-machine.ts",
    ],
    packages: [],
    builtins: ["crypto"],
    exposes: [],
  },
  // Core durable domain logic: orchestrates SQLite state behind the Domain
  // facade. Outside code reaches it only through server/domain.ts, and nothing
  // under server/domain/ may import server/domain.ts or I/O builtins.
  domain: {
    files: ["server/domain.ts", "server/domain/"],
    imports: [
      "server/domain/",
      "contract/",
      "shared/",
      "server/authority.ts",
      "server/ci.ts",
      "server/delivery-machine.ts",
      "server/follow-machine.ts",
      "server/fresh-start.ts",
      "server/leases.ts",
      "server/operations.ts",
      "server/protocol.ts",
      "server/providers.ts",
      "server/repository-operations.ts",
      "server/signals.ts",
      "server/snippets.ts",
      "server/store.ts",
      "server/untrusted.ts",
      "server/workspace-project.ts",
    ],
    packages: [],
    builtins: ["crypto"],
    exposes: ["server/domain.ts"],
  },
  // The Workspace agent's tools and proposals: reached only through its
  // facade, with shared helpers in leaf submodules and no imports back to
  // the facade.
  workspace: {
    files: ["server/workspace.ts", "server/workspace/"],
    imports: [
      "server/workspace/",
      "server/store.ts",
      "server/domain.ts",
      "server/actions.ts",
      "server/connections/index.ts",
      "server/validation.ts",
      "server/protocol.ts",
      "server/authority.ts",
      "server/signals.ts",
      "server/automations.ts",
      "server/snippets.ts",
      "contract/",
      "shared/",
      "integrations/index.ts",
    ],
    packages: ["zod"],
    builtins: ["crypto"],
    exposes: ["server/workspace.ts"],
  },
  // Preview session hosts, one-time/share grants, and proxy target checks:
  // shared by the application, route handlers, and preview gateway/doors.
  previewGrants: {
    files: ["server/preview-grants.ts"],
    imports: ["server/store.ts", "server/auth.ts"],
    packages: [],
    builtins: ["crypto"],
    exposes: "all",
  },
  // Who uses a session's preview, and starting it through the worker: shared
  // by the application, route handlers, and preview gateway/doors.
  previewUse: {
    files: ["server/preview-use.ts"],
    imports: [
      "server/gateway.ts",
      "server/protocol.ts",
      "server/store.ts",
      "shared/",
      "contract/",
    ],
    packages: [],
    builtins: [],
    exposes: "all",
  },
  // What answers a reverse proxy rather than a visitor: whether a hostname may
  // get a certificate, and whether requests arrive as they were sent.
  frontDoor: {
    files: ["server/tls-ask.ts", "server/front-door.ts"],
    imports: ["server/auth.ts", "server/preview-grants.ts", "server/store.ts"],
    packages: ["ws"],
    builtins: ["crypto", "http", "stream"],
    exposes: "all",
  },
  // HTTP route registrars: reached only through server/routes/index.ts, never
  // importing server/app.ts, server/preview.ts, or worker/runtime modules.
  routes: {
    files: ["server/routes/"],
    imports: [
      "server/routes/",
      "server/actions.ts",
      "server/approvals.ts",
      "server/auth.ts",
      "server/authority.ts",
      "server/domain.ts",
      "server/gateway.ts",
      "server/github.ts",
      "server/host-update.ts",
      "server/preview-grants.ts",
      "server/preview-use.ts",
      "server/protocol.ts",
      "server/push.ts",
      "server/quotas.ts",
      "server/signals.ts",
      "server/store.ts",
      "server/sub-sessions.ts",
      "server/validation.ts",
      "server/workspace.ts",
      "shared/",
      "contract/",
    ],
    packages: ["hono", "zod"],
    builtins: ["crypto"],
    exposes: ["server/routes/index.ts"],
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
function stringLiteral(node: Record<string, unknown> | null | undefined) {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const value = (
      node.quasis[0] as { value?: { cooked?: string | null; raw?: string } }
    )?.value;
    return value?.cooked ?? value?.raw;
  }
  return undefined;
}
/** Every module import a file makes: static, re-exported, type, or dynamic. */
function importsOf(
  file: string,
  source = readFileSync(resolve(root, file), "utf8"),
): ImportEdge[] {
  const parsed = parseSync(file, source);
  assert.deepEqual(
    parsed.errors.map((e) => e.message),
    [],
    `Could not parse ${file}`,
  );
  const edges: ImportEdge[] = [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const n = node as Record<string, unknown>;
    switch (n.type) {
      case "ImportDeclaration": {
        const spec = stringLiteral(n.source as Record<string, unknown>);
        if (spec !== undefined)
          edges.push({ specifier: spec, typeOnly: n.importKind === "type" });
        return;
      }
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration": {
        const spec = stringLiteral(n.source as Record<string, unknown>);
        if (spec !== undefined)
          edges.push({ specifier: spec, typeOnly: n.exportKind === "type" });
        break;
      }
      case "TSImportEqualsDeclaration": {
        const ref = n.moduleReference as Record<string, unknown> | undefined;
        if (ref?.type === "TSExternalModuleReference") {
          const spec = stringLiteral(ref.expression as Record<string, unknown>);
          if (spec !== undefined)
            edges.push({ specifier: spec, typeOnly: n.importKind === "type" });
        }
        return;
      }
      case "TSImportType": {
        const spec = stringLiteral(n.source as Record<string, unknown>);
        if (spec !== undefined) edges.push({ specifier: spec, typeOnly: true });
        break;
      }
      case "ImportExpression": {
        const spec = stringLiteral(n.source as Record<string, unknown>);
        edges.push({
          specifier: spec ?? "<dynamic module>",
          typeOnly: false,
        });
        break;
      }
      case "CallExpression": {
        const callee = n.callee as Record<string, unknown> | undefined;
        const args = Array.isArray(n.arguments) ? n.arguments : [];
        if (
          callee?.type === "Identifier" &&
          callee.name === "require" &&
          args.length > 0
        ) {
          const spec = stringLiteral(args[0] as Record<string, unknown>);
          edges.push({
            specifier: spec ?? "<dynamic module>",
            typeOnly: false,
          });
        }
        break;
      }
    }
    for (const [key, value] of Object.entries(n))
      if (key !== "type" && value && typeof value === "object") visit(value);
  };
  visit(parsed.program);
  return edges;
}
/** Every module specifier a file names: static, re-exported or dynamic. */
function specifiers(
  file: string,
  source = readFileSync(resolve(root, file), "utf8"),
) {
  return importsOf(file, source).map((edge) => edge.specifier);
}
function importCycles(graph: Map<string, string[]>) {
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
const sourceExtensions = [".ts", ".tsx", ".mjs"];
function resolveSource(
  file: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | undefined {
  const target = resolved(file, specifier);
  if (known.has(target)) return target;
  const directoryOnly = /(?:^|\/)\.{1,2}$|\/$/.test(specifier);
  if (!directoryOnly) {
    if (target.endsWith(".js")) {
      const stem = target.slice(0, -3);
      for (const ext of [".ts", ".tsx"]) {
        if (known.has(stem + ext)) return stem + ext;
      }
    } else if (target.endsWith(".jsx")) {
      const stem = target.slice(0, -4);
      for (const ext of [".tsx", ".ts"]) {
        if (known.has(stem + ext)) return stem + ext;
      }
    }
    for (const ext of sourceExtensions) {
      if (known.has(target + ext)) return target + ext;
    }
  }
  const dirPrefix = target ? `${target}/` : "";
  for (const ext of sourceExtensions) {
    if (known.has(`${dirPrefix}index${ext}`)) return `${dirPrefix}index${ext}`;
  }
  return undefined;
}
function importGraph(files: string[], readSource?: (file: string) => string) {
  const known = new Set(files);
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const deps = new Set<string>();
    for (const edge of importsOf(file, readSource?.(file))) {
      if (!edge.specifier.startsWith(".")) continue;
      const target = resolveSource(file, edge.specifier, known);
      if (target) deps.add(target);
    }
    graph.set(file, [...deps].sort());
  }
  return graph;
}
const packageOf = (specifier: string) =>
  specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
const builtin = (specifier: string) =>
  specifier.startsWith("node:") || builtinModules.includes(specifier);

/** Each import a file makes that its module's allowlist doesn't cover. */
function fileViolations(name: string, file: string, source?: string) {
  const module = modules[name];
  const found: string[] = [];
  for (const specifier of specifiers(file, source)) {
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
/** Each import a module's files make that its allowlist doesn't cover. */
function violations(name: string) {
  return filesOf(modules[name].files).flatMap((file) =>
    fileViolations(name, file),
  );
}
function exposureViolations(file: string, target: string) {
  const found: string[] = [];
  for (const [name, module] of Object.entries(modules))
    if (
      inside(target, module.files) &&
      module.exposes !== "all" &&
      !module.exposes.includes(target)
    )
      found.push(`${file} reaches into ${name}: ${target}`);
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
      found.push(...exposureViolations(file, resolved(file, specifier)));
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

test("module discovery handles regexes, postfix division, JSX text, and statement-level type imports", () => {
  assert.deepEqual(
    importsOf(
      "fixture.tsx",
      `
    // import './commented.ts';
    import type { A } from './type-only.ts';
    import type DefaultType from './default-type.ts';
    import type Étiquette from './unicode-type.ts';
    import type * as NsType from './ns-type.ts';
    import type from './value-named-type.ts';
    import { type B, type C } from './inline-types.ts';
    import { type D, value } from './mixed.ts';
    export type { E } from './reexport-type.ts';
    export { type F } from './inline-reexport.ts';
    const query = new URLSearchParams();
    query.set("from", "2026-01-01");
    const quotePattern = /'/g;
    const blockCommentRegex = /\\/*$/;
    export { afterBlock } from "./after-block-regex.ts";
    function matchTrailingSlash(flag: boolean) {
      if (flag) /\\/*$/;
      return import("./after-unbraced-if.ts");
    }
    const slashCommentRegex = /https?:\\/\\//; const afterSlash = import("./after-slash-regex.ts");
    const afterPostfix = i++ / 2 + import("./after-postfix-div.ts") / 3;
    const divided = a / b / c;
    const propDiv = obj.return / 2;
    const view = <div>/a {import("./in-jsx-text.ts")} /b<code>/api</code></div>;
    const text = "import('./inside-string.ts')";
    const loaded = import("./after-regex.ts");
  `,
    ),
    [
      { specifier: "./type-only.ts", typeOnly: true },
      { specifier: "./default-type.ts", typeOnly: true },
      { specifier: "./unicode-type.ts", typeOnly: true },
      { specifier: "./ns-type.ts", typeOnly: true },
      { specifier: "./value-named-type.ts", typeOnly: false },
      { specifier: "./inline-types.ts", typeOnly: false },
      { specifier: "./mixed.ts", typeOnly: false },
      { specifier: "./reexport-type.ts", typeOnly: true },
      { specifier: "./inline-reexport.ts", typeOnly: false },
      { specifier: "./after-block-regex.ts", typeOnly: false },
      { specifier: "./after-unbraced-if.ts", typeOnly: false },
      { specifier: "./after-slash-regex.ts", typeOnly: false },
      { specifier: "./after-postfix-div.ts", typeOnly: false },
      { specifier: "./in-jsx-text.ts", typeOnly: false },
      { specifier: "./after-regex.ts", typeOnly: false },
    ],
  );
});

test("the directory-wide harness rule covers nested and .mjs helpers alongside per-adapter isolation", () => {
  for (const helper of [
    "server/harness/nested/helper.ts",
    "server/harness/helper.mjs",
  ]) {
    assert.ok(inside(helper, modules.harness.files));
    assert.ok(
      fileViolations(
        "harness",
        helper,
        `import { Runtime } from "${helper.includes("nested/") ? "../../" : "../"}runtime.ts";`,
      ).some((line) => line.includes("server/runtime.ts")),
    );
    assert.ok(
      exposureViolations("server/worker.ts", helper).some((line) =>
        line.includes("reaches into harness"),
      ),
    );
  }
  assert.deepEqual(
    exposureViolations("server/worker.ts", "server/harness/index.ts"),
    [],
  );
  assert.ok(
    fileViolations(
      "harness/codex",
      "server/harness/codex.ts",
      `import { claude } from "./claude.ts";`,
    ).some((line) => line.includes("server/harness/claude.ts")),
  );
});

test("workspace submodules stay behind the facade and respect connection boundaries", () => {
  assert.deepEqual(
    exposureViolations("server/app.ts", "server/workspace.ts"),
    [],
  );
  assert.ok(
    exposureViolations("server/app.ts", "server/workspace/shared.ts").some(
      (line) => line.includes("reaches into workspace"),
    ),
  );
  assert.ok(
    fileViolations(
      "workspace",
      "server/workspace/shared.ts",
      `import type { createWorkspace } from "../workspace.ts";`,
    ).some((line) => line.includes("server/workspace.ts")),
  );
  assert.ok(
    fileViolations(
      "workspace",
      "server/workspace/writes.ts",
      `import { accessRequestSchema } from "../connections/access.ts";`,
    ).some((line) => line.includes("server/connections/access.ts")),
  );
});

test("imports across source files have no circular dependencies", () => {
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
  assert.deepEqual(importCycles(importGraph(files)), []);
});

test("cycle detection catches circular dependencies across relative specifiers and type-only imports", () => {
  const sources: Record<string, string> = {
    "web/review-a.ts": `import type { B } from "./review-b";\nexport interface A { b: B; }`,
    "web/review-b.ts": `import type { A } from "./review-a.ts";\nexport interface B { a: A; }`,
    "web/dir-a.tsx": `import { x } from "./sub";\nexport const a = x;`,
    "web/sub/index.tsx": `export { y as x } from "../js-b.js";`,
    "web/js-b.ts": `import { a } from "./dir-a.jsx";\nexport const y = a;`,
  };
  assert.deepEqual(
    importCycles(importGraph(Object.keys(sources), (file) => sources[file])),
    [
      "web/dir-a.tsx -> web/sub/index.tsx -> web/js-b.ts -> web/dir-a.tsx",
      "web/review-a.ts -> web/review-b.ts -> web/review-a.ts",
    ],
  );
  const rawSources: Record<string, string> = {
    "web/raw-a.ts": `import source from "./raw-b.ts?raw";\nexport const text = source;`,
    "web/raw-b.ts": `import { text } from "./raw-a.ts";\nexport const value = text;`,
  };
  assert.deepEqual(
    importCycles(
      importGraph(Object.keys(rawSources), (file) => rawSources[file]),
    ),
    [],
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

test("runtime submodules stay behind server/runtime.ts without importing the facade or domain", () => {
  assert.deepEqual(
    exposureViolations("server/worker.ts", "server/runtime.ts"),
    [],
  );
  assert.ok(
    exposureViolations("server/worker.ts", "server/runtime/types.ts").some(
      (line) => line.includes("reaches into runtime"),
    ),
  );
  assert.ok(
    exposureViolations("server/worker.ts", "server/runtime/engine.ts").some(
      (line) => line.includes("reaches into runtime"),
    ),
  );
  assert.ok(
    fileViolations(
      "runtime",
      "server/runtime/engine.ts",
      `import type { Runtime } from "../runtime.ts";`,
    ).some((line) => line.includes("server/runtime.ts")),
  );
  assert.ok(
    fileViolations(
      "runtime",
      "server/runtime/engine.ts",
      `import { ensure } from "../domain.ts";`,
    ).some((line) => line.includes("server/domain.ts")),
  );
  assert.ok(
    fileViolations(
      "runtime/types",
      "server/runtime/types.ts",
      `import { engineImage } from "./engine.ts";\nimport { readFileSync } from "node:fs";`,
    ).some((line) => line.includes("server/runtime/engine.ts")),
  );
  assert.ok(
    fileViolations(
      "runtime/types",
      "server/runtime/types.ts",
      `import { readFileSync } from "node:fs";`,
    ).some((line) => line.includes("builtin node:fs")),
  );
});

test("the domain allowlist exposes only server/domain.ts and rejects domain.ts or I/O imports inside server/domain/", () => {
  assert.deepEqual(exposureViolations("server/app.ts", "server/domain.ts"), []);
  assert.ok(
    exposureViolations("server/app.ts", "server/domain/sessions.ts").some(
      (line) => line.includes("reaches into domain"),
    ),
  );
  assert.ok(
    fileViolations(
      "domain",
      "server/domain/sessions.ts",
      `import type { Domain } from "../domain.ts";`,
    ).some((line) => line.includes("server/domain.ts")),
  );
  assert.ok(
    fileViolations(
      "domain",
      "server/domain/sessions.ts",
      `import { readFileSync } from "node:fs";`,
    ).some((line) => line.includes("builtin node:fs")),
  );
});

test("routes stay encapsulated behind server/routes/index.ts and isolated from app, runtime, and previewGrants from hono", () => {
  assert.ok(
    fileViolations(
      "routes",
      "server/routes/sessions.ts",
      `import type { createApp } from "../app.ts";`,
    ).some((line) => line.includes("server/app.ts")),
  );
  assert.ok(
    fileViolations(
      "routes",
      "server/routes/environment.ts",
      `import { Runtime } from "../runtime.ts";`,
    ).some((line) => line.includes("server/runtime.ts")),
  );
  assert.ok(
    exposureViolations("server/index.ts", "server/routes/sessions.ts").some(
      (line) => line.includes("reaches into routes"),
    ),
  );
  assert.deepEqual(
    exposureViolations("server/app.ts", "server/routes/index.ts"),
    [],
  );
  assert.ok(
    fileViolations(
      "previewGrants",
      "server/preview-grants.ts",
      `import { Hono } from "hono";`,
    ).some((line) => line.includes("package hono")),
  );
});
