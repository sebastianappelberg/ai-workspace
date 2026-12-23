// A worker that dies mid-update. As a child process it follows main with a
// real Runtime and SIGKILLs itself right after one Git step, the way a crash
// or a host restart cuts an update short: nothing after that step runs, not
// even a `finally`. Tests then recover with a fresh Runtime on the same root.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Runtime } from "../server/runtime.ts";
import { followMain, type FollowTarget } from "../server/follow-main.ts";
import { sourceFor } from "./source-fixture.ts";

export type CrashPoint = "merge" | "replay";
// Windows does not report a child's self-termination as a POSIX signal.
const crashExit = 137;
const after: Record<CrashPoint, (args: string[]) => boolean> = {
  // The no-commit merge wrote its conflicts; setup isn't marked stale yet.
  merge: (args) => args.includes("merge") && args.includes("--no-commit"),
  // A rewritten-main replay reset the checkout to the new main; the
  // session's own changes aren't reapplied and its base isn't saved.
  replay: (args) => args[0] === "reset" && args[1] === "--hard",
};
export interface Crash {
  config: ConstructorParameters<typeof Runtime>[0];
  target: FollowTarget;
  at: CrashPoint;
}

/** Runs the update in a child that kills itself at `at`; checks that it died at the requested step. */
export async function crashDuringUpdate(crash: Crash) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", import.meta.filename],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WORKBENCH_UPDATE_CRASH: JSON.stringify(crash) },
    },
  );
  let output = "";
  child.stdout!.on("data", (b) => (output += b));
  child.stderr!.on("data", (b) => (output += b));
  const [code, signal] = await new Promise<
    [number | null, NodeJS.Signals | null]
  >((done) => child.on("exit", (c, s) => done([c, s])));
  if (process.platform === "win32") assert.equal(code, crashExit, output);
  else assert.equal(signal, "SIGKILL", output);
}

if (
  process.argv[1] === import.meta.filename &&
  process.env.WORKBENCH_UPDATE_CRASH
) {
  const crash: Crash = JSON.parse(process.env.WORKBENCH_UPDATE_CRASH);
  const original = Runtime.prototype.gitResult;
  Runtime.prototype.gitResult = async function (
    this: Runtime,
    id: string,
    args: string[],
    input?: string,
  ) {
    const result = await original.call(this, id, args, input);
    if (after[crash.at](args)) {
      if (process.platform === "win32") process.exit(crashExit);
      process.kill(process.pid, "SIGKILL");
    }
    return result;
  };
  const runtime = new Runtime(crash.config);
  await followMain(
    runtime,
    crash.target,
    sourceFor(runtime, crash.target.project, crash.target.session.sourceId),
    { point: "turn" },
  );
  // Reaching here means the crash point never came.
  console.error(`The update finished without reaching ${crash.at}`);
  process.exit(3);
}
