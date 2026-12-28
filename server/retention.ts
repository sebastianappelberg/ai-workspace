// Retention of a session's files. Every turn leaves a folder under
// executions/, and every review a copy of the repository there and an agent
// home of its own; agent homes keep every native conversation. None of it is
// read again once its execution has finished, so without retention a
// session's folder only grows. SQLite keeps the durable record of each
// execution; these rules release only what no later run reads:
//
// - a finished review's repository copy and its agent home, once no
//   credential receipt names that home (its refreshed login was returned);
// - a finished execution's whole folder, `executionRetentionMs` after it
//   ended, or at once in an archived session;
// - native conversations the application no longer lists as resumable;
// - entries of a harness's disposable folders (debug logs, shell snapshots)
//   unchanged for `executionRetentionMs`, or all of them when archived;
// - entries of the agent's /tmp (server/agent-tmp.ts) in which nothing changed
//   for `executionRetentionMs`, and all of it when archived or over its limit.
//
// The worker runs this beside its other storage maintenance, so a pass also
// releases what sessions accumulated before these rules existed.
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { harnessIds, isHarness } from "../shared/harnesses.ts";
import { idSchema } from "../shared/types.ts";
import {
  agentTmp,
  agentTmpLimit,
  measureAgentTmp,
  release,
  releasedFolder,
  removeTree,
} from "./agent-tmp.ts";
import { harnesses } from "./harness/index.ts";
import type { SessionRetention } from "./protocol.ts";

/** How long a finished execution's folder (context, logs) is kept. */
export const executionRetentionMs = 5 * 24 * 60 * 60_000;

const unfinished = new Set(["queued", "running"]);

function entries(directory: string) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Executions a session's folder holds files of: its executions/ folders and
 * its reviews' agent homes.
 */
export function executionFolders(sessionDirectory: string) {
  const ids = new Set<string>();
  for (const e of entries(resolve(sessionDirectory, "executions")))
    if (e.isDirectory() && idSchema.safeParse(e.name).success) ids.add(e.name);
  for (const e of entries(resolve(sessionDirectory, "agent-homes")))
    if (
      e.isDirectory() &&
      !isHarness(e.name) &&
      idSchema.safeParse(e.name).success
    )
      ids.add(e.name);
  return [...ids];
}

export interface SessionFiles {
  /** The session's folder, `<runtime>/sessions/<id>`. */
  directory: string;
  facts: Omit<SessionRetention, "archived">;
  /** Its project or the session itself is archived. */
  archived: boolean;
  /**
   * Checked immediately before each removal: work started in the session
   * since `facts` were read, which they may not cover.
   */
  busy: () => boolean;
  /** A credential receipt still names this home. */
  pendingCredentials: (home: string) => boolean;
  now?: number;
  /** The most the agent's /tmp may hold; tests lower it. */
  tmpLimit?: number;
}

/**
 * Releases what a session's files no longer need, as described above.
 * Returns the paths removed, relative to the session's folder.
 */
export async function releaseSessionFiles(o: SessionFiles) {
  const now = o.now ?? Date.now();
  const removed: string[] = [];
  // Renamed synchronously right after the check into the session's own
  // trash folder, so work that starts later never finds a half-removed
  // folder; the copy is deleted afterwards. The trash is emptied first, so a
  // pass that stopped while deleting leaves nothing behind for long.
  // The folder itself stays, as a turn may be moving files into it.
  const trash = resolve(o.directory, releasedFolder);
  for (const e of entries(trash)) await removeTree(resolve(trash, e.name));
  const remove = async (path: string | Buffer, safe = () => true) => {
    if (o.busy() || !safe()) return false;
    let copy: string;
    try {
      copy = release(o.directory, path);
    } catch {
      return false;
    }
    removed.push(path.toString());
    await removeTree(copy);
    return true;
  };
  // Leftovers from before the trash folder: `<name>.released-<uuid>`.
  for (const folder of ["executions", "agent-homes"])
    for (const e of entries(resolve(o.directory, folder)))
      if (/\.released-[0-9a-f-]{36}$/.test(e.name))
        await removeTree(resolve(o.directory, folder, e.name));
  const finished = new Map(
    o.facts.executions
      .filter((e) => !unfinished.has(e.status))
      .map((e) => [e.id, e]),
  );
  if (o.archived && existsSync(resolve(o.directory, "attachments")))
    await remove("attachments");
  for (const e of entries(resolve(o.directory, "executions"))) {
    const execution = finished.get(e.name);
    if (!e.isDirectory() || !execution) continue;
    const path = `executions/${e.name}`;
    if (
      o.archived ||
      now - Date.parse(execution.changedAt) >= executionRetentionMs
    )
      await remove(path);
    else if (execution.kind === "review")
      for (const copy of ["review-repo", "review-git"])
        if (existsSync(resolve(o.directory, path, copy)))
          await remove(`${path}/${copy}`);
  }
  for (const e of entries(resolve(o.directory, "agent-homes"))) {
    const execution = finished.get(e.name);
    const home = resolve(o.directory, "agent-homes", e.name);
    if (
      e.isDirectory() &&
      execution?.kind === "review" &&
      !o.pendingCredentials(home)
    )
      await remove(`agent-homes/${e.name}`);
  }
  const tmp = resolve(o.directory, agentTmp);
  if (lstatSync(tmp, { throwIfNoEntry: false })?.isDirectory()) {
    const held = o.archived ? undefined : await measureAgentTmp(tmp, o.busy);
    if (o.archived || (held && held.bytes > (o.tmpLimit ?? agentTmpLimit)))
      await remove(agentTmp);
    else
      for (const e of held?.entries ?? [])
        if (now - e.changed >= executionRetentionMs)
          await remove(Buffer.concat([Buffer.from(`${agentTmp}/`), e.name]));
  }
  for (const harness of harnessIds) {
    const { conversation, disposable = [] } = harnesses[harness];
    const { root, idOf } = conversation;
    const keep = new Set(
      o.facts.conversations
        .filter((c) => c.harness === harness)
        .map((c) => c.id),
    );
    const home = resolve(o.directory, "agent-homes", harness);
    // The home is agent-writable, so a link anywhere below it, such as
    // ~/.claude/projects pointing at the worker's root, must not lead the
    // walk out of it: each folder walked or removed from must be the very
    // folder its path names below the home.
    let realHome: string;
    try {
      if (lstatSync(home).isSymbolicLink()) continue;
      realHome = realpathSync(home);
    } catch {
      continue;
    }
    const contained = (folder: string) => {
      try {
        return (
          realpathSync(folder) === resolve(realHome, relative(home, folder))
        );
      } catch {
        return false;
      }
    };
    const base = ["agent-homes", harness, ...root].join("/");
    // Conversations sit a few levels down (Codex: YYYY/MM/DD); deeper
    // folders are not theirs.
    const walk = async (path: string, depth: number) => {
      const folder = resolve(o.directory, base, path);
      if (!idOf || !contained(folder)) return;
      for (const e of entries(folder)) {
        const entry = path ? `${path}/${e.name}` : e.name;
        if (e.isSymbolicLink()) continue;
        const id = idOf(entry);
        if (id) {
          if (!keep.has(id))
            await remove(`${base}/${entry}`, () => contained(folder));
        } else if (e.isDirectory() && depth < 4) await walk(entry, depth + 1);
      }
    };
    await walk("", 0);
    for (const path of disposable) {
      const relativePath = `agent-homes/${harness}/${path}`;
      const folder = resolve(o.directory, relativePath);
      if (!contained(folder)) continue;
      for (const e of entries(folder)) {
        if (e.isSymbolicLink()) continue;
        const changed = lstatSync(resolve(folder, e.name), {
          throwIfNoEntry: false,
        })?.mtimeMs;
        if (
          changed !== undefined &&
          (o.archived || now - changed >= executionRetentionMs)
        )
          await remove(`${relativePath}/${e.name}`, () => contained(folder));
      }
    }
  }
  return removed;
}
