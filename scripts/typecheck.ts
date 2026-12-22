import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";

// The type check of `npm run check` and `npm run build`. It reuses the previous
// run's results, kept in node_modules, which Git and releases leave out. tsc
// fails when it cannot write that file, so a checkout where it can't, as in
// read-only turns, is checked without it. That is why tsconfig.json does not
// turn this on: a plain `tsc --noEmit` must keep working there too.
const root = resolve(import.meta.dirname, "..");
const results = resolve(root, "node_modules/.cache/tsc/typecheck.tsbuildinfo");

process.chdir(root);
process.argv.push("--noEmit");
try {
  mkdirSync(dirname(results), { recursive: true });
  closeSync(openSync(results, "a"));
  process.argv.push("--incremental", "--tsBuildInfoFile", results);
} catch {
  /* Not writable: the check only takes longer. */
}
await import(
  new URL("../node_modules/typescript/bin/tsc", import.meta.url).href
);
