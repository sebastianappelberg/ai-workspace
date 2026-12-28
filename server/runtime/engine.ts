// Per-session DinD container engine lifecycle, shared engine templates, and
// volume cloning/disk-space safety guards.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DomainError, ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import type { EnvironmentDefinition } from "../../shared/types.ts";
import { engineDnsLauncher, engineDnsServer } from "../engine-dns.ts";
import {
  engineMemoryArg,
  pipeCommands,
  templateEngineMemoryArg,
} from "../execution.ts";
import { engineOf } from "../validation.ts";
import {
  defaultEngineImage,
  engineHost,
  engineImageLabel,
  hash,
  type AdoptedEngineVolume,
  type EngineTemplate,
  type PreloadedImage,
  type PreparePhase,
  type RuntimeHost,
  type RuntimeState,
} from "./types.ts";

// Templates no environment asked for are kept briefly for restored sessions.
const templateGrace = 24 * 60 * 60_000;
// A failed background template build is not retried on every pass.
const templateRetry = 30 * 60_000;

export interface EngineState {
  /** Ready copies taken over but not yet recorded in their session's state. */
  claimed: Set<string>;
  templateBuild?: Promise<unknown>;
  templateFailures: Map<string, number>;
}

export function createEngineState(): EngineState {
  return {
    claimed: new Set<string>(),
    templateFailures: new Map<string, number>(),
  };
}

export function engineImage(host: RuntimeHost) {
  return host.config.engineImage || defaultEngineImage;
}

export function engineCli(host: RuntimeHost) {
  return `workbench-engine-cli-${hash(engineImage(host)).slice(0, 12)}`;
}

// The runtime uses the engine's own CLI and plugins, copied once per engine
// image into a read-only volume, and reaches the engine on its loopback.
export async function engineClientArgs(host: RuntimeHost, id: string) {
  const cli = engineCli(host);
  const image = engineImage(host);
  // The label names the image, so pruneImages can remove both once a
  // different engine image replaced it.
  if (await host.volume(cli, false, [`${engineImageLabel}=${image}`]))
    try {
      await host.docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--mount",
        `type=volume,src=${cli},dst=/out`,
        "--entrypoint",
        "sh",
        image,
        "-c",
        "mkdir -p /out/bin /out/cli-plugins && cp /usr/local/bin/docker /out/bin/ && cp -a /usr/local/libexec/docker/cli-plugins/. /out/cli-plugins/",
      ]);
    } catch (error) {
      await host.run("docker", ["volume", "rm", cli]);
      throw error;
    }
  await host.volume(
    host.name(id, "engine-shared"),
    true,
    host.sessionLabels(id),
  );
  return [
    "-e",
    `DOCKER_HOST=${engineHost}`,
    "--mount",
    `type=volume,src=${cli},dst=/opt/workbench-engine,readonly`,
    "--mount",
    `type=volume,src=${cli},dst=/usr/local/libexec/docker/cli-plugins,readonly,volume-subpath=cli-plugins`,
    "--mount",
    `type=volume,src=${host.name(id, "engine-shared")},dst=/engine`,
  ];
}

// The engine shares the runtime's network namespace, so ports its containers
// publish are on the runtime's localhost, as with a local Docker. It mounts
// the session's paths at the same places, so bind mounts the application
// requests under /repo, /engine or a data volume resolve to the same files.
export async function startEngine(
  host: RuntimeHost,
  engineState: EngineState,
  id: string,
  definition: EnvironmentDefinition,
  restarted: boolean,
  phase: PreparePhase = () => {},
  engineData?: Promise<void>,
) {
  const name = host.name(id, "engine");
  const check = await host.run("docker", [
    "inspect",
    "--format",
    "{{.State.Running}}",
    name,
  ]);
  const dnsAddress = await host.docker([
    "inspect",
    "--format",
    `{{(index .NetworkSettings.Networks "${host.name(id, "network")}").IPAddress}}`,
    host.name(id),
  ]);
  ensure(
    isIPv4(dnsAddress),
    "Cannot determine the session runtime's engine DNS address",
  );
  await host.docker([
    "exec",
    host.name(id),
    "python3",
    "-c",
    engineDnsLauncher,
    engineDnsServer,
    dnsAddress,
  ]);
  // A runtime that (re)started has a new network namespace to join.
  if (restarted || check.code || check.stdout.trim() !== "true") {
    await host.run("docker", ["rm", "-fv", name]);
    await (engineData ??
      provisionEngineData(host, engineState, id, definition, phase).then(
        (adopted) =>
          adoptEngineVolume(host, engineState, id, host.state(id)!, adopted),
      ));
    await host.docker([
      "run",
      "-d",
      "--name",
      name,
      ...host.labelArgs(id),
      "--privileged",
      "--network",
      `container:${host.name(id)}`,
      "--pids-limit=8192",
      engineMemoryArg(host.config),
      "-e",
      "DOCKER_TLS_CERTDIR=",
      "--mount",
      `type=volume,src=${engineVolume(host, id)},dst=/var/lib/docker`,
      "--mount",
      `type=volume,src=${host.name(id, "engine-shared")},dst=/engine`,
      "--mount",
      `type=bind,src=${host.repo(id)},dst=/repo`,
      "--mount",
      `type=bind,src=${resolve(host.directory(id), "git")},dst=/repo/.git,readonly`,
      ...(definition.volumes ?? []).flatMap((volume) => [
        "--mount",
        `type=volume,src=${host.name(id, `data-${volume.name}`)},dst=${volume.mount}`,
      ]),
      engineImage(host),
      // Naming dockerd skips the image's default 0.0.0.0 listener; the
      // engine listens only inside the runtime's network namespace.
      "dockerd",
      `--host=${engineHost}`,
      "--host=unix:///var/run/docker.sock",
      "--tls=false",
      `--dns=${dnsAddress}`,
    ]);
  }
  await engineReady(host, name);
  await preload(host, name, engineOf(definition)?.preload ?? [], phase, id);
}

export async function engineReady(host: RuntimeHost, name: string) {
  for (let attempt = 0; ; attempt++) {
    const ready = await host.run("docker", ["exec", name, "docker", "info"]);
    if (ready.code === 0) return;
    if (attempt === 60) {
      const logs = await host.run("docker", ["logs", "--tail", "40", name]);
      throw new Error(
        `Container engine did not start:\n${redact(logs.stdout + "\n" + logs.stderr).slice(-3000)}`,
      );
    }
    await delay(1000);
  }
}

async function engineImageId(
  host: RuntimeHost,
  engine: string,
  image: string,
): Promise<string | undefined> {
  const r = await host.run("docker", [
    "exec",
    engine,
    "docker",
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    image,
  ]);
  return r.code === 0 ? r.stdout.trim() || undefined : undefined;
}

/**
 * Preloaded images missing from `engine`, whose host image ID changed since
 * they were loaded, or whose DinD image ID changed inside the session engine.
 * Recording host and DinD IDs separately works even when host and DinD use
 * different Docker image stores.
 */
export async function outdatedPreloads(
  host: RuntimeHost,
  engine: string,
  images: string[],
  recorded?: Record<string, PreloadedImage>,
): Promise<string[]> {
  if (!images.length) return [];
  const { ids } = await hostImages(host, images);
  const outdated: string[] = [];
  for (let i = 0; i < images.length; i++) {
    const image = images[i];
    const rec = recorded?.[image];
    if (recorded && (!rec?.host || !rec?.engine || rec.host !== ids[i])) {
      outdated.push(image);
      continue;
    }
    const inEngine = await engineImageId(host, engine, image);
    if (!inEngine || (rec && rec.engine !== inEngine)) outdated.push(image);
  }
  return outdated;
}

/** Copies the images an engine lacks, holds from an older host image ID, or replaced in-session. */
export async function preload(
  host: RuntimeHost,
  engine: string,
  images: string[],
  phase: PreparePhase,
  sessionId?: string,
) {
  if (!images.length) return;
  const recorded = sessionId
    ? (host.state(sessionId)?.preloadedImages ?? {})
    : undefined;
  const outdated = await outdatedPreloads(host, engine, images, recorded);
  if (!outdated.length) return;
  const { ids, bytes } = await hostImages(host, outdated);
  await ensureDiskSpace(host, bytes);
  for (let i = 0; i < outdated.length; i++) {
    const image = outdated[i];
    phase("Copying a preloaded image into the engine", image);
    await host.transfer(image, engine);
    if (sessionId) {
      const inEngine = await engineImageId(host, engine, image);
      if (!inEngine)
        throw new Error(
          `Preloaded image ${image} was not found in the session engine after transfer`,
        );
      const current = host.state(sessionId);
      if (current)
        host.save(sessionId, {
          ...current,
          preloadedImages: {
            ...current.preloadedImages,
            [image]: { host: ids[i], engine: inEngine },
          },
        });
    }
  }
}

/** Copies an image from the host engine into a session engine. */
export async function transfer(
  host: RuntimeHost,
  image: string,
  engine: string,
) {
  const save = spawn("docker", ["save", image], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const load = spawn("docker", ["exec", "-i", engine, "docker", "load"], {
    stdio: ["pipe", "ignore", "pipe"],
  });
  try {
    await pipeCommands(save, load, { signal: host.transferSignal });
  } catch (error) {
    throw new Error(`Could not preload ${image}: ${redact(String(error))}`);
  }
}

/** IDs and total size of host images; a missing image is a definition error. */
export async function hostImages(host: RuntimeHost, images: string[]) {
  const r = await host.run("docker", [
    "image",
    "inspect",
    "--format",
    "{{.Id}} {{.Size}}",
    ...images,
  ]);
  ensure(
    r.code === 0,
    `A preloaded image is not on the host engine: ${redact(r.stderr || r.stdout).slice(-500)}`,
  );
  const rows = r.stdout.trim().split("\n");
  return {
    ids: rows.map((row) => row.split(" ")[0]),
    bytes: rows.reduce((sum, row) => sum + (Number(row.split(" ")[1]) || 0), 0),
  };
}

/** Free bytes where engine data lands; undefined when it cannot be measured. */
export async function freeSpace(
  host: RuntimeHost,
): Promise<Record<string, number | undefined>> {
  const h = statfsSync(host.config.root);
  // A container's root shares the filesystem that holds Docker's volumes.
  const df = await host.run("docker", [
    "run",
    "--rm",
    "--network",
    "none",
    "--entrypoint",
    "df",
    host.config.image,
    "-Pk",
    "/",
  ]);
  const kb = Number(df.stdout.trim().split("\n").at(-1)?.split(/\s+/)[3]);
  return {
    "the workbench data disk": h.bavail * h.bsize,
    "Docker's disk":
      df.code === 0 && Number.isFinite(kb) ? kb * 1024 : undefined,
  };
}

// Running out of space mid-copy can take the whole Docker engine down, so
// copies of engine data need twice their size free before they start.
export async function ensureDiskSpace(host: RuntimeHost, bytes: number) {
  if (!(bytes > 0)) return;
  const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;
  for (const [where, free] of Object.entries(await freeSpace(host)))
    ensure(
      free === undefined || free >= 2 * bytes,
      `Not enough free disk space for the container engine: ${gb(2 * bytes)} needed, ${gb(free ?? 0)} free on ${where}. Free up space, then prepare the environment again.`,
      507,
    );
}

function templateFile(host: RuntimeHost, key: string) {
  return resolve(host.config.root, "engine-templates", `${key}.json`);
}

export function template(
  host: RuntimeHost,
  key: string,
): EngineTemplate | undefined {
  try {
    return JSON.parse(readFileSync(templateFile(host, key), "utf8"));
  } catch {
    return;
  }
}

export function templates(host: RuntimeHost): EngineTemplate[] {
  const directory = resolve(host.config.root, "engine-templates");
  return (existsSync(directory) ? readdirSync(directory) : [])
    .filter((f) => /^[0-9a-f]{24}\.json$/.test(f))
    .map((f) => template(host, f.slice(0, -5)))
    .filter((t): t is EngineTemplate => !!t);
}

/** One template per engine image and exact preloaded image IDs, shared by every project. */
export async function templateKey(host: RuntimeHost, images: string[]) {
  const sorted = [...new Set(images)].sort();
  const { ids, bytes } = await hostImages(host, sorted);
  const key = hash(
    JSON.stringify([host.config.root, engineImage(host), sorted, ids]),
  ).slice(0, 24);
  return { key, images: sorted, bytes, ids };
}

/** Runs `fn` with the current template for `images`, building it first if needed. */
export async function withEngineTemplate<T>(
  host: RuntimeHost,
  images: string[],
  phase: PreparePhase,
  fn: (
    t: EngineTemplate,
    preloadedImages: Record<string, PreloadedImage>,
  ) => Promise<T>,
) {
  const wanted = await templateKey(host, images);
  return host.lock(`engine-template:${wanted.key}`, async () => {
    let t = template(host, wanted.key);
    const hasEngineIds =
      !!t && wanted.images.every((image) => !!t!.engineImages?.[image]);
    if (
      !t ||
      !hasEngineIds ||
      (await host.run("docker", ["volume", "inspect", t.volume])).code
    ) {
      if (t?.spare) await host.run("docker", ["volume", "rm", t.spare]);
      phase(
        "Preparing the shared engine template",
        `${wanted.images.join(", ")} (once per image version)`,
      );
      t = await buildTemplate(host, wanted.key, wanted.images, wanted.bytes);
    }
    const preloadedImages: Record<string, PreloadedImage> = Object.fromEntries(
      wanted.images.map((image, i) => [
        image,
        { host: wanted.ids[i], engine: t.engineImages![image] },
      ]),
    );
    const result = await fn(t, preloadedImages);
    // `fn` may have taken or added the ready copy.
    writeTemplate(host, {
      ...(template(host, wanted.key) ?? t),
      lastUsedAt: new Date().toISOString(),
    });
    return result;
  });
}

function writeTemplate(host: RuntimeHost, t: EngineTemplate) {
  mkdirSync(dirname(templateFile(host, t.key)), {
    recursive: true,
    mode: 0o700,
  });
  writeFileSync(templateFile(host, t.key), JSON.stringify(t), { mode: 0o600 });
}

// A template comes only from a fresh engine that loaded host images and
// never ran project code, so it carries nothing from any project. It is
// recorded only after the engine stopped cleanly.
async function buildTemplate(
  host: RuntimeHost,
  key: string,
  images: string[],
  bytes: number,
) {
  const volume = `workbench-engine-template-${key}`,
    builder = `${volume}-builder`;
  await host.run("docker", ["rm", "-fv", builder]);
  await host.run("docker", ["volume", "rm", volume]);
  await ensureDiskSpace(host, bytes);
  const engineImages: Record<string, string> = {};
  try {
    await host.docker([
      "volume",
      "create",
      "--label",
      `workbench.engine-template=${host.installation()}`,
      volume,
    ]);
    await host.docker([
      "run",
      "-d",
      "--name",
      builder,
      "--label",
      `workbench.engine-template=${host.installation()}`,
      "--privileged",
      "--network",
      "none",
      templateEngineMemoryArg(host.config),
      "-e",
      "DOCKER_TLS_CERTDIR=",
      "--mount",
      `type=volume,src=${volume},dst=/var/lib/docker`,
      engineImage(host),
      "dockerd",
      "--host=unix:///var/run/docker.sock",
      "--tls=false",
    ]);
    await engineReady(host, builder);
    await preload(host, builder, images, () => {});
    for (const image of images) {
      const id = await engineImageId(host, builder, image);
      if (!id)
        throw new Error(
          `Preloaded image ${image} was not found in the template builder`,
        );
      engineImages[image] = id;
    }
    await host.docker(["stop", "--time", "60", builder]);
    await host.docker(["rm", builder]);
  } catch (error) {
    await host.run("docker", ["rm", "-fv", builder]);
    await host.run("docker", ["volume", "rm", volume]);
    throw error;
  }
  const now = new Date().toISOString();
  const t: EngineTemplate = {
    key,
    volume,
    engineImage: engineImage(host),
    images,
    bytes,
    createdAt: now,
    lastUsedAt: now,
    engineImages,
  };
  writeTemplate(host, t);
  return t;
}

// overlay2 layers hold whiteout devices and trusted.overlay xattrs, so the
// copy needs MKNOD and SYS_ADMIN and must fail rather than drop an xattr.
export async function cloneEngineData(
  host: RuntimeHost,
  from: string,
  to: string,
) {
  const name = `workbench-engine-copy-${hash(JSON.stringify([host.config.root, to])).slice(0, 24)}`;
  let complete = false;
  try {
    await host.docker([
      "run",
      "--name",
      name,
      "--label",
      `workbench.engine-copy=${host.installation()}`,
      "--label",
      `workbench.engine-copy-destination=${to}`,
      "--network",
      "none",
      "--user",
      "0:0",
      "--cap-drop=ALL",
      ...[
        "CHOWN",
        "DAC_OVERRIDE",
        "FOWNER",
        "FSETID",
        "MKNOD",
        "SETFCAP",
        "SYS_ADMIN",
      ].flatMap((cap) => ["--cap-add", cap]),
      "--security-opt=no-new-privileges",
      "--mount",
      `type=volume,src=${from},dst=/from,readonly`,
      "--mount",
      `type=volume,src=${to},dst=/to`,
      "--entrypoint",
      "sh",
      host.config.image,
      "-c",
      // Each engine gets its own identity.
      "cp -a --preserve=xattr /from/. /to/ && rm -f /to/engine-id",
    ]);
    complete = true;
  } finally {
    // A disconnected Docker client does not stop its container. Keep its
    // identity until cleanup so a replacement worker can reap it as well.
    await host.run("docker", ["rm", "-f", name], { timeout: 20_000 });
    if (!complete)
      await host.run("docker", ["volume", "rm", to], { timeout: 20_000 });
  }
}

export async function recoverEngineCopies(host: RuntimeHost) {
  const copies = await host.run(
    "docker",
    [
      "ps",
      "-a",
      "--filter",
      `label=workbench.engine-copy=${host.installation()}`,
      "--format",
      '{{.ID}} {{.Label "workbench.engine-copy-destination"}}',
    ],
    { timeout: 20_000 },
  );
  ensure(copies.code === 0, "Cannot inspect interrupted engine copies");
  for (const row of copies.stdout.trim().split("\n").filter(Boolean)) {
    const [id, destination] = row.trim().split(/\s+/);
    ensure(
      /^[a-f0-9]{12,64}$/.test(id) &&
        /^workbench-[a-zA-Z0-9_.-]+$/.test(destination || ""),
      "Invalid engine-copy metadata",
    );
    const removed = await host.run("docker", ["rm", "-f", id], {
      timeout: 20_000,
    });
    ensure(
      removed.code === 0 && !removed.timedOut,
      "Cannot stop an interrupted engine copy",
    );
    // Only disposable copied storage. Docker refuses removal if an engine
    // already adopted it, which preserves a successfully started session.
    await host.run("docker", ["volume", "rm", destination], {
      timeout: 20_000,
    });
  }
}

/** The volume holding a session engine's /var/lib/docker. */
export function engineVolume(host: RuntimeHost, id: string) {
  return host.state(id)?.engineVolume ?? host.name(id, "engine-data");
}

// A copy taken over for state that has since been replaced, for example
// by a configuration change, is given back instead of overwriting it.
export async function adoptEngineVolume(
  host: RuntimeHost,
  engineState: EngineState,
  id: string,
  state: RuntimeState,
  adopted?: AdoptedEngineVolume,
) {
  if (!adopted) return;
  if (adopted.volume) engineState.claimed.delete(adopted.volume);
  if (host.state(id)?.generation !== state.generation) {
    if (adopted.volume)
      await host.run("docker", ["volume", "rm", adopted.volume]);
    return;
  }
  if (adopted.volume) state.engineVolume = adopted.volume;
  state.preloadedImages = adopted.preloadedImages;
  host.save(id, state);
}

// A new engine with preloaded images takes over the template's ready copy,
// or copies the shared template instead of loading every image again.
// Returns the ready copy it took over (if any) and the host image IDs loaded.
export async function provisionEngineData(
  host: RuntimeHost,
  engineState: EngineState,
  id: string,
  definition: EnvironmentDefinition,
  phase: PreparePhase,
): Promise<AdoptedEngineVolume | undefined> {
  const images = engineOf(definition)?.preload ?? [];
  if (
    !images.length ||
    (await host.run("docker", ["volume", "inspect", engineVolume(host, id)]))
      .code === 0
  )
    return;
  const volume = host.name(id, "engine-data");
  try {
    return await withEngineTemplate(
      host,
      images,
      phase,
      async (t, preloadedImages) => {
        if (
          t.spare &&
          (await host.run("docker", ["volume", "inspect", t.spare])).code === 0
        ) {
          engineState.claimed.add(t.spare);
          writeTemplate(host, { ...t, spare: undefined });
          phase("Using a ready engine copy", t.images.join(", "));
          return { volume: t.spare, preloadedImages };
        }
        await ensureDiskSpace(host, t.bytes);
        phase("Copying the engine template", t.images.join(", "));
        await host.volume(volume, false, host.sessionLabels(id));
        await cloneEngineData(host, t.volume, volume);
        return { preloadedImages };
      },
    );
  } catch (error) {
    await host.run("docker", ["volume", "rm", volume]);
    // Missing images and disk space stop preparation; anything else falls
    // back to copying the images into the started engine.
    if (error instanceof DomainError) throw error;
    phase(
      "Engine template unavailable; copying preloaded images directly",
      redact(String(error)).slice(-300),
    );
  }
}

/** Removes a session engine and its storage; the next start uses the template. */
export async function dropEngine(host: RuntimeHost, id: string) {
  await host.run("docker", ["rm", "-fv", host.name(id, "engine")]);
  for (const volume of new Set([
    engineVolume(host, id),
    host.name(id, "engine-data"),
  ]))
    await host.run("docker", ["volume", "rm", volume]);
}

/** Releases a sleeping session's engine storage, never a running engine's. */
export async function releaseEngine(host: RuntimeHost, id: string) {
  return host.lock(id, async () => {
    // Only this installation's sessions; another installation may share Docker.
    const s = host.state(id);
    if (s?.status !== "sleeping") return false;
    const running = await host.run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      host.name(id, "engine"),
    ]);
    if (running.code === 0 && running.stdout.trim() === "true") return false;
    await dropEngine(host, id);
    host.save(id, {
      ...s,
      engineVolume: undefined,
      preloadedImages: undefined,
    });
    return true;
  });
}

/**
 * Keeps one template and one ready copy for each preload set environments
 * use, building them one at a time in the background, and removes
 * superseded, unused and partial ones. Engine storage is therefore bounded
 * by awake sessions plus two copies per preload set in use.
 */
export async function maintainEngineTemplates(
  host: RuntimeHost,
  engineState: EngineState,
  wanted: string[][],
) {
  const families = new Map<string, string[]>();
  for (const images of wanted) {
    const sorted = [...new Set(images)].sort();
    if (sorted.length)
      families.set(JSON.stringify([engineImage(host), sorted]), sorted);
  }
  const keep = new Set<string>(),
    unresolved = new Set<string>(),
    missing: { key: string; images: string[] }[] = [],
    spareless: { key: string; images: string[] }[] = [];
  for (const [family, images] of families)
    try {
      const { key } = await templateKey(host, images);
      keep.add(key);
      const failed = engineState.templateFailures.get(key) ?? 0;
      if (Date.now() - failed <= templateRetry) continue;
      const t = template(host, key);
      if (!t) missing.push({ key, images });
      else if (!t.spare) spareless.push({ key, images });
    } catch {
      unresolved.add(family);
    }
  const busy = (key: string) => host.hasLock(`engine-template:${key}`);
  const recorded = templates(host);
  for (const t of recorded) {
    const family = JSON.stringify([t.engineImage, t.images]);
    if (keep.has(t.key) || unresolved.has(family) || busy(t.key)) continue;
    // A rebuilt image supersedes its template at once; a template no
    // environment uses is kept a while for sessions that are restored.
    if (
      !families.has(family) &&
      Date.now() - Date.parse(t.lastUsedAt) < templateGrace
    )
      continue;
    await host.lock(`engine-template:${t.key}`, async () => {
      const current = template(host, t.key) ?? t;
      rmSync(templateFile(host, t.key), { force: true });
      await host.run("docker", ["volume", "rm", t.volume]);
      if (current.spare)
        await host.run("docker", ["volume", "rm", current.spare]);
    });
  }
  // Volumes of builds and copies that never completed, such as after a
  // crash, and ready copies no template or session refers to any more.
  const used = new Set([
    ...templates(host).flatMap((t) => (t.spare ? [t.spare] : [])),
    ...host
      .sessionStates()
      .flatMap(({ state }) =>
        state?.engineVolume ? [state.engineVolume] : [],
      ),
    ...engineState.claimed,
  ]);
  for (const label of ["engine-template", "engine-spare"]) {
    const volumes = await host.run("docker", [
      "volume",
      "ls",
      "--quiet",
      "--filter",
      `label=workbench.${label}=${host.installation()}`,
    ]);
    for (const volume of volumes.code ? [] : volumes.stdout.split("\n")) {
      const name = volume.trim();
      const tpl = /^workbench-engine-template-([0-9a-f]{24})$/.exec(name)?.[1];
      const spare = /^workbench-engine-spare-([0-9a-f]{24})-[0-9a-f]{8}$/.exec(
        name,
      )?.[1];
      if (
        (tpl && !template(host, tpl) && !busy(tpl)) ||
        (spare && !used.has(name) && !busy(spare))
      )
        await host.run("docker", ["volume", "rm", name]);
    }
  }
  if (engineState.templateBuild) return;
  const build = missing[0],
    refill = spareless[0];
  if (build)
    engineState.templateBuild = withEngineTemplate(
      host,
      build.images,
      () => {},
      async () => {},
    ).catch(() => engineState.templateFailures.set(build.key, Date.now()));
  else if (refill)
    engineState.templateBuild = withEngineTemplate(
      host,
      refill.images,
      () => {},
      (t) => copySpare(host, t),
    ).catch(() => engineState.templateFailures.set(refill.key, Date.now()));
  engineState.templateBuild?.finally(
    () => (engineState.templateBuild = undefined),
  );
}

/** Copies the template ahead of time, so the next new engine need not wait. */
async function copySpare(host: RuntimeHost, t: EngineTemplate) {
  if (t.spare) return;
  await ensureDiskSpace(host, t.bytes);
  const spare = `workbench-engine-spare-${t.key}-${randomUUID().slice(0, 8)}`;
  await host.volume(spare, false, [
    `workbench.engine-spare=${host.installation()}`,
  ]);
  try {
    await cloneEngineData(host, t.volume, spare);
  } catch (error) {
    await host.run("docker", ["volume", "rm", spare]);
    throw error;
  }
  writeTemplate(host, { ...t, spare });
}
