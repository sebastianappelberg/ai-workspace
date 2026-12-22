import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

test("the type check reuses results without hiding errors or needing to write them", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-typecheck-"));
  const file = (path: string, content: string) =>
    writeFileSync(resolve(root, path), content);
  const check = () => {
    const r = spawnSync(process.execPath, ["scripts/typecheck.ts"], {
      cwd: root,
      encoding: "utf8",
    });
    return { code: r.status, output: r.stdout + r.stderr };
  };
  const passes = () => assert.deepEqual(check(), { code: 0, output: "" });
  const fails = () => {
    const { code, output } = check();
    assert.notEqual(code, 0);
    assert.match(output, /user\.ts\(2,14\): error TS2322/);
  };
  const typed = (type: string) =>
    file("source.ts", `export const value = {} as ${type};\n`);
  try {
    mkdirSync(resolve(root, "scripts"));
    cpSync("scripts/typecheck.ts", resolve(root, "scripts/typecheck.ts"));
    mkdirSync(resolve(root, "node_modules"));
    symlinkSync(
      resolve("node_modules/typescript"),
      resolve(root, "node_modules/typescript"),
      "junction",
    );
    file("package.json", '{"type":"module"}');
    file(
      "tsconfig.json",
      '{"compilerOptions":{"strict":true,"module":"ESNext","moduleResolution":"Bundler","allowImportingTsExtensions":true,"noEmit":true,"types":[]},"include":["*.ts"]}',
    );
    file(
      "user.ts",
      'import { value } from "./source.ts";\nexport const used: number = value;\n',
    );
    const cache = resolve(root, "node_modules/.cache");
    const results = resolve(cache, "tsc/typecheck.tsbuildinfo");

    typed("number");
    passes();
    assert.ok(existsSync(results));
    passes();
    // An error only in a file that depends on the changed one, and once more
    // with nothing changed.
    typed("string");
    fails();
    fails();
    typed("number");
    passes();
    // Damaged results.
    typed("string");
    writeFileSync(results, "{ damaged");
    fails();
    // Nowhere to write results: a file is where their directory would be.
    rmSync(cache, { recursive: true });
    writeFileSync(cache, "");
    fails();
    typed("number");
    passes();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
