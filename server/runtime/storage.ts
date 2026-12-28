// Docker volumes, shared project caches, toolchain PATH assembly, archive/orphan
// reclamation, and host/storage diagnostics.
import {
  existsSync,
  lstatSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import {
  idSchema,
  type EnvironmentDefinition,
  type Project,
} from "../../shared/types.ts";
import { buildCacheLimit } from "../execution.ts";
import { revisionLabel as agentRevisionLabel } from "../harnesses.ts";
import {
  hostResources,
  sessionResources,
  type ResourceReport,
} from "../resources.ts";
import { builtinCaches, dataVolumes, toolchainBin } from "../validation.ts";
import {
  checkoutVolume,
  dependencyDirectories,
  engineImageLabel,
  projectVolume,
  runtimeUser,
  type RuntimeHost,
} from "./types.ts";

/**
 * Creates a volume if missing, owned by the runtime user unless `owned` is
 * false. Its label says which installation it belongs to, as the name does
 * not: deploy/uninstall.sh deletes by that.
 */
export async function volume(
  host: RuntimeHost,
  name: string,
  owned = true,
  labels: string[] = [],
) {
  if ((await host.run("docker", ["volume", "inspect", name])).code === 0)
    return false;
  await host.docker([
    "volume",
    "create",
    ...[
      ...new Set([...labels, `workbench.installation=${host.installation()}`]),
    ].flatMap((label) => ["--label", label]),
    name,
  ]);
  if (owned)
    await helper(
      host,
      [`type=volume,src=${name},dst=/volume`],
      ["chown", runtimeUser, "/volume"],
    );
  return true;
}

// Trusted one-shot maintenance of volumes: the agent image, no network, and
// only the file capabilities needed to keep ownership while copying.
export function helper(host: RuntimeHost, mounts: string[], command: string[]) {
  return host.docker([
    "run",
    "--rm",
    "--network",
    "none",
    "--user",
    "0:0",
    "--cap-drop=ALL",
    ...["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID"].flatMap((cap) => [
      "--cap-add",
      cap,
    ]),
    "--security-opt=no-new-privileges",
    ...mounts.flatMap((mount) => ["--mount", mount]),
    "--entrypoint",
    command[0],
    host.config.image,
    ...command.slice(1),
  ]);
}

/** Replaces a volume's contents with another's, keeping owners and modes. */
export function copyVolume(host: RuntimeHost, from: string, to: string) {
  return helper(
    host,
    [
      `type=volume,src=${from},dst=/from,readonly`,
      `type=volume,src=${to},dst=/to`,
    ],
    ["sh", "-c", "find /to -mindepth 1 -delete && cp -a /from/. /to/"],
  );
}

// Fresh session volumes start from the project's saved data when there is
// some; otherwise they start empty and the definition's seed runs once.
export async function prepareData(
  host: RuntimeHost,
  id: string,
  definition: EnvironmentDefinition,
  project: Project,
) {
  const saved = project.data?.snapshot ? project.data : undefined;
  let fresh = false;
  for (const name of dataVolumes(definition)) {
    const vol = host.name(id, `data-${name}`);
    // Service images initialize their own empty volumes.
    const runtime = !!definition.volumes?.some((v) => v.name === name);
    if (!(await volume(host, vol, runtime, host.sessionLabels(id)))) continue;
    fresh = true;
    if (saved?.volumes?.includes(name))
      await copyVolume(
        host,
        projectVolume(project.id, saved.snapshot!, name),
        vol,
      );
  }
  if (fresh && !saved && definition.seed)
    writeFileSync(resolve(host.directory(id), "seed.pending"), "pending");
}

export async function cacheArgs(
  host: RuntimeHost,
  projectId: string,
  declared: string[] = [],
) {
  const args: string[] = [];
  for (const name of declared) {
    const vol = `workbench-cache-${idSchema.parse(projectId)}-${name}`;
    await volume(host, vol, true, [`workbench.cache=${projectId}`]);
    args.push(
      "--mount",
      `type=volume,src=${vol},dst=/var/cache/workbench/${name}`,
    );
  }
  for (const cache of builtinCaches) {
    const vol = `workbench-cache-${idSchema.parse(projectId)}-${cache.name}`;
    await volume(host, vol, true, [`workbench.cache=${projectId}`]);
    args.push(
      "--mount",
      `type=volume,src=${vol},dst=${cache.path}`,
      "-e",
      `${cache.variable}=${cache.path}`,
    );
  }
  return args;
}

/**
 * The image's PATH followed by the toolchains cache's commands, so
 * toolchains a project's setup installed there are found in runtime, agent
 * and review containers alike. They add commands the image lacks and never
 * replace the image's own, such as the harness, node, git or the shell.
 * `first` comes before both.
 */
export async function pathArgs(
  host: RuntimeHost,
  image: string,
  first: string[] = [],
) {
  const env = await host.run("docker", [
    "image",
    "inspect",
    "--format",
    "{{range .Config.Env}}{{println .}}{{end}}",
    image,
  ]);
  // Without the image's own, the usual PATH; starting the container then
  // reports a missing image itself.
  const path =
    (env.code ? "" : env.stdout)
      .split("\n")
      .find((line) => line.startsWith("PATH="))
      ?.slice(5) ||
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return ["-e", `PATH=${[...first, path, toolchainBin].join(":")}`];
}

/**
 * The dependency directories in a session's checkout, as `path/`: those Git
 * ignores as a whole, or why Git couldn't list them. The checkout belongs to
 * project code, which can replace any of them with something else at any
 * time, so callers check what they find there.
 */
export async function installedDependencies(
  host: RuntimeHost,
  id: string,
): Promise<{ paths: string[] } | { failed: string }> {
  const listed = await host.gitResult(id, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
  ]);
  if (listed.code)
    return { failed: `Git could not list dependencies: ${listed.stderr}` };
  const repo = host.repo(id);
  const paths = listed.stdout.split("\0");
  // A cut listing starts inside a path, whose rest could name another,
  // tracked directory; the entries after it are whole.
  if (listed.truncated) paths.shift();
  const installed = paths.filter((path) => {
    // A replacement character stands for bytes that were not decoded, so the
    // path could name another, tracked directory.
    if (!path.endsWith("/") || path.includes("\ufffd")) return false;
    const target = resolve(repo, path);
    const inside = relative(repo, target);
    return (
      dependencyDirectories.includes(basename(target)) &&
      !!inside &&
      !inside.startsWith("..")
    );
  });
  return { paths: installed };
}

/**
 * Removes the dependency directories setup installed in a sleeping
 * session's checkout, so an archived or long-idle session keeps only its
 * source; setup runs again when it wakes. Only whole directories Git ignores
 * are removed, and a session without a completed setup keeps everything.
 * `permit` is asked under the session's lock right before removal.
 */
export async function releaseDependencies(
  host: RuntimeHost,
  id: string,
  permit?: () => Promise<boolean>,
) {
  return host.lock(id, async () => {
    const done = resolve(host.directory(id), "setup.done");
    if (host.state(id)?.status !== "sleeping" || !existsSync(done)) return [];
    const listed = await installedDependencies(host, id);
    // Setup stays recorded as done, so the next pass tries again; likewise
    // when a directory can't be inspected, which throws.
    if ("failed" in listed) return [];
    const repo = host.repo(id);
    const removable = listed.paths.filter((path) =>
      lstatSync(resolve(repo, path), { throwIfNoEntry: false })?.isDirectory(),
    );
    if (permit && !(await permit())) return [];
    // Setup is due again even if removal is interrupted.
    rmSync(done, { force: true });
    for (const path of removable)
      await rm(resolve(repo, path), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
    return removable;
  });
}

/**
 * Removes a sleeping archived session's containers, network, built image
 * and data: its data volumes, its engine's shared files and backing
 * services' data. Only data saved as the project's data outlives the
 * archive; restoring the session prepares it again from that data or its
 * seed.
 */
export async function releaseArchive(host: RuntimeHost, id: string) {
  return host.lock(id, async () => {
    const s = host.state(id);
    if (s?.status !== "sleeping" || s.releasedArchive) return false;
    const running = await host.run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      host.name(id),
    ]);
    if (running.code === 0 && running.stdout.trim() === "true") return false;
    for (const suffix of host.containers(s.definition))
      await host.run("docker", ["rm", "-fv", host.name(id, suffix)]);
    await host.run("docker", ["network", "rm", host.name(id, "network")]);
    if (s.definition.build)
      await host.run("docker", ["image", "rm", host.name(id, "image")]);
    // A volume Docker still refuses to remove is tried again next time.
    let complete = true;
    for (const vol of [
      ...dataVolumes(s.definition).map((name) => `data-${name}`),
      "engine-shared",
      checkoutVolume,
    ]) {
      const removed = await host.run("docker", [
        "volume",
        "rm",
        host.name(id, vol),
      ]);
      if (removed.code && !/no such volume/i.test(removed.stderr))
        complete = false;
    }
    if (complete) host.save(id, { ...s, releasedArchive: true });
    return complete;
  });
}

/**
 * Removes a sleeping archived session's runtime home and logs; preparing it
 * again creates them afresh. `busy` is checked before each removal.
 */
export async function releaseArchivedFiles(
  host: RuntimeHost,
  id: string,
  busy: () => boolean,
) {
  return host.lock(id, async () => {
    const removed: string[] = [];
    if (host.state(id)?.status !== "sleeping") return removed;
    const running = await host.run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      host.name(id),
    ]);
    if (running.code === 0 && running.stdout.trim() === "true") return removed;
    for (const folder of ["runtime-home", "logs"]) {
      const target = resolve(host.directory(id), folder);
      if (!existsSync(target) || busy()) continue;
      await rm(target, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      });
      removed.push(folder);
    }
    return removed;
  });
}

/**
 * Removes this installation's labelled containers, networks, volumes and
 * built images whose session no longer exists, and data volumes a
 * session's definition no longer declares. Docker refuses to remove a
 * volume any container still mounts.
 */
export async function releaseOrphans(host: RuntimeHost) {
  const known = new Map(
    sessionStates(host).map(({ id, state }) => [id, state]),
  );
  const installation = `workbench.installation=${host.installation()}`;
  const list = async (args: string[]) => {
    const r = await host.run("docker", args);
    return r.code
      ? []
      : r.stdout
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => line.trim().split("\t"));
  };
  const labelled = '{{.Name}}\t{{.Label "workbench.session"}}';
  const removed: string[] = [];
  // Checked again just before removal: a session created since the
  // listing has its directory before any of its resources.
  const orphaned = (session?: string) =>
    !!session &&
    idSchema.safeParse(session).success &&
    !existsSync(host.directory(session));
  for (const [name, session] of await list([
    "ps",
    "--all",
    "--filter",
    `label=${installation}`,
    "--format",
    '{{.Names}}\t{{.Label "workbench.session"}}',
  ]))
    if (orphaned(session)) {
      await host.run("docker", ["rm", "-fv", name]);
      removed.push(name);
    }
  for (const [name, session] of await list([
    "network",
    "ls",
    "--filter",
    `label=${installation}`,
    "--format",
    labelled,
  ]))
    if (orphaned(session) && name === host.name(session, "network")) {
      await host.run("docker", ["network", "rm", name]);
      removed.push(name);
    }
  for (const [name] of await list([
    "image",
    "ls",
    "--filter",
    `label=${installation}`,
    "--format",
    "{{.Repository}}",
  ])) {
    const session = /^workbench-([a-zA-Z0-9-]+)-image$/.exec(name)?.[1];
    if (orphaned(session)) {
      await host.run("docker", ["image", "rm", name]);
      removed.push(name);
    }
  }
  // Data volumes predate the installation label; their names and session
  // label identify this installation's sessions.
  for (const [name, session, owner] of await list([
    "volume",
    "ls",
    "--filter",
    "label=workbench.session",
    "--format",
    `${labelled}\t{{.Label "workbench.installation"}}`,
  ])) {
    if (!session) continue;
    const stale = known.has(session)
      ? await host.lock(session, async () => {
          const definition = host.state(session)?.definition;
          return (
            !!definition &&
            name.startsWith(host.name(session, "data-")) &&
            !dataVolumes(definition).some(
              (vol) => name === host.name(session, `data-${vol}`),
            )
          );
        })
      : owner === host.installation() && orphaned(session);
    if (stale && (await host.run("docker", ["volume", "rm", name])).code === 0)
      removed.push(name);
  }
  return removed;
}

/**
 * Removes dangling images, such as those a rebuilt agent or session image
 * replaced, unless a container still uses them. Only images this
 * installation built or the agent image's own builds are considered, along
 * with engine images a newer one replaced. The agent image's base images stay,
 * and pulled-images.ts removes images pulled for definitions.
 * With buildx installed, the default builder's cache is kept under
 * BUILD_CACHE_LIMIT. That cache is the whole Docker's, whoever built, so the
 * setting is off where Docker also serves others.
 */
export async function pruneImages(host: RuntimeHost) {
  for (const label of [
    `workbench.installation=${host.installation()}`,
    agentRevisionLabel,
  ])
    await host.run("docker", [
      "image",
      "prune",
      "--force",
      "--filter",
      `label=${label}`,
    ]);
  const cache = buildCacheLimit(host.config.buildCacheLimit);
  if (
    cache !== "off" &&
    (await host.run("docker", ["buildx", "version"])).code === 0
  )
    await host.run("docker", [
      "builder",
      "prune",
      "--force",
      "--keep-storage",
      cache,
    ]);
  // Docker refuses to remove a volume or image a container still uses, so
  // sessions whose engine still runs an earlier image keep it.
  const clis = await host.run("docker", [
    "volume",
    "ls",
    "--filter",
    "name=workbench-engine-cli-",
    "--format",
    `{{.Name}}\t{{.Label "${engineImageLabel}"}}`,
  ]);
  for (const line of clis.code ? [] : clis.stdout.split("\n")) {
    const [name, image] = line.trim().split("\t");
    if (
      !name?.startsWith("workbench-engine-cli-") ||
      name === host.engineCli() ||
      (await host.run("docker", ["volume", "rm", name])).code
    )
      continue;
    if (image && image !== host.engineImage())
      await host.run("docker", ["image", "rm", image]);
  }
}

/**
 * Removes archived projects' shared caches; restoring a project builds
 * them again. A cache a container still mounts stays until a later pass.
 */
export async function releaseCaches(
  host: RuntimeHost,
  archivedProjects: Iterable<string>,
) {
  const archived = new Set(archivedProjects);
  const removed: string[] = [];
  if (!archived.size) return removed;
  const listed = await host.run("docker", [
    "volume",
    "ls",
    "--filter",
    "label=workbench.cache",
    "--format",
    '{{.Name}}\t{{.Label "workbench.cache"}}',
  ]);
  for (const line of listed.code ? [] : listed.stdout.split("\n")) {
    const [name, project] = line.trim().split("\t");
    if (
      project &&
      archived.has(project) &&
      name.startsWith(`workbench-cache-${project}-`) &&
      (await host.run("docker", ["volume", "rm", name])).code === 0
    )
      removed.push(name);
  }
  return removed;
}

/** This installation's sessions with their runtime state. */
export function sessionStates(host: RuntimeHost) {
  const sessions = resolve(host.config.root, "sessions");
  return (existsSync(sessions) ? readdirSync(sessions) : [])
    .filter((id) => idSchema.safeParse(id).success)
    .map((id) => ({ id, state: host.state(id) }));
}

async function volumeNames(host: RuntimeHost) {
  const r = await host.run("docker", ["volume", "ls", "--quiet"]);
  return r.code
    ? undefined
    : new Set(r.stdout.split("\n").map((name) => name.trim()));
}

async function sessionEngineCount(host: RuntimeHost) {
  const volumes = await volumeNames(host);
  return volumes
    ? sessionStates(host).filter(({ id }) => volumes.has(host.engineVolume(id)))
        .length
    : undefined;
}

/** Sleeping sessions whose engine storage still exists. */
export async function releasableEngines(host: RuntimeHost) {
  const volumes = await volumeNames(host);
  if (!volumes) return [];
  return sessionStates(host)
    .filter(
      ({ id, state }) =>
        state?.status === "sleeping" &&
        (volumes.has(host.engineVolume(id)) ||
          volumes.has(host.name(id, "engine-data"))),
    )
    .map(({ id }) => id);
}

/** CPU and memory of session containers and the host, for diagnostics. */
export async function resourceReport(
  host: RuntimeHost,
): Promise<ResourceReport> {
  const listed = await host.run("docker", [
    "ps",
    "--no-trunc",
    "--filter",
    "label=workbench.session",
    "--format",
    '{{.ID}}\t{{.Names}}\t{{.Label "workbench.session"}}\t{{.Label "workbench.role"}}',
  ]);
  const ids = listed.code
    ? []
    : listed.stdout
        .split("\n")
        .map((line) => line.split("\t")[0]?.trim())
        .filter((id): id is string => !!id && /^[0-9a-f]{12,64}$/.test(id));
  // A container that exits between listing and sampling is skipped.
  const stats = ids.length
    ? await host.run("docker", [
        "stats",
        "--no-stream",
        "--no-trunc",
        "--format",
        "{{json .}}",
        ...ids,
      ])
    : { code: 0, stdout: "" };
  return {
    checkedAt: new Date().toISOString(),
    host: hostResources(),
    sessions: sessionResources(listed.stdout, stats.stdout),
  };
}

/** Bounded storage figures for diagnostics. */
export async function storageReport(host: RuntimeHost) {
  const df = await host.run("docker", [
    "system",
    "df",
    "--format",
    "{{json .}}",
  ]);
  const docker = df.code
    ? undefined
    : df.stdout
        .split("\n")
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => {
          const x = JSON.parse(line);
          return {
            type: String(x.Type),
            count: Number(x.TotalCount),
            size: String(x.Size),
            reclaimable: String(x.Reclaimable),
          };
        });
  return {
    checkedAt: new Date().toISOString(),
    freeBytes: await host.freeSpace(),
    docker,
    sessionEngines: await sessionEngineCount(host),
    templates: host.templates().map((t) => ({
      images: t.images,
      bytes: t.bytes,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      readyCopy: !!t.spare,
    })),
    buildingTemplate: host.isBuildingTemplate(),
  };
}
