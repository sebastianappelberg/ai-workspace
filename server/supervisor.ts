// Child-process and self-update helpers for the local launcher. The launcher
// owns the host checkout; nothing here runs inside a container.
import type { ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, relative, resolve, sep } from "node:path";

// Source files reachable through relative imports from an entry point. The
// development launcher restarts a service only when one of these changes.
export function sourceGraph(entry: string, seen = new Set<string>()) {
  const file = resolve(entry);
  if (seen.has(file) || !existsSync(file)) return seen;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(
    /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+\.tsx?)["']/g,
  ))
    sourceGraph(resolve(dirname(file), match[1]), seen);
  return seen;
}
/** Repository-relative POSIX paths of an entry point's source graph. */
export const graphPaths = (root: string, entry: string) =>
  [...sourceGraph(resolve(root, entry))].map((file) =>
    relative(root, file).split(sep).join("/"),
  );

export const running = (child?: ChildProcess): child is ChildProcess =>
  !!child && child.exitCode === null && child.signalCode === null;
export const waitExit = (child?: ChildProcess) =>
  new Promise<void>((done) => {
    if (!running(child)) done();
    else child.once("exit", () => done());
  });
// Signals cannot request a graceful exit on Windows, so ask over IPC.
export async function stopChild(child?: ChildProcess) {
  if (!running(child)) return;
  if (child.connected) child.send("stop");
  else child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGTERM"), 60_000);
  await waitExit(child);
  clearTimeout(force);
}
// An agent turn is never interrupted: the worker claims nothing new and exits
// once idle.
export async function drainChild(child?: ChildProcess) {
  if (!running(child)) return;
  if (child.connected) child.send("drain");
  else child.kill("SIGTERM");
  await waitExit(child);
}

/** Compares Git remotes regardless of protocol, credentials, case and `.git`. */
export function normalizeRemote(remote: string) {
  const value = remote.trim();
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(value);
  let host: string, path: string;
  if (scp) [host, path] = [scp[1], scp[2]];
  else
    try {
      const url = new URL(value);
      [host, path] = [url.hostname, url.pathname];
    } catch {
      return value.toLowerCase();
    }
  return `${host}/${path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "")}`.toLowerCase();
}

export interface HostCheckout {
  branch: string;
  /** Tracked files differ from HEAD. */
  dirty: boolean;
  head: string;
  remote: string;
  /** HEAD is an ancestor of the remote main. */
  behind: boolean;
  /** The remote main is an ancestor of HEAD. */
  ahead: boolean;
  /** Paths changed between HEAD and the remote main. */
  changed: string[];
  /** Paths the running launcher itself loads. */
  launcherFiles: string[];
}
export type HostUpdatePlan =
  | { action: "current" }
  | { action: "skip"; reason: string }
  | {
      action: "update";
      install: boolean;
      restart: boolean;
      relaunch: boolean;
    };
const runtimePath =
  /^(?:server|shared|web|scripts)\/|^(?:package(?:-lock)?\.json|index\.html|vite\.config\.ts|tsconfig\.json)$/;
export function hostUpdatePlan(c: HostCheckout): HostUpdatePlan {
  if (c.head === c.remote || c.ahead) return { action: "current" };
  if (c.branch !== "main")
    return {
      action: "skip",
      reason: `the host checkout is on ${c.branch || "a detached HEAD"}, not main`,
    };
  if (c.dirty)
    return { action: "skip", reason: "the host checkout has local changes" };
  if (!c.behind)
    return {
      action: "skip",
      reason: "the host checkout has commits that are not on origin/main",
    };
  return {
    action: "update",
    install: c.changed.some((p) => /^package(?:-lock)?\.json$/.test(p)),
    restart: c.changed.some((p) => runtimePath.test(p)),
    relaunch: c.changed.some((p) => c.launcherFiles.includes(p)),
  };
}

export interface HostNotice {
  status: "updated" | "skipped" | "failed";
  revision: string;
  message: string;
  at: string;
}
/** The forward migration version of a stopped installation's data. */
export function dataVersionAt(path: string) {
  if (!existsSync(path)) return 0;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get()!.user_version);
  } finally {
    db.close();
  }
}
/**
 * Returns data migrated by code that never became ready to its pre-migration
 * copy, so the restored code can open it again.
 */
export function restoreDataBackup(path: string, version: number) {
  const backup = `${path}.pre-v${version}`;
  if (dataVersionAt(path) <= version || !existsSync(backup)) return false;
  for (const suffix of ["-wal", "-shm"]) rmSync(path + suffix, { force: true });
  copyFileSync(backup, path);
  return true;
}
