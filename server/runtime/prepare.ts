// Session environment preparation: reusing ready containers, provisioning
// network/data/backing services, starting the runtime container & DinD engine,
// running setup/seed/refresh, and publishing preview endpoints.
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import type {
  Environment,
  EnvironmentDefinition,
  Project,
  Session,
  StartupTiming,
} from "../../shared/types.ts";
import { previewOwnerToken } from "../auth.ts";
import { containerPidsArg } from "../execution.ts";
import { engineOf } from "../validation.ts";
import { outdatedPreloads } from "./engine.ts";
import { endLeftTests } from "./files-validation.ts";
import { rebuild } from "./preview.ts";
import { ensureImage } from "./pulled-images.ts";
import {
  PreviewTimeout,
  hash,
  projectTmpfs,
  runtimeUser,
  type CloneSource,
  type PreparePhase,
  type RuntimeHost,
  type RuntimeState,
} from "./types.ts";

/** Whether an existing container was created from the ID `image` currently has on the host; fails closed on inspection errors. */
async function containerImageMatches(
  host: RuntimeHost,
  name: string,
  image: string,
): Promise<boolean> {
  const [container, current] = await Promise.all([
    host.run("docker", ["inspect", "--format", "{{.Image}}", name]),
    host.run("docker", ["image", "inspect", "--format", "{{.Id}}", image]),
  ]);
  const have = container.stdout.trim();
  const want = current.stdout.trim();
  if (container.code || !have)
    throw new Error(
      `Cannot inspect runtime container image: ${redact(container.stderr || container.stdout).slice(-500)}`,
    );
  if (current.code || !want)
    throw new Error(
      `Cannot inspect runtime image ${image}: ${redact(current.stderr || current.stdout).slice(-500)}`,
    );
  return have === want;
}

/** Reuses a running ready container when setup, images and preview inputs match. */
export async function tryReuseReady(
  host: RuntimeHost,
  id: string,
  projectId: string,
  deferPreview: boolean,
): Promise<{ state: RuntimeState; stalePreview: boolean } | undefined> {
  const state = host.state(id);
  if (state?.status !== "ready") return undefined;
  const alive = await host.run("docker", [
    "inspect",
    "--format",
    "{{.State.Running}}",
    host.name(id),
  ]);
  if (
    alive.code !== 0 ||
    alive.stdout.trim() !== "true" ||
    (!deferPreview && state.preview?.status === "failed")
  )
    return undefined;
  if (
    !state.definition.build &&
    !(await containerImageMatches(
      host,
      host.name(id),
      state.definition.image,
    ).catch(() => false))
  )
    return undefined;
  const preloads = engineOf(state.definition)?.preload ?? [];
  if (
    preloads.length &&
    (
      await outdatedPreloads(
        host,
        host.name(id, "engine"),
        preloads,
        state.preloadedImages ?? {},
      ).catch(() => preloads)
    ).length
  )
    return undefined;
  const cache = await host.setupCache(id, projectId, state.definition);
  const done = resolve(host.directory(id), "setup.done");
  // Following main changed dependency files: setup runs again.
  const setupChanged =
    (!!state.definition.setup &&
      existsSync(resolve(host.directory(id), "setup.stale"))) ||
    (cache && (!existsSync(done) || readFileSync(done, "utf8") !== cache));
  if (setupChanged) return undefined;
  const d = state.definition;
  const tree =
    d.refresh && d.refreshOnPrepare !== false && state.previewTree
      ? await host.workTree(id)
      : undefined;
  // A stopped or failed one builds the current files when it starts.
  if (
    tree &&
    tree !== state.previewTree &&
    !(
      !d.previewAlwaysOn &&
      ["stopped", "failed"].includes(state.preview?.status ?? "")
    )
  )
    return { state, stalePreview: true };
  if (state.preview?.status === "starting") host.resumePreviewCheck(id);
  return { state, stalePreview: false };
}

/** Creates the session network, prepares data volumes, and starts healthy services. */
export async function ensureBackingServices(
  host: RuntimeHost,
  id: string,
  definition: EnvironmentDefinition,
  project: Project,
  network: string,
  phase: PreparePhase,
) {
  const found = await host.run("docker", ["network", "inspect", network]);
  if (found.code)
    await host.docker(["network", "create", ...host.labelArgs(id), network]);
  phase("Preparing session data and network");
  await host.prepareData(id, definition, project);
  for (const service of definition.services) {
    const name = host.name(id, service.name);
    const check = await host.run("docker", ["inspect", name]);
    phase(`Starting backing service ${service.name}`, service.image);
    if (check.code) {
      const volume = service.volume
        ? host.name(id, `data-${service.volume}`)
        : undefined;
      await ensureImage(host, service.image);
      await host.docker([
        "run",
        "-d",
        "--name",
        name,
        ...host.labelArgs(id),
        "--network",
        network,
        "--network-alias",
        service.name,
        ...(service.user ? ["--user", service.user] : []),
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=1024m",
        containerPidsArg(host.config),
        ...(volume
          ? [
              "--mount",
              `type=volume,src=${volume},dst=${service.mount || "/data/store"}`,
            ]
          : []),
        ...Object.entries(service.environment).flatMap(([k, v]) => [
          "-e",
          `${k}=${v}`,
        ]),
        ...(service.health
          ? [
              "--health-cmd",
              service.health.join(" "),
              "--health-interval",
              "2s",
              "--health-retries",
              "30",
              "--health-start-period",
              `${Math.ceil(host.serviceWait.timeoutMs / 1000)}s`,
            ]
          : []),
        service.image,
      ]);
    } else await host.docker(["start", name]);
    if (service.health) {
      const deadline = Date.now() + host.serviceWait.timeoutMs;
      for (;;) {
        const h = await host.docker([
          "inspect",
          "--format",
          "{{.State.Health.Status}}",
          name,
        ]);
        if (h === "healthy") break;
        const running = await host.run("docker", [
          "inspect",
          "--format",
          "{{.State.Running}}",
          name,
        ]);
        if (
          running.code ||
          running.stdout.trim() !== "true" ||
          Date.now() >= deadline
        ) {
          const logs = await host.run("docker", ["logs", "--tail", "40", name]);
          throw new Error(
            `Backing service ${service.name} did not become healthy:\n${redact(logs.stdout + "\n" + logs.stderr).slice(-5000)}`,
          );
        }
        await delay(host.serviceWait.pollMs);
      }
    }
  }
}

/** Builds a custom runtime image if needed, starts the runtime container, and waits for its engine. */
export async function ensureRuntimeContainer(
  host: RuntimeHost,
  id: string,
  definition: EnvironmentDefinition,
  projectId: string,
  state: RuntimeState,
  network: string,
  engine: ReturnType<typeof engineOf>,
  engineData: Promise<void> | undefined,
  phase: PreparePhase,
) {
  let image = definition.image;
  if (definition.build) {
    const dockerfile = host.safePath(id, definition.build.dockerfile);
    const context = host.safePath(id, definition.build.context, true);
    image = host.name(id, "image");
    phase("Building the runtime image", definition.build.dockerfile);
    await host.docker([
      "build",
      ...host.labelArgs(id),
      "-t",
      image,
      "-f",
      dockerfile,
      context,
    ]);
  } else {
    // Pull a missing registry image before inspecting it against an existing
    // container so untagging a pullable image on the host still recovers.
    await ensureImage(host, image);
  }
  const name = host.name(id);
  let check = await host.run("docker", [
    "inspect",
    "--format",
    "{{.State.Running}}",
    name,
  ]);
  // Recreate the runtime container when its tag on the host moved to a newer
  // image (such as an updated workspace-agent:local); durable state lives in
  // its mounts and volumes. Remove any attached engine container first so an
  // interruption after creating the new runtime cannot leave an old engine
  // running on the dead runtime's network namespace.
  if (
    !check.code &&
    !definition.build &&
    !(await containerImageMatches(host, name, image))
  ) {
    if (engine) {
      const eng = host.name(id, "engine");
      if ((await host.run("docker", ["inspect", eng])).code === 0)
        await host.docker(["rm", "-fv", eng]);
    }
    await host.docker(["rm", "-fv", name]);
    check = { code: 1, stdout: "", stderr: "" };
  }
  // Process IDs are local to a container lifetime and may be reused after
  // restarting or replacing it. Never adopt an old supervisor PID.
  if (check.code || check.stdout.trim() !== "true")
    rmSync(resolve(host.directory(id), "logs", "preview.pid"), {
      force: true,
    });
  mkdirSync(resolve(host.directory(id), "runtime-home"), {
    recursive: true,
    mode: 0o755,
  });
  mkdirSync(resolve(host.directory(id), "logs"), {
    recursive: true,
    mode: 0o755,
  });
  const restarted = check.code !== 0 || check.stdout.trim() !== "true";
  if (restarted) phase("Starting the runtime container", image);
  if (check.code) {
    const ports = await host.stablePorts(
      id,
      definition.ports,
      state.publicPorts,
    );
    state.publicPorts = ports;
    host.save(id, state);
    await host.docker([
      "run",
      "-d",
      "--init",
      "--name",
      name,
      ...host.labelArgs(id),
      "--network",
      network,
      "--network-alias",
      "app",
      ...(engine ? ["--sysctl", "net.ipv4.ip_unprivileged_port_start=0"] : []),
      "--user",
      runtimeUser,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      containerPidsArg(host.config),
      "--memory=2048m",
      "--read-only",
      "--tmpfs",
      projectTmpfs,
      "-e",
      "HOME=/home/agent",
      "-e",
      "CHOKIDAR_USEPOLLING=true",
      "-e",
      "CHOKIDAR_INTERVAL=300",
      ...(await host.cacheArgs(projectId, definition.caches)),
      ...(engine ? await host.engineClientArgs(id) : []),
      ...(await host.pathArgs(
        image,
        engine ? ["/opt/workbench-engine/bin"] : [],
      )),
      // Trusted: the reserved WORKBENCH_ prefix cannot come from a definition.
      // The owner header the preview gateway and door send carries this
      // value, so the application can recognise the owner.
      ...(host.config.workerToken
        ? [
            "-e",
            `WORKBENCH_OWNER_TOKEN=${previewOwnerToken(host.config.workerToken, id)}`,
          ]
        : []),
      ...(host.config.publishHost
        ? []
        : definition.ports.flatMap((port) => [
            "-e",
            `WORKBENCH_PUBLIC_URL_${port}=${host.publicUrl(id, ports[port])}`,
          ])),
      ...Object.entries(definition.variables).flatMap(([k, v]) => [
        "-e",
        `${k}=${v}`,
      ]),
      // Locally the workbench's door holds the session's stable port and
      // forwards to a loopback port Docker picks.
      ...definition.ports.flatMap((port) => [
        "-p",
        host.config.publishHost
          ? `0.0.0.0:${ports[port]}:${port}`
          : `127.0.0.1::${port}`,
      ]),
      ...(definition.volumes ?? []).flatMap((volume) => [
        "--mount",
        `type=volume,src=${host.name(id, `data-${volume.name}`)},dst=${volume.mount}`,
      ]),
      "--mount",
      `type=bind,src=${host.repo(id)},dst=/repo`,
      "--mount",
      `type=bind,src=${resolve(host.directory(id), "git")},dst=/repo/.git,readonly`,
      "--mount",
      `type=bind,src=${resolve(host.directory(id), "runtime-home")},dst=/home/agent`,
      "--mount",
      `type=bind,src=${resolve(host.directory(id), "logs")},dst=/session-logs`,
      "-w",
      "/repo",
      image,
      "sh",
      "-c",
      "exec sleep infinity",
    ]);
  } else await host.docker(["start", name]);
  if (engine) {
    phase("Starting the container engine");
    await host.startEngine(id, definition, restarted, phase, engineData);
    state.preloadedImages = host.state(id)?.preloadedImages;
  }
  await engineData;
}

/** Runs setup (with project snapshot cache), one-time data seeding, and preview refresh. */
export async function runSetupSeedRefresh(
  host: RuntimeHost,
  id: string,
  projectId: string,
  definition: EnvironmentDefinition,
  phase: PreparePhase,
) {
  const cache = await host.setupCache(id, projectId, definition);
  const done = resolve(host.directory(id), "setup.done");
  const stale = resolve(host.directory(id), "setup.stale");
  if (
    definition.setup &&
    (!existsSync(done) ||
      existsSync(stale) ||
      (cache && readFileSync(done, "utf8") !== cache))
  ) {
    phase("Running setup", definition.setup);
    // An older watching process must not race replacement dependencies.
    await host.stopPreview(id);
    const restored =
      cache && (await host.restoreSetupCache(id, cache, definition));
    const result = restored
      ? {
          code: 0,
          output:
            "Restored installed dependencies from the project setup cache.\n",
        }
      : await host.exec(id, definition.setup);
    writeFileSync(
      resolve(host.directory(id), "logs", "setup.log"),
      result.output,
    );
    if (result.code)
      throw new Error(
        `Environment setup failed:\n${result.output.slice(-3000)}`,
      );
    if (cache && !restored) {
      try {
        await host.saveSetupCache(id, cache, definition);
      } catch {
        phase("Dependency snapshot unavailable; setup completed normally");
      }
    }
    if (restored) phase("Reused installed dependencies");
    writeFileSync(done, cache || "done");
    rmSync(stale, { force: true });
  }
  const seeding = resolve(host.directory(id), "seed.pending");
  if (existsSync(seeding) && definition.seed) {
    phase("Seeding development data", definition.seed);
    const result = await host.exec(id, definition.seed);
    writeFileSync(
      resolve(host.directory(id), "logs", "seed.log"),
      result.output,
    );
    if (result.code)
      throw new Error(`Data seed failed:\n${result.output.slice(-3000)}`);
  }
  rmSync(seeding, { force: true });
  if (definition.refresh && definition.refreshOnPrepare !== false) {
    phase("Rebuilding the preview", definition.refresh);
    await rebuild(host, id, definition.refresh);
    // A preview still running from an earlier attempt serves the old build.
    await host.stopPreview(id);
  }
}

/**
 * Records published services and, unless the preview starts on demand, starts
 * its process and awaits or defers readiness.
 */
export async function startAndPublishPreview(
  host: RuntimeHost,
  id: string,
  definition: EnvironmentDefinition,
  state: RuntimeState,
  started: number,
  fullPreviewWait: boolean,
  deferPreview: boolean,
  phase: PreparePhase,
) {
  // On demand it starts later, except where the caller proves that it opens.
  const start = !!definition.previewAlwaysOn || fullPreviewWait;
  if (definition.start && start) {
    phase("Starting the preview", definition.start);
    await host.startPreview(id, definition.start);
  } else if (existsSync(resolve(host.directory(id), "logs", "preview.pid")))
    await host.stopPreview(id);
  const name = host.name(id);
  const bind = host.config.publishHost ? "0.0.0.0:" : "127.0.0.1:";
  for (const port of definition.start ? definition.ports : []) {
    const target = await host.docker(["port", name, String(port)]);
    const mapped = target
      .split("\n")
      .find((x) => x.startsWith(bind))
      ?.slice(bind.length);
    ensure(mapped, "Preview did not bind to loopback");
    state.services.push({
      port,
      target: `http://${host.config.publishHost || "127.0.0.1"}:${mapped}`,
      ...(host.config.publishHost
        ? {}
        : { url: host.publicUrl(id, state.publicPorts![port]) }),
    });
  }
  const attempt = hash(
    JSON.stringify(definition) + (await host.git(id, ["rev-parse", "HEAD"])),
  );
  const repeat =
    start &&
    !fullPreviewWait &&
    state.services.length > 0 &&
    state.previewTimeout === attempt;
  if (repeat)
    phase(
      "Checking the preview briefly",
      "It did not open last time with this code and definition.",
    );
  state.preview = {
    status: !state.services.length ? "none" : start ? "starting" : "stopped",
    attempt: randomUUID(),
  };
  if (!(await host.merging(id))) {
    await host.stageAll(id);
    state.previewTree = await host.git(id, ["write-tree"]);
  }
  state.status = "ready";
  state.startup!.workspaceMs = Date.now() - started;
  if (start && !deferPreview) {
    try {
      await host.awaitPreview(
        id,
        state.services,
        repeat ? host.previewWait.repeat : host.previewWait.start,
      );
      state.preview.status = state.services.length ? "ready" : "none";
      delete state.previewTimeout;
      state.startup!.previewMs = Date.now() - started;
    } catch (error) {
      if (error instanceof PreviewTimeout) state.previewTimeout = attempt;
      state.preview = {
        ...state.preview,
        status: "failed",
        error: redact(String(error)).slice(-5000),
      };
      throw error;
    }
  }
  host.save(id, state);
  if (deferPreview && state.preview.status === "starting")
    host.beginPreviewCheck(
      id,
      state,
      repeat ? host.previewWait.repeat : host.previewWait.start,
      attempt,
    );
  return state;
}

/** `phase` hears each preparation step that actually runs, for live progress. */
export async function prepareSession(
  host: RuntimeHost,
  session: Session,
  environment: Environment,
  project: Project,
  source?: CloneSource,
  phase: PreparePhase = () => {},
  { fullPreviewWait = false, deferPreview = false } = {},
) {
  // A ready runtime whose compiled preview was built from another tree
  // (following main moved the code, for example) rebuilds it below.
  let stalePreview = false;
  const prepared = await host.lock(session.id, async () => {
    const id = session.id;
    await endLeftTests(host, id);
    // An update an interruption cut short makes setup stale before it runs.
    if (host.state(id)?.baseRevision)
      await host.settleUpdate(id).catch(() => {});
    const reused = await tryReuseReady(host, id, project.id, deferPreview);
    if (reused) {
      stalePreview = reused.stalePreview;
      return reused.state;
    }
    host.cancelPreviewCheck(id);
    const existing = host.state(id);
    const started = Date.now();
    const startup: StartupTiming = {
      startedAt: new Date(started).toISOString(),
      steps: [],
    };
    const report: PreparePhase = (title, detail) => {
      if (startup.steps.length < 40)
        startup.steps.push({ name: title, elapsedMs: Date.now() - started });
      phase(title, detail);
    };
    // Sessions without a repository start from an empty checkout.
    if (!existing?.baseRevision)
      report(source ? "Cloning the repository" : "Creating an empty checkout");
    const base = existing?.baseRevision ?? (await host.initialize(id, source));
    // Git inside the runtime reads the session config, not the host's -c
    // flags; without this, Windows checkouts list every file as a mode change.
    if (process.platform === "win32")
      await host.git(id, ["config", "core.fileMode", "false"]);
    const definition = existing?.definition ?? environment.definition;
    const state: RuntimeState = {
      definition,
      baseRevision: base,
      revision: existing?.revision ?? base,
      branch: environment.branch,
      services: [],
      generation: existing?.generation ?? 0,
      status: "preparing",
      publicPorts: existing?.publicPorts,
      previewTimeout: existing?.previewTimeout,
      engineVolume: existing?.engineVolume,
      preloadedImages: existing?.preloadedImages,
      ...(existing?.defaultBranch
        ? { defaultBranch: existing.defaultBranch }
        : host.clonedBranch(id)),
      preview: { status: "none" },
      startup,
    };
    host.save(id, state);
    const network = host.name(id, "network");
    const engine = engineOf(definition);
    // Provisioning runs beside the runtime start but always settles before
    // the lock is released, so it never changes state a later step owns.
    let engineData: Promise<void> | undefined;
    try {
      ensure(
        !engine || project.allowContainerEngine,
        "This environment asks for a container engine. The owner must first allow it in the project settings, because the engine is a privileged container.",
        403,
      );
      // A new engine's storage is copied while the runtime starts.
      engineData = engine
        ? host
            .provisionEngineData(id, definition, report)
            .then((adopted) => host.adoptEngineVolume(id, state, adopted))
        : undefined;
      engineData?.catch(() => {});
      await ensureBackingServices(
        host,
        id,
        definition,
        project,
        network,
        report,
      );
      await ensureRuntimeContainer(
        host,
        id,
        definition,
        project.id,
        state,
        network,
        engine,
        engineData,
        report,
      );
      await runSetupSeedRefresh(host, id, project.id, definition, report);
      return await startAndPublishPreview(
        host,
        id,
        definition,
        state,
        started,
        fullPreviewWait,
        deferPreview,
        report,
      );
    } catch (error) {
      await engineData?.catch(() => {});
      state.status = "failed";
      host.save(id, state);
      throw error;
    }
  });
  if (stalePreview) {
    phase("Rebuilding the preview", prepared.definition.refresh);
    return host.refreshPreview(session.id);
  }
  if (
    (!deferPreview && prepared.preview?.status === "starting") ||
    (fullPreviewWait && prepared.preview?.status === "stopped")
  )
    return host.waitForPreview(session.id);
  return prepared;
}
