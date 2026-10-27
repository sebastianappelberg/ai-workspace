// Child-process and self-update helpers for the local launcher. The launcher
// owns the host checkout; nothing here runs inside a container.
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, relative, resolve, sep } from "node:path";
import type { ChildProcess } from "node:child_process";
import { running } from "./child-process.ts";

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

export { running, waitExit, stopChild, drainChild } from "./child-process.ts";

/** Retry unexpected service exits without overlapping children or spinning on bad code. */
export function superviseService(
  spawn: () => ChildProcess,
  {
    canRestart,
    expectedExit,
    onCrash,
    delayMs = 1000,
    maxDelayMs = 30_000,
    stableMs = 60_000,
  }: {
    canRestart: () => boolean;
    expectedExit: (child: ChildProcess) => boolean;
    onCrash: (reason: string, retryMs: number) => void;
    delayMs?: number;
    maxDelayMs?: number;
    stableMs?: number;
  },
) {
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let nextDelay = delayMs;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const start = () => {
    cancel();
    if (running(child) && child.pid) return child;
    const current = (child = spawn());
    const startedAt = Date.now();
    let handled = false;
    const failed = (reason: string) => {
      if (handled) return;
      handled = true;
      if (expectedExit(current)) return;
      if (Date.now() - startedAt >= stableMs) nextDelay = delayMs;
      const retryMs = nextDelay;
      nextDelay = Math.min(maxDelayMs, nextDelay * 2);
      onCrash(reason, retryMs);
      const retry = () => {
        timer = undefined;
        if (child !== current || expectedExit(current)) return;
        if (canRestart()) start();
        else {
          // An update or application restart can temporarily hold the retry.
          // Keep it pending so a crash during that window is not forgotten.
          timer = setTimeout(retry, retryMs);
          timer.unref();
        }
      };
      timer = setTimeout(retry, retryMs);
      timer.unref();
    };
    current.once("exit", (code, signal) => failed(signal ?? String(code)));
    current.once("error", (error) => {
      // A failed spawn has no exit event. Wait for close before replacing it.
      // Errors on an already running child must never create a second writer.
      if (!current.pid) current.once("close", () => failed(error.message));
    });
    return current;
  };
  return { start, cancel };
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
  /** The step that failed; "host" is a host tool no session can fix. */
  step?: "fetch" | "host" | "install" | "build" | "test" | "start" | "health";
  /** The installation's origin, which identifies the project that fixes it. */
  remote?: string;
  /** The tail of the failing step's output. */
  log?: string;
}
/** The last whole lines of a command's output, at most `max` characters. */
export function outputTail(kept: string, chunk: string, max = 20_000) {
  const text = kept + chunk;
  if (text.length <= max) return text;
  const tail = text.slice(-max);
  const line = tail.indexOf("\n");
  return line >= 0 ? tail.slice(line + 1) : tail;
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
