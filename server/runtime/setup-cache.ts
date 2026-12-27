// Opt-in, project-private dependency snapshots for environment setup.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { cp, rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { idSchema, type EnvironmentDefinition } from "../../shared/types.ts";
import {
  hash,
  idleRetentionMs,
  setupCacheSnapshots,
  type RuntimeHost,
} from "./types.ts";

const setupCacheSnapshot = /^[a-f0-9]{64}$/;
/** A snapshot being copied: `<key>-<uuid>`. */
const setupCacheCopy = /^[a-f0-9]{64}-[0-9a-f-]{36}$/;

/**
 * Removes a project's least recently used completed snapshots beyond
 * `setupCacheSnapshots` and those unused for `idleRetentionMs`, never
 * `current`. Callers hold the project's lock.
 */
async function pruneSetupSnapshots(directory: string, current?: string) {
  const completed = readdirSync(directory, { withFileTypes: true })
    .filter((e) => e.isDirectory() && setupCacheSnapshot.test(e.name))
    .map((e) => resolve(directory, e.name))
    .sort((a, b) => lstatSync(b).mtimeMs - lstatSync(a).mtimeMs);
  const keep = current ? setupCacheSnapshots - 1 : setupCacheSnapshots;
  const obsolete = completed
    .filter((path) => path !== current)
    .filter(
      (path, i) =>
        i >= keep || Date.now() - lstatSync(path).mtimeMs >= idleRetentionMs,
    );
  for (const path of obsolete) {
    // Renamed to a copy first: an interrupted removal must not leave a
    // partial snapshot to restore, and maintenance removes old copies.
    const copy = `${path}-${randomUUID()}`;
    renameSync(path, copy);
    await rm(copy, { recursive: true, force: true });
  }
  return obsolete;
}

/** Opt-in, project-private snapshots of installed, ignored dependencies. */
export async function setupCache(
  host: RuntimeHost,
  id: string,
  projectId: string,
  definition: EnvironmentDefinition,
) {
  if (!definition.setupCache) return;
  idSchema.parse(projectId);
  const inputs = await Promise.all(
    definition.setupCache.inputs.map(async (path) => [
      path,
      (await host.read(id, path)).version,
    ]),
  );
  const imageId = await host.docker([
    "inspect",
    "--format",
    "{{.Image}}",
    host.name(id),
  ]);
  const key = hash(
    JSON.stringify({
      imageId,
      setup: definition.setup,
      variables: definition.variables,
      directories: definition.setupCache.directories,
      inputs,
    }),
  );
  // Tracked source and linked directories never enter the dependency cache.
  for (const directory of definition.setupCache.directories) {
    host.safePath(id, directory, true);
    const tracked = await host.git(id, ["ls-files", "--", directory]);
    const ignored = await host.gitResult(id, [
      "check-ignore",
      "-q",
      "--",
      `${directory}/`,
    ]);
    ensure(
      !tracked && ignored.code === 0,
      "Setup cache directories must be wholly ignored by Git",
    );
  }
  return resolve(host.config.root, "setup-cache", projectId, key);
}

export async function restoreSetupCache(
  host: RuntimeHost,
  id: string,
  cache: string,
  definition: EnvironmentDefinition,
) {
  return host.lock(`setup-cache:${dirname(cache)}`, async () => {
    if (!existsSync(resolve(cache, "complete"))) return false;
    const directories = definition.setupCache!.directories;
    if (
      !directories.every((directory) => existsSync(resolve(cache, directory)))
    )
      return false;
    const temporary = resolve(
      host.repo(id),
      `.workbench-setup-${randomUUID()}`,
    );
    try {
      mkdirSync(temporary);
      for (const directory of directories)
        await cp(resolve(cache, directory), resolve(temporary, directory), {
          recursive: true,
          dereference: false,
          verbatimSymlinks: true,
        });
      for (const directory of directories) {
        const target = host.safePath(id, directory, true);
        await rm(target, { recursive: true, force: true });
        renameSync(resolve(temporary, directory), target);
      }
      // Pruning keeps the snapshots used most recently. Saving needs no
      // touch: writing the snapshot sets its time.
      const used = new Date();
      try {
        utimesSync(cache, used, used);
      } catch {
        /* Best-effort mtime touch for LRU pruning. */
      }
      return true;
    } catch {
      // A damaged/unavailable optimization falls back to the configured setup.
      return false;
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
}

export async function saveSetupCache(
  host: RuntimeHost,
  id: string,
  cache: string,
  definition: EnvironmentDefinition,
) {
  return host.lock(`setup-cache:${dirname(cache)}`, async () => {
    if (existsSync(resolve(cache, "complete"))) return;
    const directories = definition.setupCache!.directories;
    if (
      !directories.every((directory) =>
        existsSync(host.safePath(id, directory, true)),
      )
    )
      return;
    const temporary = `${cache}-${randomUUID()}`;
    mkdirSync(temporary, { recursive: true });
    try {
      for (const directory of directories)
        await cp(
          host.safePath(id, directory, true),
          resolve(temporary, directory),
          { recursive: true, dereference: false, verbatimSymlinks: true },
        );
      writeFileSync(resolve(temporary, "complete"), "done");
      await rm(cache, { recursive: true, force: true });
      renameSync(temporary, cache);
      // The project lock also protects restores from pruning while a copy
      // is in progress.
      await pruneSetupSnapshots(dirname(cache), cache);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
}

/**
 * Keeps the setup cache bounded: removes archived projects' snapshots and
 * the copies an interrupted save or removal left behind, and keeps each
 * project's most recently used snapshots while they are in use. Setup builds
 * them again.
 */
export async function maintainSetupCaches(
  host: RuntimeHost,
  archivedProjects: Iterable<string>,
) {
  const archived = new Set(archivedProjects);
  const root = resolve(host.config.root, "setup-cache");
  const removed: string[] = [];
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    return removed;
  }
  for (const project of projects) {
    if (!idSchema.safeParse(project).success) continue;
    const directory = resolve(root, project);
    // The same lock as saving and restoring, so nothing is in progress. A
    // snapshot that can't be removed now is tried again next time.
    await host
      .lock(`setup-cache:${directory}`, async () => {
        if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
          return;
        if (archived.has(project)) {
          await rm(directory, { recursive: true, force: true });
          removed.push(`setup-cache/${project}`);
          return;
        }
        for (const name of readdirSync(directory)) {
          const path = resolve(directory, name);
          // Only another process could still be writing a recent copy.
          if (
            setupCacheCopy.test(name) &&
            Date.now() - lstatSync(path).mtimeMs > 60 * 60_000
          ) {
            await rm(path, { recursive: true, force: true });
            removed.push(`setup-cache/${project}/${name}`);
          }
        }
        for (const path of await pruneSetupSnapshots(directory))
          removed.push(`setup-cache/${project}/${basename(path)}`);
      })
      .catch((error) =>
        console.error(`Setup cache for ${project}: ${redact(String(error))}`),
      );
  }
  return removed;
}
