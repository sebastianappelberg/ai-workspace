// Runs Prettier with the given arguments. When PRETTIER_SHARED_CACHE names a
// file, a checkout without a cache of its own starts from that file, and
// replaces it afterwards. Prettier itself only uses the checkout's cache: it
// writes in place and refuses a damaged --cache-location, but starts over from
// a damaged default cache. Sharing is best effort and never affects the result.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const shared = process.env.PRETTIER_SHARED_CACHE;
const own = resolve("node_modules/.cache/prettier/.prettier-cache");

/**
 * Copies by rename, so a reader sees the old file or the new one, whole.
 * Never throws: without the copy, Prettier only takes longer.
 */
function copy(from: string, to: string) {
  const partial = `${to}.${randomUUID()}`;
  try {
    copyFileSync(from, partial);
    renameSync(partial, to);
  } catch {
    try {
      // Even with force this throws when the directory is inaccessible.
      rmSync(partial, { force: true });
    } catch {
      // Nothing could be written there either.
    }
  }
}

if (shared && !existsSync(own) && existsSync(shared)) {
  try {
    mkdirSync(dirname(own), { recursive: true });
  } catch {
    // The copy fails too, and Prettier runs without a cache.
  }
  copy(shared, own);
}
const result = spawnSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve("prettier/bin/prettier.cjs")),
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
if (shared && existsSync(own)) copy(own, shared);
process.exitCode = result.status ?? 1;
