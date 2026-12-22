import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

const root = resolve(import.meta.dirname, "..");
const good = "export const a = 1;\n";

function setup(directory: string) {
  const checkout = resolve(directory, "repo");
  const sharedDirectory = resolve(directory, "shared");
  const shared = resolve(sharedDirectory, "cache.json");
  mkdirSync(sharedDirectory);
  return {
    checkout,
    shared,
    sharedDirectory,
    /** A new session's checkout: same path, new timestamps, no cache. */
    fresh(source = good) {
      rmSync(checkout, { recursive: true, force: true });
      mkdirSync(resolve(checkout, "node_modules"), { recursive: true });
      writeFileSync(resolve(checkout, "package.json"), "{}\n");
      const file = resolve(checkout, "a.ts");
      writeFileSync(file, source);
      const time = Math.random() * 1e9;
      utimesSync(file, time, time);
    },
    run(mode: "--check" | "--write", cache: string | undefined = shared) {
      const { PRETTIER_SHARED_CACHE: _, ...env } = process.env;
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          resolve(root, "scripts/prettier.ts"),
          mode,
          "--cache",
          "a.ts",
        ],
        {
          cwd: checkout,
          encoding: "utf8",
          env: cache ? { ...env, PRETTIER_SHARED_CACHE: cache } : env,
        },
      );
      return { status: result.status, output: result.stdout + result.stderr };
    },
  };
}

test("a fresh checkout starts from the shared Prettier cache and still reports bad formatting", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "prettier-cache-"));
  const f = setup(dir.path);
  f.fresh();
  assert.equal(f.run("--check").status, 0);
  assert.deepEqual(readdirSync(f.sharedDirectory), ["cache.json"]);

  // Only --write says whether a result came from the cache.
  f.fresh();
  const cached = f.run("--write");
  assert.equal(cached.status, 0, cached.output);
  assert.match(stripVTControlCharacters(cached.output), /a\.ts .*\(cached\)/);

  f.fresh("export const a  = 1;\n");
  const bad = f.run("--check");
  assert.equal(bad.status, 1);
  assert.match(bad.output, /a\.ts/);
});

test("a damaged or unusable shared Prettier cache only costs time", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "prettier-cache-"));
  const f = setup(dir.path);
  for (const damaged of ["", '[["1","2', "null"]) {
    writeFileSync(f.shared, damaged);
    f.fresh();
    const result = f.run("--check");
    assert.equal(result.status, 0, result.output);
    assert.ok(readFileSync(f.shared, "utf8").includes("hashOfOptions"));
  }
  // A missing directory, a file in its place, and one without permissions.
  const file = resolve(dir.path, "file");
  writeFileSync(file, "");
  const locked = resolve(dir.path, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    for (const parent of [resolve(dir.path, "missing"), file, locked]) {
      const cache = resolve(parent, "cache.json");
      f.fresh();
      const clean = f.run("--check", cache);
      assert.equal(clean.status, 0, clean.output);
      f.fresh("export const a  = 1;\n");
      const bad = f.run("--check", cache);
      assert.equal(bad.status, 1);
      assert.match(bad.output, /Code style issues found/);
    }
  } finally {
    chmodSync(locked, 0o700);
  }
});

test("without the variable Prettier keeps only the checkout's own cache", () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "prettier-cache-"));
  const f = setup(dir.path);
  f.fresh();
  assert.equal(f.run("--check", "").status, 0);
  assert.ok(
    existsSync(resolve(f.checkout, "node_modules/.cache/prettier")),
    "Prettier's default cache",
  );
  assert.deepEqual(readdirSync(f.sharedDirectory), []);
});
