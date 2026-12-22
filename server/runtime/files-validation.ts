// Session checkout file access (symlink-safe paths, descriptor-safe reads),
// definition inference, validation runs/keys, and O_NOFOLLOW log tails.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { relative, resolve, sep } from "node:path";
import { canonicalJson } from "../../contract/approvals.ts";
import { ensure } from "../../contract/errors.ts";
import { redact } from "../../contract/redact.ts";
import { idSchema, type EnvironmentDefinition } from "../../shared/types.ts";
import { sessionCode, sessionFile } from "../files.ts";
import { inferDefinition } from "../infer.ts";
import type { CodeQuery } from "../protocol.ts";
import { definitionSchema } from "../validation.ts";
import {
  hash,
  runtimeUser,
  type RuntimeHost,
  type ValidationOptions,
  type ValidationRun,
} from "./types.ts";

/** Why nothing starts in a container that may still run earlier tests. */
export const leftTests =
  "Earlier pre-merge tests may still run in this session's container; prepare the environment first";
/** Default bound on one run of a definition's test commands. */
const validationTimeout = 20 * 60_000;

export function infer(
  host: RuntimeHost,
  id: string,
  definition: EnvironmentDefinition,
) {
  // Repository files are untrusted: read only small regular files, never
  // through a link that could point outside the checkout.
  return inferDefinition(definition, (path) => {
    const file = resolve(host.repo(id), path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 1_000_000) return undefined;
    return readFileSync(file, "utf8");
  });
}

export function safePath(
  host: RuntimeHost,
  id: string,
  path: string,
  directory = false,
) {
  ensure(
    path.length <= 1000 &&
      !path.includes("\0") &&
      !path.startsWith("/") &&
      !path.split(/[\\/]/).some((p) => p === ".." || p === ".git"),
    "Invalid session path",
    403,
  );
  const root = realpathSync(host.repo(id));
  const target = resolve(root, path || ".");
  ensure(
    target === root || target.startsWith(root + sep),
    "Path escapes session",
    403,
  );
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    if (existsSync(current) || isLink(current)) {
      const st = lstatSync(current);
      ensure(
        !st.isSymbolicLink(),
        "Symbolic links are not writable session paths",
        403,
      );
      if (current !== target) ensure(st.isDirectory(), "Invalid path", 403);
    }
  }
  if (existsSync(target)) {
    const st = lstatSync(target);
    ensure(
      directory ? st.isDirectory() : st.isFile(),
      "Expected a regular session file",
      400,
    );
  }
  return target;
}

function isLink(path: string) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export async function files(
  host: RuntimeHost,
  id: string,
  includeIgnored = false,
) {
  if (!includeIgnored) {
    const paths = (
      await host.git(id, [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
      ])
    )
      .split("\0")
      .filter(Boolean);
    return [...new Set(paths)]
      .filter((path) => {
        try {
          const info = lstatSync(host.safePath(id, path));
          return info.isFile() && info.nlink === 1;
        } catch {
          return false;
        }
      })
      .sort()
      .slice(0, 3000);
  }
  const root = host.repo(id);
  const result: string[] = [];
  const visit = (path: string) => {
    if (result.length >= 3000) return;
    for (const e of readdirSync(path, { withFileTypes: true })) {
      if (
        [".git", "node_modules", ".cache", ".venv", "dist"].includes(e.name) ||
        e.isSymbolicLink()
      )
        continue;
      const full = resolve(path, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile())
        result.push(relative(root, full).split(sep).join("/"));
      if (result.length >= 3000) break;
    }
  };
  visit(root);
  return result.sort();
}

/** Windows has no openat, so its file helper runs in a Linux container. */
function fileHelper(host: RuntimeHost, id: string) {
  return process.platform === "win32"
    ? { image: host.config.image, user: runtimeUser, runtime: host.name(id) }
    : undefined;
}

export async function readFile(host: RuntimeHost, id: string, path: string) {
  idSchema.parse(id);
  return sessionFile(host.repo(id), path, undefined, fileHelper(host, id));
}

export async function writeFile(
  host: RuntimeHost,
  id: string,
  path: string,
  content: string,
  version: string,
) {
  return host.lock(id, async () =>
    sessionFile(
      host.repo(id),
      path,
      { content, version },
      fileHelper(host, id),
    ),
  );
}

export function codeFiles(
  host: RuntimeHost,
  id: string,
  query: CodeQuery,
  extra: {
    files?: string[];
    position?: { path?: string; line?: number };
  } = {},
) {
  return sessionCode(
    host.repo(id),
    { ...query, ...extra },
    fileHelper(host, id),
  );
}

/**
 * Runs the definition's test command the one way the workbench ever runs it:
 * in the session's runtime container, as its user, with its variables, in
 * /repo. Post-turn validation and definition proofs both call this, so they
 * cannot drift apart. A passing run is reused while the definition, the
 * code and the installed setup are unchanged.
 *
 * `run: "testBeforeMerge"` runs the pre-merge tests the same way, with a
 * result of their own: neither command's pass ever stands for the other's.
 * Their pass describes exactly the code they started on, so a run that
 * leaves other files behind fails, and with `revision` nothing runs unless
 * the checkout holds exactly that commit's files.
 */
export async function validate(
  host: RuntimeHost,
  id: string,
  { timeoutMs = validationTimeout, ...options }: ValidationOptions = {},
): Promise<ValidationRun> {
  // Preparation, configuration and checkpoints wait for a running test,
  // and it for them.
  return host.lock(id, () => runValidation(host, id, timeoutMs, options));
}

async function runValidation(
  host: RuntimeHost,
  id: string,
  timeoutMs: number,
  { run = "test", definition: expected, revision, signal }: ValidationOptions,
): Promise<ValidationRun> {
  const state = host.state(id);
  ensure(state, "Prepare the environment before validating it");
  ensure(!testsMayRun(host, id), leftTests, 409);
  if (
    expected &&
    canonicalJson(definitionSchema.parse(expected)) !==
      canonicalJson(state.definition)
  )
    return {
      status: "superseded",
      code: -1,
      output:
        "The session's environment definition changed before its test command ran; nothing was validated.",
      durationMs: 0,
    };
  const beforeMerge = run === "testBeforeMerge";
  const test = state.definition[run] ?? "";
  if (!test.trim())
    return { status: "skipped", code: 0, output: "", durationMs: 0 };
  if (revision) {
    const [tree, asked] = [
      await host.workTree(id),
      await host.gitResult(id, ["rev-parse", `${revision}^{tree}`]),
    ];
    if (!tree || asked.code !== 0 || asked.stdout.trim() !== tree)
      return {
        status: "superseded",
        code: -1,
        output: `The session's files are not those of ${revision}; nothing was tested.`,
        durationMs: 0,
      };
  }
  const key = await host.validationKey(id, state.definition, run);
  const file = resolve(
    host.directory(id),
    beforeMerge ? "validation-before-merge.json" : "validation.json",
  );
  try {
    const last = JSON.parse(readFileSync(file, "utf8"));
    if (key && last.key === key)
      return {
        status: "passed",
        code: 0,
        output: String(last.output ?? ""),
        durationMs: 0,
        cached: true,
      };
  } catch {
    /* A missing or unreadable cache entry triggers a fresh run. */
  }
  if (beforeMerge && signal?.aborted)
    return {
      status: "superseded",
      code: -1,
      output: "Stopped before the tests started.",
      durationMs: 0,
    };
  const started = Date.now();
  const seconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  // Pre-merge tests end with a line only they can print, so a failure of
  // `docker exec` itself is never taken for one of theirs.
  const ended = `workbench-ended-${randomUUID()}:`;
  if (beforeMerge) writeFileSync(runningFile(host, id), ended);
  // The bound applies inside the container, so a hanging test stops there
  // too. Images without timeout(1) still run the command unbounded inside.
  const running = host
    .run(
      "docker",
      [
        "exec",
        host.name(id),
        "sh",
        "-c",
        beforeMerge
          ? 't=; command -v timeout >/dev/null 2>&1 && t="timeout -k 10 $1"; $t sh -c "$2"; c=$?; printf "\\n%s%s\\n" "$3" "$c" >&2; exit "$c"'
          : 'command -v timeout >/dev/null 2>&1 && exec timeout -k 10 "$1" sh -c "$2"; exec sh -c "$2"',
        "validate",
        seconds,
        test,
        ...(beforeMerge ? [ended] : []),
      ],
      { timeout: timeoutMs + 30_000 },
    )
    .catch((error): RunResult => {
      if (!beforeMerge) throw error;
      return { code: 1, stdout: "", stderr: String(error) };
    });
  const r = await (beforeMerge && signal
    ? Promise.race([running, aborted(signal)])
    : running);
  const [stderr, line] = (r?.stderr ?? "").split(ended);
  let output = redact((r?.stdout ?? "") + "\n" + stderr).slice(-100_000);
  let { status, code } = endOfRun(r, {
    ...(beforeMerge && { line: line ?? "" }),
    late: Date.now() - started >= timeoutMs,
  });
  if (
    beforeMerge &&
    status === "passed" &&
    (await host.validationKey(id, state.definition, run)) !== key
  ) {
    status = "failed";
    output +=
      "\nThe command passed but left tracked or unignored files changed, so its result does not describe the code being delivered. Make it leave them unchanged, or have Git ignore what it writes.";
  }
  // A worker that took the session over answers for ending this run, and
  // what it reported meanwhile counts for nothing.
  const ours = !beforeMerge || runningOwner(host, id) === ended;
  if (ours) {
    mkdirSync(resolve(host.directory(id), "logs"), { recursive: true });
    writeFileSync(
      resolve(
        host.directory(id),
        "logs",
        beforeMerge ? "validation-before-merge.log" : "validation.log",
      ),
      `$ ${test}\n${output}\nExit code: ${code}${status === "timed_out" ? ` (timed out after ${seconds}s)` : ""}\n`,
    );
    if (status === "passed" && key)
      writeFileSync(
        file,
        JSON.stringify({ key, output: output.slice(-20_000) }),
        { mode: 0o600 },
      );
    else rmSync(file, { force: true });
  }
  if (beforeMerge) {
    // Only a pass leaves the containers running. Its record goes last, so a
    // worker that stops before this ends them.
    if (ours && status === "passed")
      rmSync(runningFile(host, id), { force: true });
    else if (ours) await host.sleepLocked(id);
    await running;
    ensure(r, "The pre-merge tests were stopped");
  }
  ensure(
    ours && status !== "none",
    `The pre-merge tests ended without a result (exit code ${code}): the container stopped${code === 137 ? ", ran out of memory" : ""} or Docker failed.\n${output.trim().slice(-2000)}`,
  );
  return { status, code, output, durationMs: Date.now() - started };
}

type RunResult = Awaited<ReturnType<RuntimeHost["run"]>>;

/**
 * How a run of a test command ended. This is the only place that reads exit
 * codes: whether the containers may keep running and what a delivery makes of
 * the run both follow from this status.
 *
 * Pre-merge tests pass `line`, what followed their own mark: they passed only
 * if they said so themselves and Docker agrees, and `none` is no result.
 */
function endOfRun(
  r: RunResult | undefined,
  { line, late }: { line?: string; late: boolean },
): {
  status: "passed" | "failed" | "timed_out" | "killed" | "none";
  code: number;
} {
  if (!r) return { status: "none", code: -1 };
  const said = line === undefined ? r.code : /^(\d+)\n/.exec(line)?.[1];
  const own = said === undefined ? undefined : Number(said);
  const code = own ?? r.code;
  // timeout(1) reports a command it had to kill as killed.
  if (r.timedOut || own === 124 || (own === 137 && late))
    return { status: "timed_out", code };
  if (own === undefined || own !== r.code) return { status: "none", code };
  if (own === 0) return { status: "passed", code };
  // Usually out of memory: that says nothing about the code.
  if (own === 137 && line !== undefined) return { status: "killed", code };
  return { status: "failed", code };
}

const aborted = (signal: AbortSignal) =>
  new Promise<undefined>((done) => {
    if (signal.aborted) done(undefined);
    signal.addEventListener("abort", () => done(undefined), { once: true });
  });

/**
 * Exists while pre-merge tests run, and after any run but a pass until its
 * containers are known to have ended. Its content names who answers for
 * that: the run itself, or whoever took over from a stopped worker.
 */
const runningFile = (host: Pick<RuntimeHost, "directory">, id: string) =>
  resolve(host.directory(id), "tests-running");
function runningOwner(host: RuntimeHost, id: string) {
  try {
    return readFileSync(runningFile(host, id), "utf8");
  } catch {
    return undefined;
  }
}
/** Whether pre-merge tests may still run in the session's containers. */
export const testsMayRun = (host: Pick<RuntimeHost, "directory">, id: string) =>
  existsSync(runningFile(host, id));

/**
 * Ends the pre-merge tests a stopped worker left behind, before anything else
 * runs in the session's containers. Ending `docker exec` leaves its command
 * running, and a process can leave its group, parent and environment behind
 * but never its container: so the environment goes to sleep, and the caller's
 * preparation wakes it. Called with the session's lock held.
 */
export async function endLeftTests(host: RuntimeHost, id: string) {
  if (!testsMayRun(host, id)) return;
  writeFileSync(runningFile(host, id), `ending ${randomUUID()}`);
  await host.sleepLocked(id);
}

/**
 * Part of going to sleep: fails unless the containers pre-merge tests may
 * still run in, the runtime and the engine they can start others in, have
 * ended. Without such tests it asks nothing.
 */
export async function confirmTestsEnded(host: RuntimeHost, id: string) {
  if (!testsMayRun(host, id)) return;
  for (const suffix of ["engine", "runtime"]) {
    const r = await host.run("docker", [
      "inspect",
      "--format",
      "{{.State.Running}}",
      host.name(id, suffix),
    ]);
    ensure(
      r.code ? /no such/i.test(r.stderr) : r.stdout.trim() === "false",
      `Could not confirm that the session's ${suffix} container stopped, so earlier pre-merge tests may still run in it. ${redact(r.stderr).trim().slice(-1000)}`.trim(),
      503,
    );
  }
  rmSync(runningFile(host, id), { force: true });
}

/** What a test run depends on: the definition, the code and installed setup. */
export async function validationKey(
  host: RuntimeHost,
  id: string,
  d: EnvironmentDefinition,
  run: ValidationOptions["run"] = "test",
) {
  try {
    const tree = await host.workTree(id);
    if (!tree) return;
    const done = resolve(host.directory(id), "setup.done");
    // Everything a test may depend on, including how the application
    // starts and rebuilds; only the idle timeout, testOnTurn and the other
    // test command cannot.
    const { idleMinutes: _, testOnTurn: __, ...rest } = d;
    const { test, testBeforeMerge, ...shared } = rest;
    const definition =
      run === "test" ? { ...shared, test } : { ...shared, testBeforeMerge };
    return hash(
      JSON.stringify({
        tree,
        setup: existsSync(done) ? readFileSync(done, "utf8") : "",
        generation: host.state(id)?.generation,
        definition: canonicalJson(definition),
      }),
    );
  } catch {
    return;
  }
}

export async function logs(host: RuntimeHost, id: string) {
  const dir = resolve(host.directory(id), "logs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(
      (p) => p.endsWith(".log") && !lstatSync(resolve(dir, p)).isSymbolicLink(),
    )
    .slice(0, 40)
    .flatMap((p) => {
      let fd: number | undefined;
      try {
        fd = openSync(
          resolve(dir, p),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) return [];
        const buffer = Buffer.alloc(Math.min(stat.size, 30_000));
        const length = readSync(
          fd,
          buffer,
          0,
          buffer.length,
          Math.max(0, stat.size - buffer.length),
        );
        return [
          {
            name: p,
            content: redact(buffer.subarray(0, length).toString("utf8")),
          },
        ];
      } catch {
        return [];
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    });
}
