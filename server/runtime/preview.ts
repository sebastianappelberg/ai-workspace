// Preview lifecycle, host port allocation, background readiness checks, and
// in-container preview process management.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { idSchema } from "../../shared/types.ts";
import { endLeftTests } from "./files-validation.ts";
import {
  PreviewTimeout,
  type RuntimeHost,
  type RuntimeState,
} from "./types.ts";

export type PreviewCheckMap = Map<
  string,
  { controller: AbortController; promise: Promise<void> }
>;

const loopbackOnly = 3;
// Exits 1 when the start command's process group is gone, and `loopbackOnly`
// when the port listens only on loopback, which Docker cannot publish.
const previewProbe = `import os,sys
p='/session-logs/preview.pid'
if os.path.isfile(p):
 pid=open(p).read().strip()
 if pid: os.killpg(int(pid),0)
port=int(sys.argv[1]); hosts=set()
for f in ('/proc/net/tcp','/proc/net/tcp6'):
 try: rows=open(f).read().splitlines()[1:]
 except OSError: continue
 for row in rows:
  x=row.split(); a,h=x[1].rsplit(':',1)
  if x[3]=='0A' and int(h,16)==port: hosts.add(a)
loop=lambda a:(len(a)==8 and a.endswith('7F')) or a=='0'*24+'01000000' or (a.startswith('0'*16+'FFFF0000') and a.endswith('7F'))
if hosts and all(map(loop,hosts)): sys.exit(${loopbackOnly})`;

// A per-session hostname keeps each session's cookies away from the
// workbench and from other sessions, unlike a shared 127.0.0.1.
export function publicUrl(id: string, port: number) {
  return `http://s-${idSchema.parse(id).toLowerCase()}.localhost:${port}`;
}

function portFree(host: RuntimeHost, port: number) {
  if (host.config.publishHost) return Promise.resolve(true);
  return new Promise<boolean>((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

/** Stable host ports for a session's preview ports, unique across sessions. */
export async function stablePorts(
  host: RuntimeHost,
  id: string,
  ports: number[],
  previous: Record<string, number> = {},
) {
  return host.lock("ports", async () => {
    const [first, last] = host.config.previewPorts ?? [41000, 41999];
    const taken = new Set<number>();
    const sessions = resolve(host.config.root, "sessions");
    for (const other of existsSync(sessions) ? readdirSync(sessions) : [])
      if (other !== id && idSchema.safeParse(other).success)
        for (const port of Object.values(host.state(other)?.publicPorts ?? {}))
          taken.add(port);
    const result: Record<string, number> = {};
    for (const port of ports) {
      // A session keeps its address; locally the workbench's own door
      // listens there, so it is never free.
      let candidate = previous[port];
      if (!candidate || taken.has(candidate))
        for (candidate = first; candidate <= last; candidate++)
          if (!taken.has(candidate) && (await portFree(host, candidate))) break;
      ensure(
        candidate <= last,
        "No stable preview port is free; widen PREVIEW_PORTS",
        503,
      );
      result[port] = candidate;
      taken.add(candidate);
    }
    return result;
  });
}

export function cancelPreviewCheck(checks: PreviewCheckMap, id: string) {
  checks.get(id)?.controller.abort();
  checks.delete(id);
}

/** Stop polling on worker shutdown; the application's process keeps running. */
export async function stopPreviewChecks(checks: PreviewCheckMap) {
  const active = [...checks.values()];
  for (const check of active) check.controller.abort();
  await Promise.all(active.map((check) => check.promise));
}

export function resumePreviewCheck(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
) {
  const state = host.state(id);
  if (
    state?.status === "ready" &&
    state.preview?.status === "starting" &&
    !checks.has(id)
  )
    beginPreviewCheck(host, checks, id, state, host.previewWait.start);
}

export function beginPreviewCheck(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
  state: RuntimeState,
  timeout: number,
  timeoutKey?: string,
) {
  if (checks.has(id)) return;
  const controller = new AbortController();
  const promise = (async () => {
    let error: string | undefined;
    try {
      await host.awaitPreview(id, state.services, timeout, controller.signal);
    } catch (failure) {
      if (controller.signal.aborted) return;
      error = redact(String(failure)).slice(-5000);
    }
    if (controller.signal.aborted) return;
    const updated = await host.lock(id, async () => {
      const current = host.state(id);
      if (
        controller.signal.aborted ||
        current?.status !== "ready" ||
        current.generation !== state.generation ||
        current.preview?.attempt !== state.preview?.attempt
      )
        return;
      current.preview = {
        ...current.preview,
        status: error ? "failed" : "ready",
        error,
      };
      if (current.startup)
        current.startup.previewMs =
          Date.now() - Date.parse(current.startup.startedAt);
      if (error && timeoutKey) current.previewTimeout = timeoutKey;
      else delete current.previewTimeout;
      return host.save(id, current);
    });
    if (updated) await host.onPreviewChanged?.(id, updated);
  })()
    .catch(() => {
      // State is retained on disk; maintenance retries publishing it if the app restarts.
    })
    .finally(() => {
      if (checks.get(id)?.controller === controller) checks.delete(id);
    });
  checks.set(id, { controller, promise });
}

/** Used only when a caller actually needs a ready preview. */
export async function waitForPreview(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
) {
  resumePreviewCheck(host, checks, id);
  await checks.get(id)?.promise;
  const state = host.state(id);
  ensure(
    state?.status === "ready",
    "Prepare the environment before using its preview",
    409,
  );
  ensure(
    state.preview?.status === "ready" ||
      (!state.preview && state.services.length),
    state.preview?.error || "No preview is ready for this session",
    409,
  );
  return state;
}

export async function startPreview(
  host: RuntimeHost,
  id: string,
  start: string,
) {
  const check = await host.run("docker", [
    "exec",
    host.name(id),
    "python3",
    "-c",
    "import os; p='/session-logs/preview.pid'; pid=int(open(p).read()) if os.path.isfile(p) else 0; os.kill(pid,0) if pid>1 else exit(1)",
  ]);
  if (check.code === 0) return;
  // A stale pid would read as an exited preview until the new one is written.
  rmSync(resolve(host.directory(id), "logs", "preview.pid"), { force: true });
  const script =
    "import os,subprocess\nlog=open('/session-logs/preview.log','a')\np=subprocess.Popen(" +
    JSON.stringify(start) +
    ",shell=True,stdout=log,stderr=log,start_new_session=True)\nopen('/session-logs/preview.pid','w').write(str(p.pid))\ncode=p.wait()\nlog.write('\\nPreview process exited with code '+str(code)+'\\n');log.flush()";
  await host.docker([
    "exec",
    "-d",
    host.name(id),
    "python3",
    "-u",
    "-c",
    script,
  ]);
}

/**
 * Waits for every preview port while the start command's process group runs,
 * so a cold build is not cut off; an exited process or a listener that only
 * the container itself can reach fails at once.
 */
export async function awaitPreview(
  host: RuntimeHost,
  id: string,
  services: { port: number; target: string }[],
  timeout = host.previewWait.start,
  signal?: AbortSignal,
) {
  const deadline = Date.now() + timeout;
  const controller = new AbortController();
  const polling = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  const failure = async (reason: string, timedOut = false) => {
    const log = (await host.logs(id)).find((l) => l.name === "preview.log");
    const message = `${reason} ${log?.content.slice(-3000) || "Inspect the start command."}`;
    return timedOut ? new PreviewTimeout(message) : new Error(message);
  };
  const checks = services.map(async (service) => {
    for (;;) {
      polling.throwIfAborted();
      try {
        const response = await fetch(service.target, {
          signal: AbortSignal.any([polling, AbortSignal.timeout(1000)]),
          redirect: "manual",
        });
        await response.body?.cancel();
        return;
      } catch {
        /* Docker's published socket can open before the app starts. */
      }
      polling.throwIfAborted();
      // A pid file not yet written means the start command is still launching.
      const running = await host.run("docker", [
        "exec",
        host.name(id),
        "python3",
        "-c",
        previewProbe,
        String(service.port),
      ]);
      polling.throwIfAborted();
      if (running.code === loopbackOnly)
        throw await failure(
          `Preview port ${service.port} listens only on loopback inside the container, so the preview cannot reach it. Make the start command listen on 0.0.0.0:${service.port}.`,
        );
      if (running.code !== 0)
        throw await failure(
          `Preview process exited before port ${service.port} opened.`,
        );
      if (Date.now() > deadline)
        throw await failure(
          `Preview port ${service.port} did not open within ${Math.round(timeout / 1000)} seconds.`,
          true,
        );
      await delay(500, undefined, { signal: polling });
    }
  });
  try {
    await Promise.all(checks);
  } catch (error) {
    // A failed port must not leave siblings polling after their owner returns.
    // Drain them before publishing failure or removing the background check,
    // and retain the first causal error instead of a sibling's cancellation.
    controller.abort();
    await Promise.allSettled(checks);
    throw error;
  }
}

export async function stopPreview(host: RuntimeHost, id: string) {
  await host.run("docker", [
    "exec",
    host.name(id),
    "python3",
    "-c",
    "import os,signal,time; p='/session-logs/preview.pid'; pid=int(open(p).read()) if os.path.isfile(p) else 0\nif pid>1:\n try: os.killpg(pid,signal.SIGTERM)\n except ProcessLookupError: pass\n for _ in range(100):\n  try: os.killpg(pid,0)\n  except ProcessLookupError: break\n  time.sleep(0.05)\n else:\n  try: os.killpg(pid,signal.SIGKILL)\n  except ProcessLookupError: pass",
  ]);
  rmSync(resolve(host.directory(id), "logs", "preview.pid"), { force: true });
}

export async function refreshPreview(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
  force = false,
) {
  return host.lock(id, async () => {
    await endLeftTests(host, id);
    const state = host.state(id);
    ensure(
      state?.status === "ready",
      "Prepare the environment before refreshing its preview",
    );
    cancelPreviewCheck(checks, id);
    // A runtime stopped or removed outside the workbench, for example by a
    // Docker restart or prune, is asleep; preparation recreates it.
    const alive = await host.run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      host.name(id),
    ]);
    if (alive.code || alive.stdout.trim() !== "true")
      return host.save(id, { ...state, status: "sleeping", services: [] });
    ensure(
      !(await host.merging(id)),
      "Resolve merge conflicts before rebuilding the preview",
      409,
    );
    await host.stageAll(id);
    const tree = await host.git(id, ["write-tree"]);
    if (!force && state.previewTree === tree) {
      resumePreviewCheck(host, checks, id);
      return state;
    }
    if (state.definition.refresh) {
      const result = await host.exec(id, state.definition.refresh);
      writeFileSync(
        resolve(host.directory(id), "logs", "refresh.log"),
        result.output,
      );
      // The preview still serves the previous build: the next preparation
      // must rebuild instead of reporting the environment ready.
      if (result.code) host.save(id, { ...state, status: "failed" });
      ensure(
        result.code === 0,
        `Preview rebuild failed:\n${result.output.slice(-3000)}`,
      );
      try {
        await stopPreview(host, id);
        await startPreview(host, id, state.definition.start);
        await host.awaitPreview(id, state.services);
      } catch (error) {
        host.save(id, { ...state, status: "failed" });
        throw error;
      }
    }
    const updated = host.save(id, {
      ...state,
      previewTree: tree,
      previewRevision: String(Date.now()),
      preview: state.definition.refresh
        ? {
            status: state.services.length ? "ready" : "none",
            attempt: randomUUID(),
          }
        : state.preview,
    });
    // Saving an edit for a watcher does not prove its HTTP port has opened.
    resumePreviewCheck(host, checks, id);
    return updated;
  });
}
