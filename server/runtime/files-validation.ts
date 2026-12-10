// Session checkout file access (symlink-safe paths, descriptor-safe reads),
// definition inference, validation runs/keys, and O_NOFOLLOW log tails.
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
  type ValidationRun,
} from "./types.ts";

/** Default bound on one run of a definition's test command. */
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
 */
export async function validate(
  host: RuntimeHost,
  id: string,
  {
    timeoutMs = validationTimeout,
    definition,
  }: {
    timeoutMs?: number;
    /** The definition the result must belong to, checked under the lock. */
    definition?: EnvironmentDefinition;
  } = {},
): Promise<ValidationRun> {
  // Preparation, configuration and checkpoints wait for a running test,
  // and it for them.
  return host.lock(id, () => runValidation(host, id, timeoutMs, definition));
}

async function runValidation(
  host: RuntimeHost,
  id: string,
  timeoutMs: number,
  expected?: EnvironmentDefinition,
): Promise<ValidationRun> {
  const state = host.state(id);
  ensure(state, "Prepare the environment before validating it");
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
  const test = state.definition.test;
  if (!test.trim())
    return { status: "skipped", code: 0, output: "", durationMs: 0 };
  const key = await host.validationKey(id, state.definition);
  const file = resolve(host.directory(id), "validation.json");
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
  const started = Date.now();
  const seconds = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  // The bound applies inside the container, so a hanging test stops there
  // too. Images without timeout(1) still run the command unbounded inside.
  const r = await host.run(
    "docker",
    [
      "exec",
      host.name(id),
      "sh",
      "-c",
      'command -v timeout >/dev/null 2>&1 && exec timeout -k 10 "$1" sh -c "$2"; exec sh -c "$2"',
      "validate",
      seconds,
      test,
    ],
    { timeout: timeoutMs + 30_000 },
  );
  const output = redact(r.stdout + "\n" + r.stderr).slice(-100_000);
  const status =
    r.timedOut || r.code === 124
      ? "timed_out"
      : r.code === 0
        ? "passed"
        : "failed";
  mkdirSync(resolve(host.directory(id), "logs"), { recursive: true });
  writeFileSync(
    resolve(host.directory(id), "logs", "validation.log"),
    `$ ${test}\n${output}\nExit code: ${r.code}${status === "timed_out" ? ` (timed out after ${seconds}s)` : ""}\n`,
  );
  if (status === "passed" && key)
    writeFileSync(
      file,
      JSON.stringify({ key, output: output.slice(-20_000) }),
      { mode: 0o600 },
    );
  else rmSync(file, { force: true });
  return { status, code: r.code, output, durationMs: Date.now() - started };
}

/** What a test run depends on: the definition, the code and installed setup. */
export async function validationKey(
  host: RuntimeHost,
  id: string,
  d: EnvironmentDefinition,
) {
  try {
    const tree = await host.workTree(id);
    if (!tree) return;
    const done = resolve(host.directory(id), "setup.done");
    // Everything a test may depend on, including how the application
    // starts and rebuilds; only the idle timeout and testOnTurn cannot.
    const { idleMinutes: _, testOnTurn: __, ...definition } = d;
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
