// Removes every shared cache of a project nobody has used for a while. The
// caches are rebuilt when the project is used again.
//
// Rules:
// - Nothing is stopped or put to sleep. A project with a session that is awake
//   here, or whose container can't go, is skipped whole.
// - A runtime container goes only if stopped and labelled with its session and
//   this installation.
// - A cache volume labelled with this installation may go, one labelled with
//   another never.
// - Volumes from before 16 December 2026 have no such label and can't get one.
//   They may go only if no container, volume or network on this Docker is
//   labelled with another installation. If that can't be told, they stay.
//
// Accepted limits:
// - A session whose preparation was cut short, or ended without its result
//   being reported, keeps its project's caches until it is prepared and sleeps
//   again.
// - Another installation that left no labelled resource can't be detected. To
//   lose a cache it would need the same random project id, so be a restored
//   copy on the same Docker, which docs/local.md forbids running beside the
//   original. The loss would be a cache that can be rebuilt.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { redact } from "../../contract/redact.ts";
import {
  idSchema,
  type Environment,
  type Session,
} from "../../shared/types.ts";
import { idleCacheRetentionMs, type RuntimeHost } from "./types.ts";

/**
 * Held while a project's cache volumes are created and while they are
 * removed. Taken last: its holder never waits for a session's lock.
 */
export const cacheLock = (projectId: string) => `caches:${projectId}`;

/** Every label whose value is the installation a Docker resource belongs to. */
const installationLabels = [
  "workbench.installation",
  "workbench.engine-template",
  "workbench.engine-spare",
  "workbench.engine-copy",
];

interface ListedEnvironment {
  environment: Pick<Environment, "lastUsedAt" | "operation">;
  session: Pick<
    Session,
    | "id"
    | "projectId"
    | "status"
    | "writer"
    | "activeExecutionId"
    | "lastInteractionAt"
  >;
  project: { archived: boolean; lastInteractionAt?: string };
}

/**
 * Unarchived projects where neither the project nor any session had activity
 * for `idleCacheRetentionMs` and no session has work, with their sessions. A
 * missing or invalid date counts as activity.
 */
export function idleCacheProjects(
  environments: ListedEnvironment[],
  now = Date.now(),
): Map<string, string[]> {
  // As for a session's dependencies, a date is valid only if it reads back as
  // stored: parsing moves one such as February 30 to another day.
  const old = (at?: string) => {
    const ms = Date.parse(at ?? "");
    return (
      now - ms >= idleCacheRetentionMs && new Date(ms).toISOString() === at
    );
  };
  const sessions = new Map<string, string[]>();
  const used = new Set<string>();
  for (const { environment: e, session: s, project } of environments) {
    sessions.set(s.projectId, [...(sessions.get(s.projectId) ?? []), s.id]);
    if (
      project.archived ||
      !old(project.lastInteractionAt) ||
      !old(s.lastInteractionAt) ||
      !old(e.lastUsedAt) ||
      s.writer ||
      s.activeExecutionId ||
      ["queued", "working"].includes(s.status) ||
      ["queued", "running"].includes(e.operation?.status ?? "")
    )
      used.add(s.projectId);
  }
  for (const id of used) sessions.delete(id);
  return sessions;
}

/**
 * The session's runtime container: "none", the id of a stopped one that may
 * go, or "keep" when the session is not asleep, the container runs or isn't
 * provably this session's and installation's, Docker can't tell, or removing
 * it would lose a volume its image declared without a name.
 */
async function runtimeContainer(
  host: RuntimeHost,
  id: string,
): Promise<"none" | "keep" | { id: string }> {
  const state = host.state(id);
  if (state && state.status !== "sleeping") return "keep";
  const found = await host.run("docker", [
    "inspect",
    "--format",
    '{{.Id}}\t{{.State.Running}}\tworkbench.session={{index .Config.Labels "workbench.session"}}\tworkbench.installation={{index .Config.Labels "workbench.installation"}}\t{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}',
    host.name(id),
  ]);
  if (found.code) return /no such/i.test(found.stderr) ? "none" : "keep";
  const [container, running, session, installation, volumes = ""] = found.stdout
    .trim()
    .split("\t");
  const labels = host.sessionLabels(id);
  return state &&
    container &&
    running === "false" &&
    labels.includes(session) &&
    labels.includes(installation) &&
    !volumes.split(" ").some((name) => /^[0-9a-f]{64}$/.test(name))
    ? { id: container }
    : "keep";
}

/**
 * Makes setup due in a sleeping session, since it may have installed tools
 * into the caches, and removes its stopped runtime container, which Docker
 * counts as using them. Preparing the session creates the container again.
 */
async function detachSession(
  host: RuntimeHost,
  id: string,
  removed: string[],
): Promise<boolean> {
  return host.lock(id, async () => {
    const container = await runtimeContainer(host, id);
    if (container === "keep") return false;
    // Not by removing setup.done: archiving the session later needs it to
    // release its installed dependencies.
    if (existsSync(resolve(host.directory(id), "setup.done")))
      writeFileSync(resolve(host.directory(id), "setup.stale"), "");
    if (container === "none") return true;
    // Neither forced nor with its volumes: only a stopped container goes. By
    // id, as another container may have taken the name since.
    await host.docker(["rm", container.id]);
    removed.push(host.name(id));
    return true;
  });
}

/**
 * Whether nothing on this Docker shows another installation. `volumes` holds
 * the values of `installationLabels` on every volume, or undefined when that
 * listing was cut short. A listing that fails or is cut short proves nothing.
 */
async function onlyInstallation(host: RuntimeHost, volumes?: string[]) {
  const others = (values: string[]) =>
    values.some((value) => value && value !== host.installation());
  if (!volumes || others(volumes)) return false;
  for (const list of [
    ["ps", "--all"],
    ["network", "ls"],
  ]) {
    const r = await host.run("docker", [
      ...list,
      "--format",
      installationLabels.map((l) => `{{.Label "${l}"}}`).join("\t"),
    ]);
    if (r.code || r.truncated || others(r.stdout.trim().split(/\s+/)))
      return false;
  }
  return true;
}

/**
 * Removes the shared caches and setup snapshots of `projects`, which looked
 * idle, by the rules above. `idleSessions` asks again: the project's sessions
 * while it is still idle, otherwise undefined.
 */
export async function releaseIdleCaches(
  host: RuntimeHost,
  projects: Iterable<string>,
  idleSessions: (project: string) => Promise<string[] | undefined>,
): Promise<string[]> {
  const candidates = new Set(projects);
  const removed: string[] = [];
  if (!candidates.size) return removed;
  const listed = await host.run("docker", [
    "volume",
    "ls",
    "--format",
    ["{{.Name}}", '{{.Label "workbench.cache"}}']
      .concat(installationLabels.map((l) => `{{.Label "${l}"}}`))
      .join("\t"),
  ]);
  if (listed.code)
    throw new Error(listed.stderr || "Docker could not list its volumes");
  const volumes = listed.stdout.split("\n").map((line) => line.split("\t"));
  const found = volumes
    .filter(
      ([name, project]) =>
        candidates.has(project) &&
        name.startsWith(`workbench-cache-${project}-`),
    )
    .map(([name, project, owner]) => ({ name, project, owner }));
  const unlabelled =
    found.some((v) => !v.owner) &&
    (await onlyInstallation(
      host,
      listed.truncated
        ? undefined
        : volumes.flatMap(([, , ...labels]) => labels),
    ));
  // Decided before anything changes: a project whose caches all stay must not
  // lose its containers and snapshots for nothing.
  const caches = new Map<string, string[]>();
  for (const { name, project, owner } of found)
    if (owner ? owner === host.installation() : unlabelled)
      caches.set(project, [...(caches.get(project) ?? []), name]);
  for (const [project, names] of caches)
    await releaseProject(host, project, names, idleSessions, removed).catch(
      (error) =>
        console.error(`Idle caches of ${project}: ${redact(String(error))}`),
    );
  return removed;
}

async function releaseProject(
  host: RuntimeHost,
  project: string,
  volumes: string[],
  idleSessions: (project: string) => Promise<string[] | undefined>,
  removed: string[],
) {
  const sessions = await idleSessions(project);
  if (!sessions) return;
  // One session that must keep its container keeps the caches in use, so
  // nothing of the others is touched either.
  for (const id of sessions)
    if ((await runtimeContainer(host, id)) === "keep") return;
  // Setup is due, and no snapshot can stand in for it, before any cache
  // goes: an interruption costs at most one more setup.
  for (const id of sessions)
    if (!(await detachSession(host, id, removed))) return;
  const snapshots = resolve(
    host.config.root,
    "setup-cache",
    idSchema.parse(project),
  );
  await host.lock(`setup-cache:${snapshots}`, async () => {
    if (!existsSync(snapshots)) return;
    // First what makes each one complete: an interrupted removal must not
    // leave a partial snapshot to restore.
    for (const name of readdirSync(snapshots))
      await rm(resolve(snapshots, name, "complete"), { force: true });
    await rm(snapshots, { recursive: true, force: true });
    removed.push(`setup-cache/${project}`);
  });
  // Work is recorded before it asks for cache volumes, and asking takes this
  // lock. So work either shows here, or gets new volumes after the removal.
  await host.lock(cacheLock(project), async () => {
    if (!(await idleSessions(project))) return;
    for (const name of volumes)
      if ((await host.run("docker", ["volume", "rm", name])).code === 0)
        removed.push(name);
  });
}
