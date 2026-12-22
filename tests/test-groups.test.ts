import test from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync, readdirSync } from "node:fs";
import { matchesGlob } from "node:path";

test("every unit test file runs in exactly one of test:unit and test:launcher, by its name", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const pattern = (script: string): string =>
    scripts[script].split(" ").at(-1).replaceAll('"', "");
  const existing = readdirSync("tests")
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => `tests/${f}`);
  const [all, unit, launcher] = ["test", "test:unit", "test:launcher"].map(
    pattern,
  );
  // As Node expands them, no file is in both groups or in neither.
  const found = (p: string) => globSync(p).map((f) => f.replaceAll("\\", "/"));
  assert.deepEqual(found(all).sort(), existing.sort());
  assert.deepEqual([...found(unit), ...found(launcher)].sort(), existing);
  // verify:unit is verify without the launcher tests.
  assert.equal(
    scripts["verify:unit"],
    scripts.verify.replace(/npm test$/, "npm run test:unit"),
  );
  // A new file falls where its name says.
  const groups = (f: string) => [unit, launcher].map((p) => matchesGlob(f, p));
  assert.deepEqual(groups("tests/launcher-new.test.ts"), [false, true]);
  assert.deepEqual(groups("tests/new-launcher.test.ts"), [true, false]);
});
