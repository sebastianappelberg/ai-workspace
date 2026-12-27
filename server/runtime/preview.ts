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
import { aborted, endLeftTests, testsMayRun } from "./files-validation.ts";
import {
  PreviewFailure,
  PreviewTimeout,
  type RuntimeHost,
  type RuntimeState,
} from "./types.ts";

export type PreviewCheckMap = Map<
  string,
  {
    controller: AbortController;
    promise: Promise<void>;
    /** A start on demand: resolves once it has the session to itself. */
    begun?: Promise<void>;
  }
>;

const loopbackOnly = 3;
// Says so and exits 1 when the start command's process group is gone, which
// Docker's own failure never says; exits `loopbackOnly` when the port listens
// only on loopback, which Docker cannot publish.
const goneLine = "preview-process-gone";
const previewProbe = `import os,sys
p='/session-logs/preview.pid'
if os.path.isfile(p):
 pid=open(p).read().strip()
 try:
  if pid: os.killpg(int(pid),0)
 except ProcessLookupError: print('${goneLine}'); sys.exit(1)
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
  // A start may still build for minutes; the next worker runs it again.
  await Promise.all(
    active.map((check) => (check.begun ? undefined : check.promise)),
  );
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
  ) {
    if (state.previewLaunching) launchPreview(host, checks, id);
    else beginPreviewCheck(host, checks, id, state, host.previewWait.start);
  }
}

/** Runs one check or start per session; whoever else asks shares it. */
function track(
  checks: PreviewCheckMap,
  id: string,
  work: (signal: AbortSignal) => Promise<void>,
  begun?: Promise<void>,
) {
  const controller = new AbortController();
  const promise = work(controller.signal)
    .catch(() => {
      // State is retained on disk; maintenance retries publishing it if the app restarts.
    })
    .finally(() => {
      if (checks.get(id)?.controller === controller) checks.delete(id);
    });
  checks.set(id, { controller, promise, begun });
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
  track(checks, id, (signal) =>
    settlePreview(
      host,
      id,
      state,
      // When one started on demand began is not kept across a worker restart.
      state.startup && state.definition.previewAlwaysOn
        ? Date.parse(state.startup.startedAt)
        : undefined,
      signal,
      timeout,
      timeoutKey,
    ),
  );
}

/** Waits for the started preview, then records and reports how it went. */
async function settlePreview(
  host: RuntimeHost,
  id: string,
  state: RuntimeState,
  since: number | undefined,
  signal: AbortSignal,
  timeout: number,
  timeoutKey?: string,
) {
  let error: string | undefined;
  try {
    await host.awaitPreview(id, state.services, timeout, signal);
  } catch (failure) {
    if (signal.aborted) return;
    error = redact(String(failure)).slice(-5000);
  }
  if (signal.aborted) return;
  const updated = await host.lock(id, async () => {
    const current = host.state(id);
    if (
      signal.aborted ||
      current?.status !== "ready" ||
      current.generation !== state.generation ||
      current.preview?.attempt !== state.preview?.attempt
    )
      return;
    // One that never opened serves nobody, but may still hold memory.
    if (error && !current.definition.previewAlwaysOn)
      // The next start ends what this could not.
      await host.stopPreview(id).catch(() => {});
    current.preview = {
      ...current.preview,
      status: error ? "failed" : "ready",
      error,
    };
    if (current.startup && since)
      current.startup.previewMs = Date.now() - since;
    if (error && timeoutKey) current.previewTimeout = timeoutKey;
    else delete current.previewTimeout;
    return host.save(id, current);
  });
  if (updated) await host.onPreviewChanged?.(id, updated);
}

/**
 * Starts a stopped preview in the background, unless a start or check already
 * runs. Only an explicit `retry` starts one that failed, so a page that keeps
 * reloading never repeats a failure. Resolves once the start has the session
 * to itself: tests, preparation and other changes to it go first.
 */
export async function openPreview(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
  retry = false,
) {
  const state = host.state(id);
  ensure(
    state?.status === "ready",
    "Prepare the environment before using its preview",
    409,
  );
  resumePreviewCheck(host, checks, id);
  if (
    !checks.has(id) &&
    (state.preview?.status === "stopped" ||
      (retry && state.preview?.status === "failed"))
  )
    launchPreview(host, checks, id);
  await checks.get(id)?.begun;
}

function launchPreview(host: RuntimeHost, checks: PreviewCheckMap, id: string) {
  let begin!: () => void;
  const begun = new Promise<void>((done) => (begin = done));
  track(
    checks,
    id,
    async (signal) => {
      let since: number | undefined, told: Promise<unknown> | undefined;
      const launched = await host
        .lock(id, async () => {
          const state = host.state(id);
          if (
            signal.aborted ||
            state?.status !== "ready" ||
            !["stopped", "failed", "starting"].includes(
              state.preview?.status ?? "",
            ) ||
            // Nothing starts beside tests an earlier worker left behind.
            testsMayRun(host, id)
          )
            return;
          since = Date.now();
          const starting = host.save(id, {
            ...state,
            preview: {
              status: "starting",
              attempt: state.preview?.attempt ?? randomUUID(),
            },
            previewLaunching: true,
          });
          told = host.onPreviewChanged?.(id, starting).catch(() => {});
          begin();
          const { start, refresh, refreshOnPrepare } = starting.definition;
          try {
            await host.stopPreview(id);
            // Undefined while a merge is unfinished: then the application
            // starts as it was last built.
            const tree = await host.workTree(id);
            if (
              refresh &&
              refreshOnPrepare !== false &&
              tree &&
              tree !== starting.previewTree
            )
              await rebuild(host, id, refresh);
            if (signal.aborted) return;
            await host.startPreview(id, start);
            return host.save(id, {
              ...starting,
              previewLaunching: undefined,
              // Left unbuilt, the files still have to pass `refresh` after
              // the next turn that changes them.
              previewTree:
                refresh && refreshOnPrepare === false
                  ? starting.previewTree
                  : (tree ?? starting.previewTree),
            });
          } catch (error) {
            // This worker is leaving, and the next one starts it again.
            if (signal.aborted) return;
            return host.save(id, {
              ...starting,
              previewLaunching: undefined,
              preview: {
                ...starting.preview!,
                status: "failed",
                error: redact(String(error)).slice(-5000),
              },
            });
          }
        })
        .finally(begin);
      await told;
      if (!launched) return;
      if (launched.preview?.status === "failed")
        await host.onPreviewChanged?.(id, launched);
      else
        await settlePreview(
          host,
          id,
          launched,
          since,
          signal,
          host.previewWait.start,
        );
    },
    begun,
  );
}

/** Variables that mark the processes of a preview and of its build. */
const previewMark = "WORKBENCH_PREVIEW";
const buildMark = "WORKBENCH_PREVIEW_BUILD";

/** Runs the definition's build for the preview; every build goes through here. */
export async function rebuild(host: RuntimeHost, id: string, refresh: string) {
  // One a stopped worker left runs on in the container; two would write the
  // same output.
  await endAll(host, id, [buildMark]);
  const result = await host.exec(id, refresh, buildMark);
  writeFileSync(
    resolve(host.directory(id), "logs", "refresh.log"),
    result.output,
  );
  if (result.code === 0) return;
  const message = `Preview rebuild failed:\n${result.output.slice(-3000)}`;
  // Killed is usually out of memory, which says nothing about the code.
  throw result.ended && result.code !== 137
    ? new PreviewFailure(message)
    : new Error(message);
}

/**
 * Stops a preview nobody uses, keeping the container, addresses, data and
 * backing services. A busy session is left for later, and so is a preview
 * whose port something else holds: what the start command didn't start,
 * stopping it can't end either. The application decides with `permit`, which
 * also records the stop, so a visitor from then on asks for a start instead of
 * meeting a closed port. Work that begins after that waits for the session's
 * lock before it relies on the preview.
 */
export async function stopUnusedPreview(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
  permit: (current: {
    generation: number;
    attempt: string;
  }) => Promise<boolean>,
) {
  if (host.hasLock(id) || checks.has(id)) return;
  await host.lock(id, async () => {
    const state = host.state(id);
    if (
      state?.status !== "ready" ||
      state.definition.previewAlwaysOn ||
      state.preview?.status !== "ready" ||
      !state.preview.attempt ||
      testsMayRun(host, id)
    )
      return;
    const { attempt } = state.preview;
    const own = await host.run("docker", [
      ...inRuntime(host, id),
      ownsPortsScript(state.definition.ports),
    ]);
    if (own.code || !(await permit({ generation: state.generation, attempt })))
      return;
    // Saved first, and kept if ending it fails or its answer is lost: a dead
    // preview is never shown as ready, and the next start ends what is left.
    host.save(id, { ...state, preview: { status: "stopped", attempt } });
    await host.stopPreview(id);
  });
}

/**
 * The preview opens, and `refresh` built the current files, also for a watching
 * server whose starts skip it. Files already built at the start are not built
 * again. Without `start`, as after a turn's changes, a stopped preview is only
 * built: running it costs memory nobody asked for. One that runs, or that
 * failed to open before, is checked either way.
 */
export async function checkPreview(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
  { start }: { start: boolean },
) {
  // One already starting may have read the files before the last change.
  await checks.get(id)?.promise;
  if (!start && (await buildStopped(host, id))) return;
  let state = host.state(id);
  if (
    state?.status === "ready" &&
    state.preview?.status === "ready" &&
    !checks.has(id)
  ) {
    // It opened once, but the changes may have ended it since. If so, it
    // counts as failed and is started again below.
    const running = state;
    track(checks, id, (signal) =>
      settlePreview(
        host,
        id,
        running,
        undefined,
        signal,
        host.previewWait.start,
      ),
    );
    await checks.get(id)?.promise;
    state = host.state(id);
  }
  if (state?.services.length) await host.waitForPreview(id);
  if (state?.definition.refresh) await host.refreshPreview(id);
}

/**
 * Proves for a delivery that the current files start: whatever ran before is
 * ended and the start command run again, because a server started from older
 * files may go on answering. Returns the application's own failure. Anything
 * else, a stop through `signal` too, is no result: it ends the build or start,
 * leaves the preview stopped and throws. The environment stays ready, because
 * waking it would run the same build again.
 */
export async function provePreview(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  // A start or check under way may have read older files.
  const ended = endStart(host, checks, id);
  let proof!: Promise<string | undefined>;
  track(checks, id, async (cancelled) => {
    const end = signal ? AbortSignal.any([signal, cancelled]) : cancelled;
    proof = ended.then(() => host.lock(id, () => proveLocked(host, id, end)));
    await proof;
  });
  return proof;
}

/**
 * Cancels a start or check under way, such as a visitor's, and ends its build:
 * that holds the session's lock and may never finish by itself. Fails if the
 * lock can't be freed. The caller tracks its own work in the same tick, so
 * nothing else starts meanwhile.
 */
async function endStart(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
) {
  const earlier = checks.get(id);
  cancelPreviewCheck(checks, id);
  // The caller takes the place first.
  await Promise.resolve();
  // One still waiting for the lock builds nothing once it is cancelled.
  if (!host.state(id)?.previewLaunching) return;
  if (earlier && !(await endOpening(host, id, earlier.promise)))
    ensure(
      !host.hasLock(id),
      "An earlier start of the preview could not be ended",
      503,
    );
}

/**
 * Runs a delivery's work that needs the session's lock; a stop through
 * `signal` also ends a start that holds it, which is then recorded as stopped.
 */
export async function endingStarts<T>(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
  signal: AbortSignal,
  work: Promise<T>,
): Promise<T> {
  const ended = aborted(signal).then(() => {
    const freed = endStart(host, checks, id);
    const recorded = freed.then(() =>
      host.lock(id, async () => {
        const state = host.state(id);
        if (!state?.previewLaunching || !state.preview) return;
        const stopped = host.save(id, {
          ...state,
          previewLaunching: undefined,
          preview: { ...state.preview, status: "stopped" },
        });
        await host.onPreviewChanged?.(id, stopped).catch(() => {});
      }),
    );
    // Takes the ended start's place until the stop is recorded: before that,
    // maintenance or a visitor would begin the same build again.
    track(checks, id, () => recorded);
    return recorded;
  });
  const result = await Promise.race([work, ended.then(() => work)]);
  if (signal.aborted) await ended;
  return result;
}

async function proveLocked(
  host: RuntimeHost,
  id: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  await endLeftTests(host, id);
  const state = host.state(id);
  ensure(
    state?.status === "ready",
    "The environment stopped before its preview was checked",
    409,
  );
  // Already stopped: only a start that was ended for this is left to record.
  if (!state.previewLaunching) signal.throwIfAborted();
  const { start, refresh, previewAlwaysOn } = state.definition;
  const starting = host.save(id, {
    ...state,
    preview: {
      status: "starting",
      attempt: state.preview?.attempt ?? randomUUID(),
    },
    // A worker that ends here leaves the start to the next one.
    previewLaunching: true,
  });
  // Visitors see it start instead of meeting a closed port.
  const told = host.onPreviewChanged?.(id, starting).catch(() => {});
  const opening = (async () => {
    await host.stopPreview(id);
    const tree = await host.workTree(id);
    signal.throwIfAborted();
    if (refresh && tree !== state.previewTree) await rebuild(host, id, refresh);
    signal.throwIfAborted();
    await host.startPreview(id, start);
    await host.awaitPreview(id, state.services, host.previewWait.start, signal);
    return tree;
  })();
  try {
    const opened = await Promise.race([
      opening.then((tree) => ({ tree })),
      aborted(signal),
    ]);
    ensure(opened && !signal.aborted, "The preview check was stopped");
    host.save(id, {
      ...starting,
      previewLaunching: undefined,
      previewTimeout: undefined,
      previewTree: opened.tree ?? state.previewTree,
      preview: { ...starting.preview!, status: "ready" },
    });
  } catch (failure) {
    if (signal.aborted || !(failure instanceof PreviewFailure)) {
      if (await endOpening(host, id, opening)) {
        const stopped = host.save(id, {
          ...starting,
          previewLaunching: undefined,
          preview: { ...starting.preview!, status: "stopped" },
        });
        await told;
        await host.onPreviewChanged?.(id, stopped).catch(() => {});
      } else {
        // If this fails too, the first cause is the one to report.
        await host.sleepLocked(id).catch(() => {});
        await opening.catch(() => {});
      }
      throw failure;
    }
    const error = redact(failure.message).slice(-5000);
    // One that never opened serves nobody, but may still hold memory.
    if (!previewAlwaysOn) await host.stopPreview(id).catch(() => {});
    host.save(id, {
      ...starting,
      previewLaunching: undefined,
      preview: { ...starting.preview!, status: "failed", error },
    });
    return error;
  } finally {
    // Not after the step's own report, which it would undo.
    await told;
  }
}

/** Ends an unfinished build or start; false if its processes may still run. */
async function endOpening(
  host: RuntimeHost,
  id: string,
  opening: Promise<unknown>,
) {
  let settled = false;
  const done = opening.then(
    () => (settled = true),
    () => (settled = true),
  );
  // Docker may still be about to run a command it was asked for, so it is
  // ended again until nothing is under way, and once after that.
  for (let attempt = 0; attempt < 5; attempt++) {
    const last = settled;
    try {
      await host.stopPreview(id);
    } catch {
      return false;
    }
    if (last) return true;
    await Promise.race([done, delay(1000)]);
  }
  return false;
}

/** Builds a stopped preview's changed files; false if it isn't stopped. */
async function buildStopped(host: RuntimeHost, id: string) {
  return host.lock(id, async () => {
    await endLeftTests(host, id);
    const state = host.state(id);
    if (state?.status !== "ready" || state.preview?.status !== "stopped")
      return false;
    const { refresh } = state.definition;
    const tree = refresh && (await host.workTree(id));
    if (!tree || tree === state.previewTree) return true;
    try {
      await rebuild(host, id, refresh);
    } catch (error) {
      host.save(id, {
        ...state,
        preview: {
          ...state.preview,
          status: "failed",
          error: redact(String(error)).slice(-5000),
        },
      });
      throw error;
    }
    host.save(id, { ...state, previewTree: tree });
    return true;
  });
}

/** Used only when a caller actually needs a ready preview: starts it too. */
export async function waitForPreview(
  host: RuntimeHost,
  checks: PreviewCheckMap,
  id: string,
) {
  await openPreview(host, checks, id, true);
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
    // Every process it starts inherits the mark, by which it is stopped.
    "import os,subprocess\nlog=open('/session-logs/preview.log','a')\np=subprocess.Popen(" +
    JSON.stringify(start) +
    ",shell=True,stdout=log,stderr=log,start_new_session=True,env={**os.environ,'WORKBENCH_PREVIEW':'1'})\nopen('/session-logs/preview.pid','w').write(str(p.pid))\ncode=p.wait()\nlog.write('\\nPreview process exited with code '+str(code)+'\\n');log.flush()";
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
    return timedOut ? new PreviewTimeout(message) : new PreviewFailure(message);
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
      if (running.code !== 0) {
        const exited = await failure(
          `Preview process exited before port ${service.port} opened.`,
        );
        throw running.stdout.includes(goneLine)
          ? exited
          : new Error(
              `${exited.message}\n${redact(running.stderr).trim().slice(-1000)}`.trim(),
            );
      }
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

// `running()` finds everything a command started: whatever carries a mark, the
// preview's process group in the pid file and all their descendants, so a service
// that made its own group or lost its parent is found too.
const findScript = (marks: string[]) => `import os,signal,time
try: root=${marks.includes(previewMark) ? "int(open('/session-logs/preview.pid').read())" : 0}
except (OSError,ValueError): root=0
known=set()
def running():
 procs={}
 for n in filter(str.isdigit,os.listdir('/proc')):
  try:
   s=open('/proc/'+n+'/stat').read(); f=s[s.rindex(')')+2:].split()
   if f[0] in 'ZX': continue
   try: marked=not {${marks.map((mark) => `b'${mark}=1'`).join()}}.isdisjoint(open('/proc/'+n+'/environ','rb').read().split(b'\\0'))
   except OSError: marked=False
   procs[int(n)]=(int(f[1]),int(f[2]),marked)
  except (OSError,ValueError): continue
 found={q for q,(_,g,m) in procs.items() if m or q in known or (root>1 and root in (q,g))}
 while True:
  more={q for q,(parent,_,_) in procs.items() if parent in found}-found
  if not more: break
  found|=more
 known.update(found)
 return found
`;
/** Ends them; exits 1 if any survives. */
const endScript = (marks: string[]) => `${findScript(marks)}
def end(sig,seconds):
 sent=set(); deadline=time.monotonic()+seconds
 while True:
  left=running()
  if not left: return True
  if time.monotonic()>deadline: return False
  for q in left-sent:
   try: os.kill(q,sig)
   except ProcessLookupError: pass
  sent|=left
  time.sleep(0.05)
exit(0 if end(signal.SIGTERM,10) or end(signal.SIGKILL,5) else 1)`;
/** Exits 1 if anything but the preview listens on its ports. */
const ownsPortsScript = (ports: number[]) => `${findScript([previewMark])}
listening=set()
for f in ('/proc/net/tcp','/proc/net/tcp6'):
 try: rows=open(f).read().splitlines()[1:]
 except OSError: continue
 for x in map(str.split,rows):
  if x[3]=='0A' and int(x[1].rsplit(':',1)[1],16) in ${JSON.stringify(ports)}: listening.add('socket:['+x[9]+']')
for q in running():
 d='/proc/%d/fd/'%q
 try: names=os.listdir(d)
 except OSError: continue
 for n in names:
  try: listening.discard(os.readlink(d+n))
  except OSError: pass
exit(1 if listening else 0)`;

const inRuntime = (host: RuntimeHost, id: string) => [
  "exec",
  host.name(id),
  "python3",
  "-c",
];
async function endAll(host: RuntimeHost, id: string, marks: string[]) {
  const ended = await host.run("docker", [
    ...inRuntime(host, id),
    endScript(marks),
  ]);
  ensure(
    ended.code === 0,
    `The earlier preview processes did not end. ${redact(ended.stderr).trim().slice(-1000)}`.trim(),
    503,
  );
}

/**
 * Ends what the start command started, and a build a stopped worker left, which
 * would race the next setup or start. Fails if any of it survives.
 */
export async function stopPreview(host: RuntimeHost, id: string) {
  await endAll(host, id, [previewMark, buildMark]);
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
    // Nothing serves the old files; its next start builds the current ones.
    if (!force && state.preview?.status === "stopped") return state;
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
      try {
        // If it fails, the preview still serves the previous build: the next
        // preparation must rebuild instead of reporting it ready.
        await rebuild(host, id, state.definition.refresh);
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
      ...(state.definition.refresh && {
        previewLaunching: undefined,
        preview: {
          status: state.services.length ? "ready" : "none",
          attempt: randomUUID(),
        },
      }),
    });
    // Saving an edit for a watcher does not prove its HTTP port has opened.
    resumePreviewCheck(host, checks, id);
    return updated;
  });
}
