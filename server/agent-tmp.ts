// The agent container's /tmp: a folder on disk in the session's own folder,
// bind-mounted into each turn's new container, so the files an agent leaves
// there are still there when a later turn continues its conversation. No
// other session mounts it. Reviews don't use it: theirs is a tmpfs that ends
// with the container.
//
// The folder is agent-writable, so nothing here follows a link in it, and it
// is only walked while no container of the session has it mounted.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setImmediate as yieldToOthers } from "node:timers/promises";
import type { Project, Session } from "../shared/types.ts";

/** Its name in the session's folder. */
export const agentTmp = "agent-tmp";
/** Where a session's removed files wait to be deleted, in its folder. */
export const releasedFolder = ".released";
/** Beside it, out of the agent's reach: the restore the folder dates from. */
const restoreMarker = "agent-tmp.restored";

/**
 * How much disk it may hold between turns; beyond this it is cleared. A turn
 * itself is not capped, as nothing caps its checkout or home.
 */
export const agentTmpLimit = 2 * 1024 ** 3;

/**
 * Paths of what the agent wrote are bytes: Linux allows names that aren't
 * UTF-8, and as text two of them can be the same, so a folder's name could
 * lead to a link beside it.
 */
type Path = string | Buffer;
const inside = (folder: Path, name: Path) =>
  Buffer.concat([Buffer.from(folder), Buffer.from("/"), Buffer.from(name)]);
const list = (folder: Path) =>
  readdirSync(folder, { withFileTypes: true, encoding: "buffer" });
type Entry = ReturnType<typeof list>[number];

const isFolder = (path: Path) =>
  !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();

/** Gives the owner, which the worker runs as, full access to a folder. */
const open = (folder: Path) =>
  chmodSync(folder, (lstatSync(folder).mode & 0o7777) | 0o700);

interface Folder {
  path: Path;
  /** Undefined where they can't be read. */
  entries?: Entry[];
  /** Its path is longer than the system takes; only the agent gets there. */
  tooDeep?: boolean;
}
const tooLong = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENAMETOOLONG";

/**
 * Folders below `root` (itself first), with their entries; never a link's.
 * One the agent closed to reading is opened first.
 */
async function* folders(root: Path): AsyncGenerator<Folder> {
  const pending = [root];
  for (let n = 1; pending.length; n++) {
    const folder: Folder = { path: pending.pop()! };
    try {
      if ((lstatSync(folder.path).mode & 0o500) !== 0o500) open(folder.path);
      folder.entries = list(folder.path);
    } catch (error) {
      folder.tooDeep = tooLong(error);
    }
    for (const e of folder.entries ?? [])
      if (e.isDirectory()) pending.push(inside(folder.path, e.name));
    // Before handing out, so the next read is in the tick that asks for it.
    if (n % 50 === 0) await yieldToOthers();
    yield folder;
  }
}

/**
 * Deletes a tree the agent wrote. When it can't be deleted as it is, its
 * folders are opened, since the agent may have closed them as Go's module
 * cache does, and deep ones are moved up to `path`: relative paths let the
 * agent nest folders deeper than any path the worker can name.
 */
export async function removeTree(path: Path) {
  try {
    await rm(path, { recursive: true, force: true });
  } catch {
    if (isFolder(path)) {
      const longest = Buffer.byteLength(path) + 400;
      const pending = [path];
      open(path);
      for (let n = 1; pending.length; n++) {
        const folder = pending.pop()!;
        for (const e of list(folder)) {
          if (!e.isDirectory()) continue;
          let child = inside(folder, e.name);
          open(child);
          if (child.length > longest) {
            const up = inside(path, randomUUID());
            renameSync(child, up);
            child = up;
          }
          pending.push(child);
        }
        if (n % 50 === 0) await yieldToOthers();
      }
    }
    await rm(path, { recursive: true, force: true });
  }
}

/**
 * Moves `path` into the session's trash in one step, so nobody ever finds it
 * half removed. Retention empties the trash, but keeps the trash folder.
 */
export function release(sessionDirectory: string, path: Path) {
  const trash = resolve(sessionDirectory, releasedFolder);
  const target = inside(sessionDirectory, path);
  const copy = resolve(trash, randomUUID());
  mkdirSync(trash, { recursive: true });
  // Moving a folder elsewhere needs write permission on the folder itself.
  if (isFolder(target)) open(target);
  renameSync(target, copy);
  return copy;
}

/**
 * Clears the folder as a turn starts or resumes, when it dates from before the
 * session or its project was last restored, or holds more than `limit`.
 * Retention does both too, but only about hourly and while the session is
 * idle. Returns why it was cleared.
 */
export async function startAgentTmp(
  sessionDirectory: string,
  session: Pick<Session, "restoredAt">,
  project: Pick<Project, "restoredAt">,
  limit = agentTmpLimit,
): Promise<"restored" | "full" | undefined> {
  const folder = resolve(sessionDirectory, agentTmp);
  const marker = resolve(sessionDirectory, restoreMarker);
  const restored = [session.restoredAt, project.restoredAt].join(" ").trim();
  let known = "";
  try {
    known = readFileSync(marker, "utf8");
  } catch (error) {
    // Only a missing marker says that no restore was seen yet.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Moved away whole: a worker that ends while deleting must not leave a part
  // of the folder, by then small enough to be used.
  const clear = async () => {
    if (!isFolder(folder)) return;
    // Retention may be emptying the trash too, or finishes it later.
    await removeTree(release(sessionDirectory, agentTmp)).catch(() => {});
  };
  if (restored !== known) {
    await clear();
    writeFileSync(marker, restored);
    return "restored";
  }
  const held = isFolder(folder) && (await measureAgentTmp(folder, () => false));
  if (held && held.bytes > limit) {
    await clear();
    return "full";
  }
}

/**
 * The folder to mount at /tmp for a run, ready for a new container. Call it
 * before each one, when the session's previous container has ended.
 */
export async function prepareAgentTmp(sessionDirectory: string) {
  const folder = resolve(sessionDirectory, agentTmp);
  mkdirSync(folder, { recursive: true });
  // The agent owns it, and may have changed its mode.
  chmodSync(folder, 0o700);
  // Every process that listened on a socket ended with its container. The
  // socket file would make the next bind fail (EADDRINUSE), and names repeat:
  // Claude's holds its process id, the same in every container.
  for await (const { path, entries } of folders(folder))
    for (const e of entries ?? [])
      if (e.isSocket()) {
        const socket = inside(path, e.name);
        try {
          rmSync(socket, { force: true });
        } catch {
          open(path);
          rmSync(socket, { force: true });
        }
      }
  return folder;
}

export interface TmpEntry {
  /** As stored on disk: it may not be UTF-8. */
  name: Buffer;
  /**
   * When anything in it last changed. A folder's own times don't show changes
   * deeper in it, and unpacked files carry old modification times, so this is
   * the latest inode change (ctime) in the whole tree. Infinity when part of
   * it couldn't be read, so its age is unknown.
   */
  changed: number;
}

/**
 * What the folder holds: its size on disk and its top-level entries. A tree
 * too deep for the worker to follow can't be bounded, so its size is Infinity:
 * over any limit.
 * Undefined when work started meanwhile, which `busy` tells: it is checked in
 * the same tick as each read, so no agent runs during one.
 */
export async function measureAgentTmp(folder: string, busy: () => boolean) {
  let bytes = 0;
  const linked = new Set<number>();
  const entries: TmpEntry[] = [];
  const stat = (path: Path) => {
    let s;
    try {
      s = lstatSync(path);
    } catch (error) {
      if (tooLong(error)) bytes = Infinity;
      return Infinity;
    }
    // A file with several names takes its space once.
    if (s.isDirectory() || s.nlink < 2 || !linked.has(s.ino))
      bytes += s.blocks === undefined ? s.size : s.blocks * 512;
    if (!s.isDirectory() && s.nlink > 1) linked.add(s.ino);
    return s.ctimeMs;
  };
  if (busy()) return;
  open(folder);
  for (const e of list(folder)) {
    if (busy()) return;
    const path = inside(folder, e.name);
    let changed = stat(path);
    if (e.isDirectory()) {
      const tree = folders(path);
      for (;;) {
        if (busy()) return;
        const next = await tree.next();
        if (next.done) break;
        const inner = next.value;
        if (inner.tooDeep) bytes = Infinity;
        if (!inner.entries) changed = Infinity;
        if (busy()) return;
        for (const f of inner.entries ?? [])
          changed = Math.max(changed, stat(inside(inner.path, f.name)));
      }
    }
    entries.push({ name: e.name, changed });
  }
  return { bytes, entries };
}
