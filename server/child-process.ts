import type { ChildProcess } from "node:child_process";

export const running = (child?: ChildProcess): child is ChildProcess =>
  !!child && child.exitCode === null && child.signalCode === null;
export const waitExit = (child?: ChildProcess) =>
  new Promise<void>((done) => {
    if (!running(child)) done();
    else {
      const finish = () => {
        child.removeListener("exit", finish);
        child.removeListener("close", finish);
        child.removeListener("error", failed);
        done();
      };
      const failed = () => {
        if (!child.pid) finish();
      };
      child.once("exit", finish);
      child.once("close", finish);
      child.once("error", failed);
    }
  });
// Services are detached on POSIX. Kill their process group on escalation so
// a stuck Docker client or inherited pipe cannot outlive the launcher. Docker
// runtime containers are managed separately and are deliberately left running.
export function killChild(child: ChildProcess, signal: NodeJS.Signals) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Non-detached children have no group of their own.
    }
  }
  child.kill(signal);
}
/** How long the launcher lets a service stop before forcing it. */
export const serviceStopGraceMs = 60_000;
/**
 * The worker's own shutdown deadline. It ends before the launcher's grace, so
 * the worker reports the phase that stalled instead of being killed silently.
 */
export const workerShutdownDeadlineMs = 55_000;
// Signals cannot request a graceful exit on Windows, so ask over IPC.
export async function stopChild(
  child?: ChildProcess,
  { graceMs = serviceStopGraceMs, onForce = () => {} } = {},
) {
  if (!running(child)) {
    if (child) killChild(child, "SIGKILL");
    return false;
  }
  // Subscribe before requesting exit, including IPC disconnect/spawn races.
  const exited = waitExit(child);
  let forced = false;
  const force = setTimeout(() => {
    forced = true;
    onForce();
    killChild(child, "SIGKILL");
  }, graceMs);
  try {
    if (child.connected)
      child.send("stop", (error) => {
        if (error && running(child)) child.kill("SIGTERM");
      });
    else child.kill("SIGTERM");
    await exited;
    return forced;
  } finally {
    clearTimeout(force);
    // A deadline in the worker can exit its parent before a stuck client does.
    // Reap any remaining descendants in this service's own process group.
    if (!running(child)) killChild(child, "SIGKILL");
  }
}
// An agent turn is never interrupted: the worker claims nothing new and exits
// once idle.
export async function drainChild(child?: ChildProcess) {
  if (!running(child)) return;
  const exited = waitExit(child);
  if (child.connected) child.send("drain", () => {});
  else child.kill("SIGTERM");
  await exited;
}
