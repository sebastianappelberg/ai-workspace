import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  rmSync,
  existsSync,
  chmodSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Runtime,
  defaultEngineImage,
  hash,
  projectTmpfs,
} from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { parseProvider, reviewVerdict } from "../server/providers.ts";
import { defaultDefinition } from "../shared/types.ts";
import { definitionSchema } from "../server/validation.ts";
import { previewOwnerToken } from "../server/auth.ts";

// Setup orchestration uses a file-service double, just as it uses fake Docker.
// The real openat helper and its security boundary run in test:containers.
function mockSetupInputs(t: TestContext, runtime: Runtime) {
  t.mock.method(runtime, "read", async (id: string, path: string) => {
    const file = resolve(runtime.repo(id), path);
    if (lstatSync(file).isSymbolicLink())
      throw new Error("Unsafe fixture input");
    const bytes = readFileSync(file);
    return { path, content: bytes.toString("utf8"), version: hash(bytes) };
  });
}

test("checkpoints restore code without resetting backing database state", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-checkpoints-"));
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "test" }),
      project = { repositories: [] } as any;
    const base = await r.initialize("session", project);
    r.save("session", {
      definition: defaultDefinition(),
      baseRevision: base,
      revision: base,
      branch: "workbench/session",
      generation: 3,
      status: "ready",
      services: [],
    });
    const before = await r.checkpoint("session", "Before editing");
    writeFileSync(resolve(r.repo("session"), "added.txt"), "new code");
    const after = await r.checkpoint("session", "After editing");
    assert.notEqual(after.revision, before.revision);
    await r.restore("session", before.revision);
    assert.equal((await r.files("session")).includes("added.txt"), false);
    assert.equal(r.state("session")?.generation, 3);
    assert.equal(r.state("session")?.definition.services.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("scratch checkout initialization resumes after interruption without losing files", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-init-retry-"));
  try {
    for (const step of ["init", "add", "commit", "checkout"]) {
      let interrupted = false;
      const r = new Runtime(
        { root, repositoryRoot: root, image: "test" },
        async (cmd, args, options) => {
          if (cmd === "git" && args.includes(step) && !interrupted) {
            interrupted = true;
            if (step === "init") await command(cmd, args, options);
            throw new Error("Worker stopped during initialization");
          }
          return command(cmd, args, options);
        },
      );
      const project = { repositories: [] } as any;
      await assert.rejects(r.initialize(step, project), /Worker stopped/);
      writeFileSync(resolve(r.repo(step), "notes.txt"), "keep this\n");
      const revision = await r.initialize(step, project);
      assert.match(revision, /^[a-f0-9]{40}$/);
      assert.equal(
        await r.git(step, ["branch", "--show-current"]),
        `workbench/${step}`,
      );
      assert.equal(
        readFileSync(resolve(r.repo(step), "notes.txt"), "utf8"),
        "keep this\n",
      );
      writeFileSync(resolve(r.repo(step), "README.md"), "owner edits\n");
      assert.equal(await r.initialize(step, project), revision);
      assert.equal(
        readFileSync(resolve(r.repo(step), "README.md"), "utf8"),
        "owner edits\n",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("manual control prepares missing runtimes and preserves a running failed setup for repairs", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-manual-"));
  try {
    let alive = false;
    const r = new Runtime(
      { root, repositoryRoot: root, image: "test" },
      async () => ({
        code: alive ? 0 : 1,
        stdout: alive ? "true" : "",
        stderr: "",
      }),
    );
    mkdirSync(r.directory("session"), { recursive: true });
    const state = r.save("session", {
      definition: defaultDefinition(),
      baseRevision: "base",
      revision: "base",
      branch: "workbench/session",
      services: [],
      generation: 0,
      status: "sleeping",
    });
    const target = {
      session: { id: "session" },
      environment: { error: "Setup failed; sign in from the terminal" },
      project: {},
    } as any;
    const prepare = t.mock.method(r, "prepareChecked", async () => ({ state }));
    await r.prepareManual(target);
    assert.equal(prepare.mock.callCount(), 1);
    assert.deepEqual(prepare.mock.calls[0].arguments[3], {
      deferPreview: true,
    });
    alive = true;
    state.status = "failed";
    r.save("session", state);
    const result = await r.prepareManual(target);
    assert.equal(prepare.mock.callCount(), 1);
    assert.equal(result.state.status, "failed");
    assert.equal(result.error, target.environment.error);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("repository checkout runs host git without needing sh on PATH", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-clone-"));
  const path = process.env.PATH;
  try {
    const source = resolve(root, "source");
    const r = new Runtime({ root, repositoryRoot: root, image: "test" });
    mkdirSync(source);
    writeFileSync(resolve(source, "hello.txt"), "from source\n");
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["add", "hello.txt"],
      ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
    ])
      assert.equal((await r.run("git", args, { cwd: source })).code, 0);
    // Git for Windows launched from PowerShell or cmd exposes git.exe but no sh.
    if (process.platform === "win32")
      process.env.PATH = path
        ?.split(";")
        .filter((dir) => dir && !existsSync(resolve(dir, "sh.exe")))
        .join(";");
    const project = {
      repositories: [
        { id: "repo", name: "source", remote: pathToFileURL(source).href },
      ],
    } as any;
    await r.initialize("session", project, "repo", "token");
    assert.equal(
      readFileSync(resolve(r.repo("session"), "hello.txt"), "utf8"),
      "from source\n",
    );
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  }
});
test("environment failures after checkout are reported, while a failed checkout still stops the turn", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-prepare-"));
  try {
    const r = new Runtime(
      { root, repositoryRoot: root, image: "test" },
      async (cmd, args, options) =>
        cmd === "docker"
          ? { code: 1, stdout: "", stderr: "preview container failed" }
          : command(cmd, args, options),
    );
    const target = (id: string, repositories: any[] = []) => ({
      session: { id, repositoryId: "repo" } as any,
      environment: {
        definition: defaultDefinition(),
        branch: `workbench/${id}`,
      } as any,
      project: { repositories } as any,
    });
    const reported = await r.prepareChecked(target("session"));
    assert.equal(reported.state.status, "failed");
    assert.equal(r.state("session")?.status, "failed");
    assert.ok(reported.state.baseRevision);
    assert.match(reported.error!, /preview container failed/);
    await assert.rejects(
      r.prepareChecked(
        target("missing", [
          {
            id: "repo",
            name: "missing",
            remote: pathToFileURL(resolve(root, "missing")).href,
          },
        ]),
      ),
    );
    assert.equal(r.state("missing"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
for (const start of ["preview", ""]) {
  test(`refresh-only configuration changes must prepare successfully ${start ? "with" : "without"} a preview`, async () => {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-refresh-config-"));
    try {
      const scripts: string[] = [];
      const r = new Runtime(
        { root, repositoryRoot: root, image: "test" },
        async (cmd, args) => {
          if (cmd === "docker" && args[0] === "exec" && args[2] === "sh") {
            scripts.push(args[4]);
            if (args[4] === "exit 1")
              return { code: 1, stdout: "", stderr: "invalid refresh command" };
          }
          return {
            code: 0,
            stdout: cmd === "git" ? "tree" : "true",
            stderr: "",
          };
        },
      );
      const definition = {
        ...defaultDefinition(),
        start,
        refresh: "build",
        ports: [],
      };
      mkdirSync(r.repo("session"), { recursive: true });
      writeFileSync(resolve(r.directory("session"), "setup.done"), "done");
      r.save("session", {
        definition,
        baseRevision: "base",
        revision: "base",
        branch: "workbench/session",
        services: [],
        generation: 3,
        status: "ready",
      });
      const target = {
        session: { id: "session" } as any,
        environment: { definition, branch: "workbench/session" } as any,
        project: { repositories: [] } as any,
      };
      await r.configure("session", definition);
      assert.equal((await r.prepareChecked(target)).state.status, "ready");
      assert.deepEqual(scripts, []);
      await r.configure("session", { ...definition, refresh: "exit 1" });
      assert.equal(r.state("session")?.status, "sleeping");
      const failed = await r.prepareChecked(target);
      assert.deepEqual(scripts, ["exit 1"]);
      assert.equal(failed.state.status, "failed");
      assert.equal(r.state("session")?.status, "failed");
      assert.match(
        failed.error!,
        /Preview rebuild failed:[\s\S]*invalid refresh command/,
      );
      await r.configure("session", { ...definition, refresh: "fixed build" });
      const recovered = await r.prepareChecked(target);
      assert.equal(recovered.error, undefined);
      assert.equal(recovered.state.status, "ready");
      assert.deepEqual(scripts, ["exit 1", "fixed build"]);
      assert.equal(recovered.state.generation, 3);
      assert.ok(existsSync(resolve(r.directory("session"), "setup.done")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const failure of ["network inspect", "network create", "ready inspect"]) {
  test(`${failure} failure persists failed status and preserves the causal error`, async () => {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-network-failure-"));
    try {
      const cause = `Docker ${failure} unavailable`;
      const r = new Runtime(
        { root, repositoryRoot: root, image: "test" },
        async (cmd, args, options) => {
          if (cmd !== "docker") return command(cmd, args, options);
          if (failure === "ready inspect" || failure === "network inspect")
            throw new Error(cause);
          return {
            code: 1,
            stdout: "",
            stderr: args[1] === "create" ? cause : "network missing",
          };
        },
      );
      const definition = defaultDefinition();
      const base = await r.initialize("session", { repositories: [] } as any);
      mkdirSync(r.repo("session"), { recursive: true });
      r.save("session", {
        definition,
        baseRevision: base,
        revision: base,
        branch: "workbench/session",
        services: [],
        generation: 0,
        status: failure === "ready inspect" ? "ready" : "sleeping",
      });
      const target = {
        session: { id: "session" } as any,
        environment: { definition, branch: "workbench/session" } as any,
        project: { repositories: [] } as any,
      };
      if (failure !== "ready inspect") {
        await assert.rejects(
          r.prepare(target.session, target.environment, target.project),
          { message: cause },
        );
        assert.equal(r.state("session")?.status, "failed");
      }
      const result = await r.prepareChecked(target);
      assert.equal(result.state.status, "failed");
      assert.equal(r.state("session")?.status, "failed");
      assert.equal(result.error, `Error: ${cause}`);
      assert.equal(result.state.baseRevision, base);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("provider adapters preserve continuation and fail closed on absent review verdicts or limits", () => {
  const codex = parseProvider(
    "codex",
    '{"type":"thread.started","thread_id":"native"}\n{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}',
  );
  assert.equal(codex.nativeId, "native");
  assert.equal(codex.failed, false);
  const limit = parseProvider(
    "claude",
    '{"type":"result","is_error":true,"result":"Usage limit reached"}',
  );
  assert.equal(limit.limited, true);
  assert.equal(reviewVerdict("Looks fine"), undefined);
  assert.equal(reviewVerdict('{"passed":true,"findings":["Bug"]}'), undefined);
  assert.equal(reviewVerdict('{"passed":false,"findings":[]}'), undefined);
  assert.equal(
    reviewVerdict('{"passed":true,"findings":[],"notes":123}'),
    undefined,
  );
  assert.deepEqual(
    reviewVerdict(
      '{"passed":true,"findings":[],"notes":["Tests passed","Optional owner decision"]}',
    ),
    {
      passed: true,
      findings: [],
      notes: ["Tests passed", "Optional owner decision"],
    },
  );
});
test("independent review uses an immutable snapshot when the live application changes files", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-review-"));
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "fixture" }),
      base = await r.initialize("session", { repositories: [] } as any);
    r.save("session", {
      definition: defaultDefinition(),
      baseRevision: base,
      revision: base,
      branch: "workbench/session",
      generation: 0,
      status: "ready",
      services: [],
    });
    writeFileSync(resolve(r.repo("session"), "code.ts"), "const result = 1;");
    const cp = await r.checkpoint("session", "Review revision");
    const snapshot = await r.reviewSnapshot(
      "session",
      resolve(root, "review"),
      cp.revision,
    );
    writeFileSync(resolve(r.repo("session"), "code.ts"), "const result = 2;");
    assert.equal(
      (await import("node:fs")).readFileSync(
        resolve(snapshot.repo, "code.ts"),
        "utf8",
      ),
      "const result = 1;",
    );
    assert.equal(await r.revision("session"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source listing respects Git ignores, retains untracked source and tracked ignored files, and never follows links", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-source-list-"));
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "fixture" });
    await r.initialize("session", { repositories: [] } as any);
    writeFileSync(resolve(r.repo("session"), ".gitignore"), "tmp/\n");
    mkdirSync(resolve(r.repo("session"), "tmp"));
    writeFileSync(resolve(r.repo("session"), "tmp", "cache"), "noise");
    writeFileSync(
      resolve(r.repo("session"), "tmp", "tracked.txt"),
      "intentional source",
    );
    writeFileSync(resolve(r.repo("session"), "feature.ts"), "source");
    symlinkSync("/etc/passwd", resolve(r.repo("session"), "escape"));
    await r.git("session", ["add", "-f", "tmp/tracked.txt"]);
    const files = await r.files("session");
    assert.ok(files.includes("feature.ts"));
    assert.ok(files.includes("tmp/tracked.txt"));
    assert.ok(!files.includes("tmp/cache"));
    assert.ok(!files.includes("escape"));
    assert.ok((await r.files("session", true)).includes("tmp/cache"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("unchanged checkpoints retain the revision while real edits get descriptive commits", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-commit-subject-"));
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "fixture" });
    const base = await r.initialize("session", { repositories: [] } as any);
    r.save("session", {
      definition: defaultDefinition(),
      baseRevision: base,
      revision: base,
      branch: "session",
      status: "ready",
      services: [],
      generation: 0,
    });
    assert.equal((await r.checkpoint("session", "Before turn")).revision, base);
    writeFileSync(
      resolve(r.repo("session"), "label.html"),
      "<span>Online</span>",
    );
    const after = await r.checkpoint(
      "session",
      "After changes",
      "Rename online filter label",
    );
    assert.notEqual(after.revision, base);
    assert.equal(
      await r.git("session", ["log", "-1", "--format=%s"]),
      "Rename online filter label",
    );
    assert.equal(
      (await r.checkpoint("session", "Before review")).revision,
      after.revision,
    );
    assert.equal(await r.git("session", ["rev-list", "--count", "HEAD"]), "2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("checkpoints on Windows hosts keep executable modes the filesystem cannot show", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-file-mode-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "fixture" });
    const base = await r.initialize("session", { repositories: [] } as any);
    r.save("session", {
      definition: defaultDefinition(),
      baseRevision: base,
      revision: base,
      branch: "session",
      status: "ready",
      services: [],
      generation: 0,
    });
    const script = resolve(r.repo("session"), "deploy.sh");
    writeFileSync(script, "#!/bin/sh\n");
    chmodSync(script, 0o755);
    // Record the executable mode in Git itself; a Windows filesystem cannot.
    await r.git("session", ["add", "deploy.sh"]);
    await r.git("session", ["update-index", "--chmod=+x", "deploy.sh"]);
    await r.checkpoint("session", "Add script");
    const mode = async () =>
      (await r.git("session", ["ls-tree", "HEAD", "deploy.sh"])).split(" ")[0];
    assert.equal(await mode(), "100755");
    // A Windows checkout reports every file without an executable bit.
    chmodSync(script, 0o644);
    Object.defineProperty(process, "platform", { value: "win32" });
    writeFileSync(resolve(r.repo("session"), "notes.md"), "Edited\n");
    await r.checkpoint("session", "After changes", "Edit notes");
    assert.equal(await mode(), "100755");
  } finally {
    Object.defineProperty(process, "platform", platform);
    rmSync(root, { recursive: true, force: true });
  }
});
test("Git inside runtimes on Windows hosts ignores executable bits, including existing sessions", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-file-mode-config-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { value: "linux" });
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      fakeDocker().run,
    );
    const definition = { ...defaultDefinition(), ports: [] };
    const fileMode = async () =>
      (
        await r.gitResult("s", ["config", "--local", "core.fileMode"])
      ).stdout.trim();
    await r.initialize("s", { repositories: [] } as any);
    const unset = await r.gitResult("s", [
      "config",
      "--unset",
      "core.fileMode",
    ]);
    assert.ok([0, 5].includes(unset.code), unset.stderr);
    await r.prepareChecked(fixtureSession("s", definition));
    assert.equal(await fileMode(), "");
    // A session created before the setting gets it on its next preparation.
    r.save("s", { ...r.state("s")!, status: "sleeping" });
    Object.defineProperty(process, "platform", { value: "win32" });
    await r.prepareChecked(fixtureSession("s", definition));
    assert.equal(await fileMode(), "false");
  } finally {
    Object.defineProperty(process, "platform", platform);
    rmSync(root, { recursive: true, force: true });
  }
});
test("a retried review snapshot follows newer revisions without stale files", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-review-retry-"));
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "fixture" }),
      base = await r.initialize("session", { repositories: [] } as any);
    r.save("session", {
      definition: defaultDefinition(),
      baseRevision: base,
      revision: base,
      branch: "workbench/session",
      generation: 0,
      status: "ready",
      services: [],
    });
    const dir = resolve(root, "review");
    writeFileSync(resolve(r.repo("session"), "old.ts"), "export {};");
    const first = await r.checkpoint("session", "First review");
    await r.reviewSnapshot("session", dir, first.revision);
    rmSync(resolve(r.repo("session"), "old.ts"));
    writeFileSync(resolve(r.repo("session"), "new.ts"), "export {};");
    const second = await r.checkpoint("session", "Manual edits");
    assert.notEqual(second.revision, first.revision);
    const snapshot = await r.reviewSnapshot("session", dir, second.revision);
    const fs = await import("node:fs");
    assert.ok(fs.existsSync(resolve(snapshot.repo, "new.ts")));
    assert.ok(!fs.existsSync(resolve(snapshot.repo, "old.ts")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("checkpoints are labelled by the commit they create, or by the moment when nothing changed", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-labels-"));
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "test" });
    const base = await r.initialize("session", { repositories: [] } as any);
    r.save("session", {
      definition: defaultDefinition(),
      baseRevision: base,
      revision: base,
      branch: "workbench/session",
      generation: 0,
      status: "ready",
      services: [],
    });
    const start = await r.checkpoint("session", "Session start", "Unused");
    assert.deepEqual(start, { revision: base, label: "Session start" });
    writeFileSync(resolve(r.repo("session"), "a.txt"), "a");
    const named = await r.checkpoint("session", "After changes", "Add a\nfile");
    assert.equal(named.label, "Add a file");
    writeFileSync(resolve(r.repo("session"), "b.txt"), "b");
    const manual = await r.checkpoint("session", "Before turn");
    assert.equal(manual.label, "Update b.txt");
    assert.equal(
      (
        await r.run("git", [
          "--git-dir",
          resolve(r.directory("session"), "git"),
          "log",
          "-1",
          "--format=%s",
        ])
      ).stdout.trim(),
      "Update b.txt",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
// Records Docker calls and keeps just enough container and volume state.
function fakeDocker() {
  const calls: string[][] = [],
    containers = new Set<string>(),
    stopped = new Set<string>(),
    volumes = new Set<string>();
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const missing = { code: 1, stdout: "", stderr: "No such object" };
  const run: typeof command = async (cmd, args, options) => {
    if (cmd !== "docker") return command(cmd, args, options);
    calls.push(args);
    const last = args.at(-1)!;
    if (args[0] === "volume" && args[1] === "inspect")
      return volumes.has(last) ? ok() : missing;
    if (args[0] === "volume" && args[1] === "create") volumes.add(last);
    if (args[0] === "volume" && args[1] === "rm") volumes.delete(last);
    if (args[0] === "volume" && args[1] === "ls")
      return ok([...volumes].join("\n"));
    if (args[0] === "inspect")
      return containers.has(last)
        ? ok(
            args.some((a) => a.includes(".IPAddress"))
              ? "172.24.0.2"
              : String(!stopped.has(last)),
          )
        : missing;
    if (args[0] === "run" && args.includes("-d"))
      containers.add(args[args.indexOf("--name") + 1]);
    if (args[0] === "stop") stopped.add(last);
    if (args[0] === "start") stopped.delete(last);
    if (args[0] === "rm") containers.delete(last);
    if (args[0] === "image") return ok("PATH=/usr/local/bin:/usr/bin:/bin\n");
    return ok("true");
  };
  const started = (name: string) =>
    calls.find((a) => a[0] === "run" && a[a.indexOf("--name") + 1] === name);
  return { calls, containers, volumes, run, started };
}
function fixtureSession(id: string, definition: any, project: any = {}) {
  return {
    session: { id } as any,
    environment: { definition, branch: `workbench/${id}` } as any,
    project: { id: "project-1", repositories: [], ...project } as any,
  };
}

test("backing services may recover from an early unhealthy check, but exited services fail with their causal logs", async () => {
  for (const exited of [false, true]) {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-service-start-"));
    const docker = fakeDocker();
    let checks = 0;
    const runner: typeof command = async (exe, args, options) => {
      if (args.includes("{{.State.Health.Status}}"))
        return {
          code: 0,
          stdout: ++checks < 3 || exited ? "unhealthy" : "healthy",
          stderr: "",
        };
      if (
        args.includes("{{.State.Running}}") &&
        args.at(-1) === "workbench-s-db"
      )
        return { code: 0, stdout: exited ? "false" : "true", stderr: "" };
      if (args[0] === "logs")
        return {
          code: 0,
          stdout: "database initialization failed",
          stderr: "",
        };
      return docker.run(exe, args, options);
    };
    try {
      const runtime = new Runtime(
        { root, repositoryRoot: root, image: "fixture" },
        runner,
      );
      runtime.serviceWait = { timeoutMs: 1000, pollMs: 1 };
      const definition = {
        ...defaultDefinition(),
        ports: [],
        services: [
          {
            name: "db",
            image: "postgres",
            environment: {},
            health: ["pg_isready"],
          },
        ],
      };
      const result = await runtime.prepareChecked(
        fixtureSession("s", definition),
      );
      if (exited) assert.match(result.error!, /database initialization failed/);
      else {
        assert.equal(result.error, undefined);
        assert.equal(checks, 3);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
test("new sessions clone a shared mirror and fetch only upstream changes", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-mirror-"));
  try {
    const calls: string[][] = [];
    const r = new Runtime(
      { root, repositoryRoot: root, image: "test" },
      async (cmd, args, options) => {
        if (cmd === "git") calls.push(args);
        return command(cmd, args, options);
      },
    );
    const source = resolve(root, "source");
    mkdirSync(source);
    const commit = async (file: string) => {
      writeFileSync(resolve(source, file), file);
      for (const args of [
        ["add", file],
        ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file],
      ])
        assert.equal((await command("git", args, { cwd: source })).code, 0);
    };
    assert.equal(
      (await command("git", ["init", "-q", "-b", "main"], { cwd: source }))
        .code,
      0,
    );
    await commit("first.txt");
    const remote = pathToFileURL(source).href;
    const project = {
      repositories: [{ id: "repo", name: "s", remote }],
    } as any;
    await r.initialize("first", project, "repo", "token");
    await commit("second.txt");
    await r.initialize("second", project, "repo", "token");
    assert.equal(
      calls.filter((a) => a.includes("clone") && a.includes(remote)).length,
      1,
    );
    assert.ok(calls.some((a) => a.includes("fetch") && a.includes(remote)));
    assert.equal(
      calls.filter(
        (a) =>
          a.includes("clone") &&
          a.includes(r.mirror(remote)) &&
          !a.includes(remote),
      ).length,
      2,
    );
    assert.ok(existsSync(resolve(r.repo("second"), "second.txt")));
    assert.ok(!existsSync(resolve(r.repo("first"), "second.txt")));
    // A mirror whose clone never completed is replaced, not trusted.
    rmSync(resolve(r.mirror(remote), "workbench-complete"));
    await r.initialize("third", project, "repo", "token");
    assert.equal(
      calls.filter((a) => a.includes("clone") && a.includes(remote)).length,
      2,
    );
    assert.ok(existsSync(resolve(r.repo("third"), "second.txt")));
    // The session's own Git configuration never points at the mirror.
    assert.ok(
      readFileSync(
        resolve(r.directory("second"), "git", "config"),
        "utf8",
      ).includes(`url = ${remote}`),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("preview addresses use the stable door port instead of Docker's published port", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-door-address-"));
  const server = createServer((_request, response) => response.end("ready"));
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const docker = fakeDocker();
    const r = new Runtime(
      {
        root,
        repositoryRoot: root,
        image: "agent",
        previewPorts: [42100, 42199],
      },
      (cmd, args, options) =>
        cmd === "docker" && args[0] === "port"
          ? Promise.resolve({ code: 0, stdout: target.slice(7), stderr: "" })
          : docker.run(cmd, args, options),
    );
    const definition = {
      ...defaultDefinition(),
      ports: [5173],
      start: "preview",
    };
    const prepared = await r.prepareChecked(fixtureSession("door", definition));
    assert.equal(prepared.error, undefined);
    const state = r.state("door")!;
    const port = state.publicPorts![5173];
    assert.deepEqual(state.services, [
      { port: 5173, target, url: `http://s-door.localhost:${port}` },
    ]);
    assert.notEqual(new URL(target).port, String(port));
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
});
test("runtimes get project caches, stable preview ports, data volumes and a one-time seed", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-prepare-args-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      {
        root,
        repositoryRoot: root,
        image: "agent",
        previewPorts: [42100, 42199],
        workerToken: "worker-test-secret",
      },
      docker.run,
    );
    const definition = {
      ...defaultDefinition(),
      ports: [5173],
      volumes: [{ name: "home", mount: "/data" }],
      seed: "node seed.js",
    };
    const first = await r.prepareChecked(fixtureSession("one", definition));
    assert.equal(first.error, undefined);
    const run = docker.started("workbench-one-runtime")!.join(" ");
    const port = r.state("one")!.publicPorts![5173];
    assert.ok(port >= 42100 && port <= 42199);
    // The workbench's door holds the session's address; Docker picks the
    // loopback port it forwards to.
    assert.ok(run.includes("-p 127.0.0.1::5173"));
    assert.ok(
      run.includes(
        `WORKBENCH_OWNER_TOKEN=${previewOwnerToken("worker-test-secret", "one")}`,
      ),
    );
    assert.ok(
      run.includes(`WORKBENCH_PUBLIC_URL_5173=http://s-one.localhost:${port}`),
    );
    assert.ok(
      run.includes(
        "type=volume,src=workbench-cache-project-1-npm,dst=/var/cache/workbench/npm -e npm_config_cache=/var/cache/workbench/npm",
      ),
    );
    assert.ok(
      run.includes(
        "PLAYWRIGHT_BROWSERS_PATH=/var/cache/workbench/ms-playwright",
      ),
    );
    assert.ok(
      run.includes("type=volume,src=workbench-one-data-home,dst=/data"),
    );
    // New volumes belong to the runtime user; the seed ran exactly once.
    assert.ok(
      docker.calls.some(
        (a) =>
          a.includes("chown") &&
          a.includes("type=volume,src=workbench-one-data-home,dst=/volume"),
      ),
    );
    const seeds = () =>
      docker.calls.filter((a) => a[0] === "exec" && a.at(-1) === "node seed.js")
        .length;
    assert.equal(seeds(), 1);
    assert.ok(!existsSync(resolve(r.directory("one"), "seed.pending")));
    await r.sleep("one");
    docker.containers.delete("workbench-one-runtime");
    await r.prepareChecked(fixtureSession("one", definition));
    assert.equal(seeds(), 1);
    // A replaced container keeps its port; another session gets its own.
    assert.equal(r.state("one")!.publicPorts![5173], port);
    await r.prepareChecked(fixtureSession("two", definition));
    assert.notEqual(r.state("two")!.publicPorts![5173], port);
    // Saved project data replaces the seed for new sessions.
    await r.prepareChecked(
      fixtureSession("three", definition, {
        data: { snapshot: "abc", volumes: ["home"] },
      }),
    );
    assert.ok(
      docker.calls.some(
        (a) =>
          a.includes(
            "type=volume,src=workbench-project-project-1-abc-data-home,dst=/from,readonly",
          ) && a.includes("type=volume,src=workbench-three-data-home,dst=/to"),
      ),
    );
    assert.equal(seeds(), 2);
    // Resetting data recreates the volumes, so the seed runs again.
    await r.resetData("two");
    assert.ok(!docker.volumes.has("workbench-two-data-home"));
    await r.prepareChecked(fixtureSession("two", definition));
    assert.equal(seeds(), 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("declared caches are shared by the project's sessions alongside built-in toolchain caches, whose commands are on PATH", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-cache-args-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      docker.run,
    );
    const definition = {
      ...defaultDefinition(),
      ports: [],
      caches: ["bazel"],
      variables: { BAZEL_CACHE: "/var/cache/workbench/bazel" },
    };
    for (const id of ["one", "two"]) {
      const prepared = await r.prepareChecked(fixtureSession(id, definition));
      assert.equal(prepared.error, undefined);
      const run = docker.started(`workbench-${id}-runtime`)!.join(" ");
      for (const mount of [
        "type=volume,src=workbench-cache-project-1-bazel,dst=/var/cache/workbench/bazel",
        "type=volume,src=workbench-cache-project-1-go-build,dst=/var/cache/workbench/go-build -e GOCACHE=/var/cache/workbench/go-build",
        "type=volume,src=workbench-cache-project-1-go-mod,dst=/var/cache/workbench/go-mod -e GOMODCACHE=/var/cache/workbench/go-mod",
        "type=volume,src=workbench-cache-project-1-pip,dst=/var/cache/workbench/pip -e PIP_CACHE_DIR=/var/cache/workbench/pip",
        "type=volume,src=workbench-cache-project-1-toolchains,dst=/var/cache/workbench/toolchains -e WORKBENCH_TOOLCHAINS=/var/cache/workbench/toolchains",
        // Commands setup links into the toolchains cache follow the image's,
        // so a project cannot replace the image's own commands.
        "PATH=/usr/local/bin:/usr/bin:/bin:/var/cache/workbench/toolchains/bin",
      ])
        assert.ok(run.includes(mount), mount);
    }
    // Changing the caches recreates the runtime container with its new mounts.
    await r.configure("one", { ...definition, caches: [] });
    assert.ok(
      docker.calls.some((a) => a.join(" ") === "rm -fv workbench-one-runtime"),
    );
    for (const caches of [
      ["npm"],
      ["ms-playwright"],
      ["go-build"],
      ["pip"],
      ["toolchains"],
      ["a", "a"],
      ["Go"],
    ])
      assert.equal(
        definitionSchema.safeParse({ ...definition, caches }).success,
        false,
        caches.join(","),
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("preparation reports only the steps that run", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-phases-"));
  try {
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      fakeDocker().run,
    );
    const definition = {
      ...defaultDefinition(),
      ports: [],
      setup: "go mod download",
    };
    const steps: string[] = [];
    const phase = (title: string, detail?: string) =>
      steps.push(detail ? `${title}: ${detail}` : title);
    await r.prepareChecked(fixtureSession("s", definition), undefined, phase);
    // Without a repository nothing is cloned.
    assert.deepEqual(steps, [
      "Creating an empty checkout",
      "Preparing session data and network",
      "Starting the runtime container: workspace-agent:local",
      "Running setup: go mod download",
    ]);
    // A running, ready environment has nothing to prepare.
    steps.length = 0;
    await r.prepareChecked(fixtureSession("s", definition), undefined, phase);
    assert.deepEqual(steps, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a preview is awaited while its process runs and fails once the process exits", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-preview-wait-"));
  const server = createServer((_, response) => response.end("ok"));
  try {
    let running = true;
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) =>
        cmd === "docker" &&
        args[0] === "exec" &&
        args.some((a) => a.includes("/proc/net/tcp"))
          ? { code: running ? 0 : 1, stdout: "", stderr: "" }
          : docker.run(cmd, args, options),
    );
    mkdirSync(resolve(r.directory("s"), "logs"), { recursive: true });
    writeFileSync(
      resolve(r.directory("s"), "logs", "preview.log"),
      "compile error: missing package\n",
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    server.close();
    const services = [{ port: 5173, target: `http://127.0.0.1:${port}` }];
    // A slow build keeps the port closed past several polls before listening.
    setTimeout(() => server.listen(port, "127.0.0.1"), 1500);
    await r.awaitPreview("s", services, 30_000);
    server.close();
    running = false;
    await assert.rejects(
      r.awaitPreview("s", services, 30_000),
      /exited before port 5173 opened\. compile error: missing package/,
    );
    running = true;
    await assert.rejects(
      r.awaitPreview("s", services, 600),
      /did not open within 1 seconds/,
    );
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("a broken preview stops blocking turns: loopback listeners fail at once, repeat timeouts are short and rebuilds restart it", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-preview-repeat-"));
  const server = createServer((_, response) => response.end("ok"));
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as AddressInfo).port;
    server.close();
    let probe = 0;
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (cmd === "docker" && args[0] === "port")
          return { code: 0, stdout: `127.0.0.1:${port}\n`, stderr: "" };
        if (
          cmd === "docker" &&
          args[0] === "exec" &&
          args.some((a) => a.includes("/proc/net/tcp"))
        ) {
          docker.calls.push(args);
          return { code: probe, stdout: "", stderr: "" };
        }
        return docker.run(cmd, args, options);
      },
    );
    r.previewWait = { start: 1500, repeat: 600 };
    const definition = {
      ...defaultDefinition(),
      ports: [5173],
      refresh: "npm run build",
      start: "npm start",
    };
    const steps: string[] = [];
    const phase = (title: string) => steps.push(title);
    const first = await r.prepareChecked(
      fixtureSession("s", definition),
      undefined,
      phase,
    );
    assert.match(first.error!, /did not open within 2 seconds/);
    assert.ok(!steps.includes("Checking the preview briefly"));
    // Unchanged code and definition: the next turn checks only briefly.
    steps.length = 0;
    const repeated = await r.prepareChecked(
      fixtureSession("s", definition),
      undefined,
      phase,
    );
    assert.match(repeated.error!, /did not open within 1 seconds/);
    assert.ok(steps.includes("Checking the preview briefly"));
    // An explicit environment retry still waits the full time.
    const retried = await r.prepareChecked(
      fixtureSession("s", definition),
      undefined,
      undefined,
      { fullPreviewWait: true },
    );
    assert.match(retried.error!, /did not open within 2 seconds/);
    // The rebuild restarts a preview left running by an earlier attempt.
    const order = docker.calls
      .filter((a) => a[0] === "exec")
      .map((a) =>
        a.at(-1) === "npm run build"
          ? "refresh"
          : a.some((x) => x.includes("signal.SIGTERM"))
            ? "stop"
            : undefined,
      )
      .filter(Boolean);
    assert.deepEqual(order.slice(0, 2), ["refresh", "stop"]);
    // A listener only the container can reach fails without waiting.
    probe = 3;
    r.previewWait = { start: 60_000, repeat: 60_000 };
    const started = Date.now();
    const loopback = await r.prepareChecked(fixtureSession("s", definition));
    assert.match(
      loopback.error!,
      /listens only on loopback inside the container.*0\.0\.0\.0:5173/,
    );
    assert.ok(Date.now() - started < 10_000);
    // Once the preview opens, the timeout is forgotten.
    probe = 0;
    await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
    const ready = await r.prepareChecked(fixtureSession("s", definition));
    assert.equal(ready.error, undefined);
    assert.equal(ready.state.status, "ready");
    assert.equal(r.state("s")!.previewTimeout, undefined);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test("a runtime from before the toolchains cache is replaced once", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-toolchain-runtime-"));
  try {
    const docker = fakeDocker();
    let mounts = "/var/cache/workbench/npm\n/repo\n";
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) =>
        args[0] === "inspect" &&
        args.includes("{{range .Mounts}}{{println .Destination}}{{end}}") &&
        docker.containers.has(args.at(-1)!)
          ? { code: 0, stdout: mounts, stderr: "" }
          : docker.run(cmd, args, options),
    );
    const definition = { ...defaultDefinition(), ports: [] };
    await r.prepareChecked(fixtureSession("one", definition));
    // Waking the session finds the old runtime.
    await r.sleep("one");
    docker.calls.length = 0;
    await r.prepareChecked(fixtureSession("one", definition));
    const replaced = () =>
      docker.calls.some((a) => a.join(" ") === "rm -fv workbench-one-runtime");
    assert.ok(replaced());
    assert.ok(docker.started("workbench-one-runtime"));
    mounts = "/var/cache/workbench/npm\n/var/cache/workbench/toolchains\n";
    await r.sleep("one");
    docker.calls.length = 0;
    await r.prepareChecked(fixtureSession("one", definition));
    assert.ok(!replaced());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a container engine needs the owner's permission and shares the runtime's network and paths", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-args-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      {
        root,
        repositoryRoot: root,
        image: "agent",
        previewPorts: [42200, 42299],
      },
      docker.run,
    );
    const definition = {
      ...defaultDefinition(),
      ports: [],
      volumes: [{ name: "home", mount: "/data" }],
      engine: { preload: ["workspace-agent:local"] },
    };
    const refused = await r.prepareChecked(
      fixtureSession("engine", definition),
    );
    assert.match(refused.error!, /owner must first allow it/);
    assert.equal(docker.started("workbench-engine-engine"), undefined);
    const allowed = await r.prepareChecked(
      fixtureSession("engine", definition, { allowContainerEngine: true }),
    );
    assert.equal(allowed.error, undefined);
    const engine = docker.started("workbench-engine-engine")!.join(" ");
    assert.ok(engine.includes("--privileged"));
    assert.ok(engine.includes("--network container:workbench-engine-runtime"));
    for (const mount of [
      "dst=/var/lib/docker",
      "src=workbench-engine-engine-shared,dst=/engine",
      "dst=/repo",
      "src=workbench-engine-data-home,dst=/data",
    ])
      assert.ok(engine.includes(mount), mount);
    const runtime = docker.started("workbench-engine-runtime")!.join(" ");
    assert.ok(runtime.includes("DOCKER_HOST=tcp://127.0.0.1:2375"));
    assert.ok(
      runtime.includes(
        "PATH=/opt/workbench-engine/bin:/usr/local/bin:/usr/bin:/bin:/var/cache/workbench/toolchains/bin",
      ),
    );
    assert.ok(
      runtime.includes("src=workbench-engine-engine-shared,dst=/engine"),
    );
    // The engine stops before the runtime whose network it shares.
    docker.calls.length = 0;
    await r.sleep("engine");
    assert.deepEqual(
      docker.calls.filter((a) => a[0] === "stop").map((a) => a.at(-1)),
      ["workbench-engine-engine", "workbench-engine-runtime"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("engine DNS follows the session network after recreation and reports startup failures", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-dns-"));
  try {
    const docker = fakeDocker();
    let address = "172.24.0.2",
      fail = false;
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (
          cmd === "docker" &&
          args[0] === "inspect" &&
          args.some((a) => a.includes(".IPAddress"))
        ) {
          docker.calls.push(args);
          return { code: 0, stdout: address, stderr: "" };
        }
        if (
          cmd === "docker" &&
          args[0] === "exec" &&
          args.some((a) => a.includes("workbench-engine-dns")) &&
          fail
        )
          return {
            code: 1,
            stdout: "",
            stderr:
              "Session container-engine DNS forwarder exited; inspect engine-dns.log",
          };
        return docker.run(cmd, args, options);
      },
    );
    const definition = { ...defaultDefinition(), ports: [], engine: true };
    const target = fixtureSession("dns", definition, {
      allowContainerEngine: true,
    });
    assert.equal((await r.prepareChecked(target)).error, undefined);
    assert.ok(
      docker.started("workbench-dns-engine")!.includes("--dns=172.24.0.2"),
    );
    assert.ok(
      docker
        .started("workbench-dns-runtime")!
        .includes("net.ipv4.ip_unprivileged_port_start=0"),
    );
    const engines = docker.calls.filter(
      (a) => a[0] === "run" && a.includes("workbench-dns-engine"),
    ).length;
    await r.startEngine("dns", definition, false);
    assert.equal(
      docker.calls.filter(
        (a) => a[0] === "run" && a.includes("workbench-dns-engine"),
      ).length,
      engines,
    );
    assert.ok(
      docker.calls.some(
        (a) =>
          a[0] === "exec" &&
          a.includes("workbench-dns-engine") &&
          a
            .at(-1)
            ?.includes(
              "mount --bind /run/workbench-resolv.conf /etc/resolv.conf",
            ),
      ),
    );
    await r.sleep("dns");
    docker.containers.delete("workbench-dns-runtime");
    docker.calls.length = 0;
    address = "172.25.0.2";
    assert.equal((await r.prepareChecked(target)).error, undefined);
    assert.ok(
      docker.started("workbench-dns-engine")!.includes("--dns=172.25.0.2"),
    );
    const launch = docker.calls.find(
      (a) =>
        a[0] === "exec" && a.some((v) => v.includes("workbench-engine-dns")),
    )!;
    assert.equal(launch.at(-1), address);
    await r.sleep("dns");
    fail = true;
    const failure = await r.prepareChecked(target);
    assert.equal(failure.state.status, "failed");
    assert.match(
      failure.error!,
      /DNS forwarder exited; inspect engine-dns.log/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Host image IDs and sizes for template keys; `images` maps name to ID.
function templateDocker(images: Record<string, string>, size = 1000) {
  const docker = fakeDocker();
  const run: typeof command = async (cmd, args, options) => {
    if (
      cmd === "docker" &&
      args[0] === "image" &&
      args.includes("{{.Id}} {{.Size}}")
    ) {
      docker.calls.push(args);
      const names = args.slice(args.indexOf("{{.Id}} {{.Size}}") + 1);
      return names.every((n) => images[n])
        ? {
            code: 0,
            stdout: names.map((n) => `${images[n]} ${size}`).join("\n"),
            stderr: "",
          }
        : { code: 1, stdout: "", stderr: "No such image" };
    }
    return docker.run(cmd, args, options);
  };
  return { ...docker, run };
}
const engineDefinition = (preload = ["workspace-agent:local"]) => ({
  ...defaultDefinition(),
  ports: [],
  engine: { preload },
});
const builds = (calls: string[][]) =>
  calls.filter((a) => a[0] === "run" && a.some((x) => x.endsWith("-builder")));
const clones = (calls: string[][]) =>
  calls.filter((a) => a[0] === "run" && a.at(-1)?.startsWith("cp -a"));

test("interrupted engine copies are scoped, stopped before reuse, and discard only their partial destination", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-copy-recovery-"));
  const calls: string[][] = [];
  let unconfirmed = false;
  const runner: typeof command = async (_exe, args) => {
    calls.push(args);
    if (args[0] === "ps")
      return {
        code: 0,
        stdout: "abcdef012345 workbench-session-engine-data\n",
        stderr: "",
      };
    if (args[0] === "rm" && unconfirmed)
      return { code: 1, stdout: "", stderr: "busy", timedOut: true };
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const runtime = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      runner,
    );
    await runtime.recoverEngineCopies();
    assert.ok(
      calls[0].includes(
        `label=workbench.engine-copy=${hash(root).slice(0, 12)}`,
      ),
    );
    assert.deepEqual(calls.slice(1), [
      ["rm", "-f", "abcdef012345"],
      ["volume", "rm", "workbench-session-engine-data"],
    ]);
    calls.length = 0;
    unconfirmed = true;
    await assert.rejects(
      runtime.recoverEngineCopies(),
      /Cannot stop an interrupted engine copy/,
    );
    assert.equal(
      calls.some((a) => a[0] === "volume"),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed engine copies remove their helper and partial volume; successful copies retain the volume", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-copy-cleanup-"));
  const calls: string[][] = [];
  let failed = true;
  const runner: typeof command = async (_exe, args) => {
    calls.push(args);
    return {
      code: args[0] === "run" && failed ? 1 : 0,
      stdout: "",
      stderr: args[0] === "run" && failed ? "copy failed" : "",
    };
  };
  try {
    const runtime = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      runner,
    );
    await assert.rejects(
      runtime.cloneEngineData("workbench-template", "workbench-target"),
      /copy failed/,
    );
    const name = calls[0][calls[0].indexOf("--name") + 1];
    assert.ok(
      calls[0].includes("workbench.engine-copy-destination=workbench-target"),
    );
    assert.deepEqual(calls.slice(1), [
      ["rm", "-f", name],
      ["volume", "rm", "workbench-target"],
    ]);
    calls.length = 0;
    failed = false;
    await runtime.cloneEngineData("workbench-template", "workbench-target");
    assert.deepEqual(calls.slice(1), [["rm", "-f", name]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engines with preloaded images start from one shared template and give their storage back on sleep", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-template-"));
  try {
    const docker = templateDocker({ "workspace-agent:local": "sha256:a1" });
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      docker.run,
    );
    const steps: string[] = [];
    const phase = (title: string) => steps.push(title);
    // Two projects with the same preload share the template.
    const first = await r.prepareChecked(
      fixtureSession("one", engineDefinition(), { allowContainerEngine: true }),
      undefined,
      phase,
    );
    assert.equal(first.error, undefined);
    assert.equal(
      (
        await r.prepareChecked(
          fixtureSession("two", engineDefinition(), {
            id: "project-2",
            allowContainerEngine: true,
          }),
          undefined,
          phase,
        )
      ).error,
      undefined,
    );
    const [build] = builds(docker.calls);
    assert.equal(builds(docker.calls).length, 1);
    // The template engine never joins a network or mounts project paths.
    assert.ok(build.join(" ").includes("--network none"));
    assert.ok(!build.join(" ").includes("/repo"));
    assert.ok(
      docker.calls.some(
        (a) => a[0] === "stop" && a.at(-1)!.endsWith("-builder"),
      ),
      "the template engine stops cleanly before it is recorded",
    );
    const [template] = r.templates();
    assert.deepEqual(template.images, ["workspace-agent:local"]);
    const copies = clones(docker.calls).map((a) => a.join(" "));
    assert.equal(copies.length, 2);
    for (const [i, id] of ["one", "two"].entries()) {
      assert.ok(
        copies[i].includes(`src=${template.volume},dst=/from,readonly`),
      );
      assert.ok(copies[i].includes(`src=workbench-${id}-engine-data,dst=/to`));
      assert.ok(copies[i].includes("--network none"));
      assert.ok(copies[i].includes("--cap-add MKNOD"));
    }
    assert.deepEqual(
      steps.filter((s) => /template/.test(s)),
      [
        "Preparing the shared engine template",
        "Copying the engine template",
        "Copying the engine template",
      ],
    );
    // Sleep removes the engine and its storage; waking copies the template again.
    docker.calls.length = 0;
    await r.sleep("one");
    assert.ok(
      docker.calls.some(
        (a) =>
          a[0] === "volume" &&
          a[1] === "rm" &&
          a[2] === "workbench-one-engine-data",
      ),
    );
    assert.equal(docker.volumes.has("workbench-one-engine-data"), false);
    assert.equal(
      (
        await r.prepareChecked(
          fixtureSession("one", engineDefinition(), {
            allowContainerEngine: true,
          }),
        )
      ).error,
      undefined,
    );
    assert.equal(builds(docker.calls).length, 0);
    assert.equal(clones(docker.calls).length, 1);
    // Release never touches a running engine or another installation's session.
    assert.equal(await r.releaseEngine("two"), false);
    assert.ok(docker.volumes.has("workbench-two-engine-data"));
    docker.volumes.add("workbench-elsewhere-engine-data");
    assert.equal(await r.releaseEngine("elsewhere"), false);
    assert.ok(docker.volumes.has("workbench-elsewhere-engine-data"));
    assert.deepEqual(await r.releasableEngines(), []);
    // A session that slept before sleep released storage is released later.
    r.save("two", { ...r.state("two")!, status: "sleeping" });
    docker.containers.delete("workbench-two-engine");
    assert.deepEqual(await r.releasableEngines(), ["two"]);
    assert.equal(await r.releaseEngine("two"), true);
    assert.equal(docker.volumes.has("workbench-two-engine-data"), false);
    assert.deepEqual(await r.releasableEngines(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a ready engine copy is taken over by the next engine and refilled in the background", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-spare-"));
  try {
    const images: Record<string, string> = {
      "workspace-agent:local": "sha256:a1",
    };
    const docker = templateDocker(images);
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      docker.run,
    );
    const settle = async () => {
      for (let i = 0; i < 50 && (r as any).templateBuild; i++)
        await new Promise((d) => setTimeout(d, 10));
    };
    const upkeep = async () => {
      await r.maintainEngineTemplates([["workspace-agent:local"]]);
      await settle();
    };
    await upkeep();
    assert.equal(r.templates()[0].spare, undefined);
    await upkeep();
    const spare = r.templates()[0].spare!;
    assert.match(spare, /^workbench-engine-spare-[0-9a-f]{24}-[0-9a-f]{8}$/);
    assert.ok(docker.volumes.has(spare));
    const steps: string[] = [];
    docker.calls.length = 0;
    const result = await r.prepareChecked(
      fixtureSession("s", engineDefinition(), { allowContainerEngine: true }),
      undefined,
      (title) => steps.push(title),
    );
    assert.equal(result.error, undefined);
    assert.ok(steps.includes("Using a ready engine copy"));
    assert.equal(clones(docker.calls).length, 0);
    assert.ok(
      docker
        .started("workbench-s-engine")!
        .includes(`type=volume,src=${spare},dst=/var/lib/docker`),
    );
    assert.equal(r.state("s")!.engineVolume, spare);
    assert.equal(r.templates()[0].spare, undefined);
    // The taken copy belongs to the session now and is not swept.
    await upkeep();
    const next = r.templates()[0].spare!;
    assert.ok(next && next !== spare);
    assert.ok(docker.volumes.has(spare));
    // Copies nothing refers to are removed.
    const stray = `workbench-engine-spare-${r.templates()[0].key}-deadbeef`;
    docker.volumes.add(stray);
    await upkeep();
    assert.equal(docker.volumes.has(stray), false);
    assert.ok(docker.volumes.has(spare) && docker.volumes.has(next));
    // Sleep releases the taken copy; a rebuilt image removes the old
    // template together with its ready copy.
    await r.sleep("s");
    assert.equal(docker.volumes.has(spare), false);
    assert.equal(r.state("s")!.engineVolume, undefined);
    images["workspace-agent:local"] = "sha256:a2";
    await upkeep();
    assert.equal(docker.volumes.has(next), false);
    assert.equal(r.templates().length, 1);
    assert.equal((await r.storageReport()).templates[0].readyCopy, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a failed template copy falls back to loading images, while missing disk space stops preparation", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-fallback-"));
  try {
    const docker = templateDocker({ "workspace-agent:local": "sha256:a1" });
    let clone = 0;
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (
          cmd === "docker" &&
          args[0] === "run" &&
          args.at(-1)?.startsWith("cp -a")
        ) {
          docker.calls.push(args);
          return {
            code: clone,
            stdout: "",
            stderr: "cp: cannot preserve xattr",
          };
        }
        return docker.run(cmd, args, options);
      },
    );
    const steps: string[] = [];
    clone = 1;
    const result = await r.prepareChecked(
      fixtureSession("s", engineDefinition(), { allowContainerEngine: true }),
      undefined,
      (title) => steps.push(title),
    );
    assert.equal(result.error, undefined);
    assert.ok(
      steps.includes(
        "Engine template unavailable; copying preloaded images directly",
      ),
    );
    // The partial copy is removed and the engine still starts.
    assert.equal(docker.volumes.has("workbench-s-engine-data"), false);
    assert.ok(docker.started("workbench-s-engine"));
    const huge = templateDocker({ "workspace-agent:local": "sha256:b2" }, 1e18);
    const full = new Runtime(
      { root: resolve(root, "full"), repositoryRoot: root, image: "agent" },
      huge.run,
    );
    const refused = await full.prepareChecked(
      fixtureSession("t", engineDefinition(), { allowContainerEngine: true }),
    );
    assert.match(
      refused.error!,
      /Not enough free disk space for the container engine: 2000000000\.0 GB needed/,
    );
    assert.equal(builds(huge.calls).length, 0);
    const absent = await full.prepareChecked(
      fixtureSession("u", engineDefinition(["missing:1"]), {
        allowContainerEngine: true,
      }),
    );
    assert.match(absent.error!, /A preloaded image is not on the host engine/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("template upkeep builds in the background, replaces rebuilt images and keeps unused templates for a while", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-upkeep-"));
  try {
    const images: Record<string, string> = {
      "workspace-agent:local": "sha256:a1",
      "postgres:17": "sha256:p1",
    };
    const docker = templateDocker(images);
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      docker.run,
    );
    const settle = async () => {
      for (let i = 0; i < 50 && (r as any).templateBuild; i++)
        await new Promise((d) => setTimeout(d, 10));
    };
    await r.maintainEngineTemplates([
      ["workspace-agent:local"],
      ["workspace-agent:local"],
      [],
    ]);
    await settle();
    const [agent] = r.templates();
    assert.equal(r.templates().length, 1);
    // An unused template stays during its grace period.
    await r.maintainEngineTemplates([["postgres:17"]]);
    await settle();
    assert.equal(r.templates().length, 2);
    // A rebuilt image supersedes its template at once.
    images["workspace-agent:local"] = "sha256:a2";
    await r.maintainEngineTemplates([
      ["workspace-agent:local"],
      ["postgres:17"],
    ]);
    await settle();
    const after = r.templates();
    assert.equal(after.length, 2);
    assert.ok(!after.some((t) => t.key === agent.key));
    assert.equal(docker.volumes.has(agent.volume), false);
    // Partial volumes of interrupted builds are removed; other installations' are not listed.
    docker.volumes.add("workbench-engine-template-0123456789abcdef01234567");
    await r.maintainEngineTemplates([
      ["workspace-agent:local"],
      ["postgres:17"],
    ]);
    assert.equal(
      docker.volumes.has("workbench-engine-template-0123456789abcdef01234567"),
      false,
    );
    assert.ok(
      docker.calls.some(
        (a) =>
          a[0] === "volume" &&
          a[1] === "ls" &&
          a.at(-1)!.startsWith("label=workbench.engine-template="),
      ),
    );
    const report = await r.storageReport();
    assert.equal(report.templates.length, 2);
    assert.ok(report.freeBytes["the workbench data disk"]! > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("archived sessions give back installed dependencies but keep source, tracked files and other ignored files", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-dependencies-"));
  try {
    const r = new Runtime(
      { root, repositoryRoot: root, image: "fixture" },
      fakeDocker().run,
    );
    const definition = { ...defaultDefinition(), ports: [], setup: "npm ci" };
    const base = await r.initialize("s", { repositories: [] } as any);
    const repo = r.repo("s");
    const file = (path: string, content = "x") => {
      mkdirSync(resolve(repo, path, ".."), { recursive: true });
      writeFileSync(resolve(repo, path), content);
    };
    // A tracked directory that happens to use a dependency name stays.
    file("vendor/.cache/kept.txt");
    await r.git("s", ["add", "-f", "vendor/.cache/kept.txt"]);
    await r.git("s", ["commit", "-m", "Vendor cache"]);
    writeFileSync(resolve(repo, ".gitignore"), ".env\n");
    file(".env", "SECRET=1");
    file("node_modules/pkg/index.js");
    file("packages/app/node_modules/dep/index.js");
    file(".venv/bin/python");
    file("src/main.ts");
    r.save("s", {
      definition,
      baseRevision: base,
      revision: base,
      branch: "workbench/s",
      status: "ready",
      services: [],
      generation: 0,
    });
    const done = resolve(r.directory("s"), "setup.done");
    writeFileSync(done, "done");
    // A running environment keeps everything.
    assert.deepEqual(await r.releaseDependencies("s"), []);
    r.save("s", { ...r.state("s")!, status: "sleeping" });
    assert.deepEqual((await r.releaseDependencies("s")).sort(), [
      ".venv/",
      "node_modules/",
      "packages/app/node_modules/",
    ]);
    for (const gone of ["node_modules", "packages/app/node_modules", ".venv"])
      assert.equal(existsSync(resolve(repo, gone)), false, gone);
    for (const kept of ["vendor/.cache/kept.txt", ".env", "src/main.ts"])
      assert.ok(existsSync(resolve(repo, kept)), kept);
    // Setup runs again on wake; until then there is nothing more to remove.
    assert.equal(existsSync(done), false);
    file("node_modules/late/index.js");
    assert.deepEqual(await r.releaseDependencies("s"), []);
    assert.ok(existsSync(resolve(repo, "node_modules/late/index.js")));
    assert.equal(
      readFileSync(resolve(r.directory("s"), "git", "info", "exclude"), "utf8"),
      "node_modules/\n.venv/\n.cache/\n.workbench-*\n",
    );
    const steps: string[] = [];
    await r.prepareChecked(fixtureSession("s", definition), undefined, (t) =>
      steps.push(t),
    );
    assert.ok(steps.includes("Running setup"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a preview rebuild finds a runtime removed outside the workbench asleep, and preparation recreates it", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-vanished-runtime-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      docker.run,
    );
    const definition = {
      ...defaultDefinition(),
      ports: [],
      refresh: "npm run build",
    };
    const target = fixtureSession("gone", definition);
    assert.equal((await r.prepareChecked(target)).error, undefined);
    // For example `docker system prune` after Docker Desktop restarted.
    docker.containers.delete("workbench-gone-runtime");
    docker.calls.length = 0;
    const refreshed = await r.refreshPreview("gone", true);
    assert.equal(refreshed.status, "sleeping");
    assert.deepEqual(refreshed.services, []);
    assert.ok(!docker.calls.some((a) => a[0] === "exec"));
    const woken = await r.prepareChecked(target);
    assert.equal(woken.error, undefined);
    assert.equal(woken.state.status, "ready");
    assert.ok(
      docker.calls.some(
        (a) => a[0] === "run" && a.includes("workbench-gone-runtime"),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("engine provisioning settles before a failed preparation releases the session, so later configuration stands", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-engine-settle-"));
  try {
    const docker = templateDocker({ "workspace-agent:local": "sha256:a1" });
    let slow = false,
      broken = false;
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (cmd === "docker" && args.includes("{{.Id}} {{.Size}}") && slow)
          await new Promise((done) => setTimeout(done, 300));
        if (cmd === "docker" && args[0] === "network" && broken) {
          docker.calls.push(args);
          return { code: 1, stdout: "", stderr: "network unavailable" };
        }
        return docker.run(cmd, args, options);
      },
    );
    const settle = async () => {
      for (let i = 0; i < 50 && (r as any).templateBuild; i++)
        await new Promise((d) => setTimeout(d, 10));
    };
    for (let i = 0; i < 2; i++) {
      await r.maintainEngineTemplates([["workspace-agent:local"]]);
      await settle();
    }
    const spare = r.templates()[0].spare!;
    assert.ok(spare);
    // Provisioning is still waiting for host images when preparation fails.
    slow = broken = true;
    const failed = await r.prepareChecked(
      fixtureSession("s", engineDefinition(), { allowContainerEngine: true }),
    );
    assert.match(failed.error!, /network unavailable/);
    broken = slow = false;
    const plain = { ...defaultDefinition(), ports: [] };
    await r.configure("s", plain);
    await new Promise((done) => setTimeout(done, 500));
    const state = r.state("s")!;
    assert.equal(state.generation, 1);
    assert.equal(state.definition.engine, undefined);
    assert.equal(state.engineVolume, undefined);
    // The copy taken over by the failed preparation went with the engine.
    assert.equal(docker.volumes.has(spare), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a failed preview rebuild leaves the runtime failed until preparation rebuilds it", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-rebuild-failed-"));
  try {
    const docker = fakeDocker();
    let failing = false;
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (
          cmd === "docker" &&
          args[0] === "exec" &&
          args.at(-1) === "npm run build" &&
          failing
        ) {
          docker.calls.push(args);
          return { code: 1, stdout: "", stderr: "Type error in main.ts" };
        }
        return docker.run(cmd, args, options);
      },
    );
    const definition = {
      ...defaultDefinition(),
      ports: [],
      refresh: "npm run build",
    };
    const target = fixtureSession("s", definition);
    assert.equal((await r.prepareChecked(target)).error, undefined);
    // Releasing manual control rebuilds the preview, which fails.
    failing = true;
    await assert.rejects(
      r.refreshPreview("s", true),
      /Preview rebuild failed:[\s\S]*Type error/,
    );
    assert.equal(r.state("s")!.status, "failed");
    // The next agent preparation retries the rebuild instead of reporting ready.
    const steps: string[] = [];
    const retried = await r.prepareChecked(target, undefined, (t) =>
      steps.push(t),
    );
    assert.ok(steps.includes("Rebuilding the preview"));
    assert.match(retried.error!, /Type error/);
    failing = false;
    const repaired = await r.prepareChecked(target);
    assert.equal(repaired.error, undefined);
    assert.equal(repaired.state.status, "ready");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("definitions validate data volumes, seeds and engines with reserved names", () => {
  const base = { ...defaultDefinition() };
  assert.ok(
    definitionSchema.safeParse({
      ...base,
      volumes: [{ name: "home", mount: "/data" }],
      seed: "npm run seed",
      engine: { preload: ["workspace-agent:local"] },
    }).success,
  );
  for (const invalid of [
    { volumes: [{ name: "home", mount: "/home/agent" }] },
    { volumes: [{ name: "home", mount: "/var/lib/docker" }] },
    { volumes: [{ name: "Home", mount: "/data" }] },
    {
      volumes: [
        { name: "a", mount: "/data" },
        { name: "b", mount: "/data" },
      ],
    },
    {
      volumes: [{ name: "db", mount: "/data" }],
      services: [
        {
          name: "db",
          image: "postgres:17-alpine",
          port: 5432,
          environment: {},
          volume: "db",
        },
      ],
    },
    {
      services: [
        { name: "engine", image: "redis", port: 6379, environment: {} },
      ],
    },
    { engine: { preload: ["image; rm -rf /"] } },
    { variables: { WORKBENCH_PUBLIC_URL_5173: "http://evil.example" } },
    { allowContainerEngine: true },
  ])
    assert.equal(
      definitionSchema.safeParse({ ...base, ...invalid }).success,
      false,
      JSON.stringify(invalid),
    );
});

async function deferredPreviewFixture() {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-deferred-preview-"));
  const docker = fakeDocker();
  const responses = new Set<import("node:http").ServerResponse>();
  let requestArrived!: () => void;
  const arrived = new Promise<void>((done) => (requestArrived = done));
  let ready = false;
  const server = createServer((_request, response) => {
    requestArrived();
    if (ready) response.end("ready");
    else responses.add(response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const runtime = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    (cmd, args, options) =>
      cmd === "docker" && args[0] === "port"
        ? Promise.resolve({ code: 0, stdout: `127.0.0.1:${port}`, stderr: "" })
        : docker.run(cmd, args, options),
  );
  const definition = {
    ...defaultDefinition(),
    start: "preview",
    refresh: "build",
    ports: [5173],
  };
  return {
    runtime,
    docker,
    definition,
    arrived,
    open() {
      ready = true;
      for (const response of responses) response.end("ready");
    },
    async close() {
      await runtime.stopPreviewChecks();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("workspace preparation returns before a slow preview, while explicit waits and warm turns share its check", async () => {
  const f = await deferredPreviewFixture();
  try {
    const target = fixtureSession("slow", f.definition);
    const result = await f.runtime.prepareChecked(
      target,
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.state.status, "ready");
    assert.equal(result.state.preview?.status, "starting");
    await f.arrived;
    const warm = await f.runtime.prepareChecked(target, undefined, undefined, {
      deferPreview: true,
    });
    assert.equal(warm.state.preview?.attempt, result.state.preview?.attempt);
    let settled = false;
    const waiting = f.runtime.waitForPreview("slow").then((state) => {
      settled = true;
      return state;
    });
    await new Promise((done) => setImmediate(done));
    assert.equal(settled, false);
    f.open();
    const ready = await waiting;
    assert.equal(ready.preview?.status, "ready");
    assert.ok(ready.startup!.previewMs! >= ready.startup!.workspaceMs!);
    assert.ok(
      ready.startup!.steps.some((step) => step.name === "Starting the preview"),
    );
    assert.equal(
      f.docker.calls.filter(
        (args) => args[0] === "exec" && args.at(-1) === "build",
      ).length,
      1,
    );
  } finally {
    await f.close();
  }
});

test("saving edits for a watching preview retains its pending HTTP readiness", async () => {
  const f = await deferredPreviewFixture();
  f.definition.refresh = "";
  try {
    const prepared = await f.runtime.prepareChecked(
      fixtureSession("s", f.definition),
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(prepared.error, undefined);
    await f.arrived;
    writeFileSync(resolve(f.runtime.repo("s"), "edited.txt"), "new source");
    const updated = await f.runtime.refreshPreview("s");
    assert.equal(updated.preview?.status, "starting");
    assert.equal(updated.preview?.attempt, prepared.state.preview?.attempt);
    f.open();
    assert.equal(
      (await f.runtime.waitForPreview("s")).preview?.status,
      "ready",
    );
  } finally {
    await f.close();
  }
});

test("configuration changes and sleep cancel old preview checks without publishing stale readiness", async () => {
  for (const action of ["configure", "sleep"]) {
    const f = await deferredPreviewFixture();
    try {
      await f.runtime.prepareChecked(
        fixtureSession("s", f.definition),
        undefined,
        undefined,
        { deferPreview: true },
      );
      await f.arrived;
      if (action === "configure")
        await f.runtime.configure("s", {
          ...f.definition,
          variables: { GENERATION: "new" },
        });
      else await f.runtime.sleep("s");
      f.open();
      await f.runtime.stopPreviewChecks();
      assert.equal(f.runtime.state("s")?.status, "sleeping");
      assert.equal(f.runtime.state("s")?.preview?.status, "none");
      await assert.rejects(
        f.runtime.waitForPreview("s"),
        /Prepare the environment/,
      );
    } finally {
      await f.close();
    }
  }
});

test("worker restart resumes a pending preview check without restarting the application", async () => {
  const f = await deferredPreviewFixture();
  try {
    await f.runtime.prepareChecked(
      fixtureSession("s", f.definition),
      undefined,
      undefined,
      { deferPreview: true },
    );
    await f.arrived;
    await f.runtime.stopPreviewChecks();
    const restarted = new Runtime(f.runtime.config, f.runtime.run);
    const oldAttempt = restarted.state("s")!.preview!.attempt;
    restarted.resumePreviewCheck("s");
    f.open();
    const ready = await restarted.waitForPreview("s");
    assert.equal(ready.preview?.status, "ready");
    assert.equal(ready.preview?.attempt, oldAttempt);
    assert.equal(
      f.docker.calls.filter(
        (args) => args[0] === "exec" && args.at(-1) === "build",
      ).length,
      1,
    );
    await restarted.stopPreviewChecks();
  } finally {
    await f.close();
  }
});

test(
  "a failed preview port cancels and drains sibling polls before returning or publishing failure",
  { timeout: 10_000 },
  async () => {
    for (const background of [false, true]) {
      const root = mkdtempSync(resolve(tmpdir(), "workbench-multi-preview-"));
      const docker = fakeDocker();
      let pendingArrived!: () => void,
        pendingClosed!: () => void,
        probeEntered!: () => void,
        retryEntered!: () => void,
        releaseProbe!: () => void,
        errorMade!: () => void;
      const pendingRequest = new Promise<void>(
        (done) => (pendingArrived = done),
      );
      const closedRequest = new Promise<void>((done) => (pendingClosed = done));
      const enteredProbe = new Promise<void>((done) => (probeEntered = done));
      const enteredRetry = new Promise<void>((done) => (retryEntered = done));
      const heldProbe = new Promise<void>((done) => (releaseProbe = done));
      const causalFailure = new Promise<void>((done) => (errorMade = done));
      let requests = 0,
        probes = 0,
        closed = false;
      const server = createServer((request, response) => {
        requests++;
        if (request.url === "/pending") {
          response.on("close", pendingClosed);
          pendingArrived();
        } else response.destroy();
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const services = [
        { port: 5173, target: origin + "/failed" },
        { port: 5174, target: origin + "/pending" },
        { port: 5175, target: origin + "/retry" },
        { port: 5176, target: origin + "/retry" },
      ];
      const runtime = new Runtime(
        { root, repositoryRoot: root, image: "fixture" },
        async (cmd, args, options) => {
          if (
            cmd === "docker" &&
            args[0] === "exec" &&
            services.some((s) => String(s.port) === args.at(-1))
          ) {
            probes++;
            if (closed) return { code: 1, stdout: "", stderr: "closed" };
            if (args.at(-1) === "5173") {
              await Promise.all([pendingRequest, enteredProbe, enteredRetry]);
              return { code: 3, stdout: "", stderr: "loopback listener" };
            }
            if (args.at(-1) === "5175") {
              probeEntered();
              await heldProbe;
            }
            if (args.at(-1) === "5176") retryEntered();
            return { code: 0, stdout: "", stderr: "" };
          }
          return docker.run(cmd, args, options);
        },
      );
      runtime.logs = async () => {
        errorMade();
        return [{ name: "preview.log", content: "original startup error" }];
      };
      try {
        const definition = {
          ...defaultDefinition(),
          start: "preview",
          ports: services.map((s) => s.port),
        };
        const base = await runtime.initialize("s", { repositories: [] } as any);
        runtime.save("s", {
          definition,
          baseRevision: base,
          revision: base,
          branch: "workbench/s",
          status: "ready",
          generation: 0,
          services,
          preview: { status: "starting", attempt: "multi-port" },
        });
        if (background) runtime.resumePreviewCheck("s");
        let finished = false;
        const waiting = (
          background
            ? runtime.waitForPreview("s")
            : runtime.awaitPreview("s", services, 3000)
        )
          .then(
            () => undefined,
            (error: Error) => error,
          )
          .then((error) => {
            finished = true;
            return error;
          });
        await causalFailure;
        await new Promise((done) => setImmediate(done));
        assert.equal(
          finished,
          false,
          "failure must wait for an in-flight sibling probe",
        );
        if (background)
          assert.equal(runtime.state("s")?.preview?.status, "starting");
        await closedRequest;
        releaseProbe();
        const error = await waiting;
        assert.match(
          error!.message,
          /Preview port 5173 listens only on loopback/,
        );
        assert.match(error!.message, /original startup error/);
        if (background) {
          assert.equal(runtime.state("s")?.preview?.status, "failed");
          await runtime.stopPreviewChecks();
          await runtime.sleep("s");
          await runtime.configure("s", {
            ...definition,
            variables: { GENERATION: "replacement" },
          });
        }
        const stopped = { requests, probes };
        await new Promise((done) => setTimeout(done, 650));
        assert.deepEqual(
          { requests, probes },
          stopped,
          "no orphan polls after failure or lifecycle changes",
        );
      } finally {
        closed = true;
        releaseProbe();
        await runtime.stopPreviewChecks();
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
);

test("watching servers skip only the initial refresh and still support explicit rebuilds", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-watch-build-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "fixture" },
      docker.run,
    );
    const definition = {
      ...defaultDefinition(),
      start: "preview",
      ports: [],
      refresh: "build",
      refreshOnPrepare: false,
    };
    const target = fixtureSession("s", definition);
    const first = await r.prepareChecked(target);
    assert.equal(first.error, undefined);
    assert.equal(
      docker.calls.filter((args) => args.at(-1) === "build").length,
      0,
    );
    await r.refreshPreview("s", true);
    assert.equal(
      docker.calls.filter((args) => args.at(-1) === "build").length,
      1,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setup snapshots reuse ignored dependencies only for the same project, image and input contents", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-setup-cache-"));
  const docker = fakeDocker();
  const installed: string[] = [];
  const images = new Map<string, string>();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    async (cmd, args, options) => {
      if (cmd === "docker" && args[0] === "run" && args.includes("-d"))
        images.set(
          args[args.indexOf("--name") + 1],
          args.includes("different-image") ? "sha256:new" : "sha256:original",
        );
      if (
        cmd === "docker" &&
        args[0] === "inspect" &&
        args.includes("{{.Image}}")
      )
        return { code: 0, stdout: images.get(args.at(-1)!) || "", stderr: "" };
      if (cmd === "docker" && args[0] === "exec" && args.at(-1) === "install") {
        const id = args[1].replace(/^workbench-/, "").replace(/-runtime$/, "");
        installed.push(id);
        const dependencies = resolve(r.repo(id), "node_modules");
        mkdirSync(dependencies, { recursive: true });
        writeFileSync(resolve(dependencies, "installed"), "cached package");
      }
      return docker.run(cmd, args, options);
    },
  );
  mockSetupInputs(t, r);
  const definition = {
    ...defaultDefinition(),
    setup: "install",
    ports: [],
    setupCache: { inputs: ["lock.txt"], directories: ["node_modules"] },
  };
  const initialize = async (id: string, lock = "v1") => {
    const base = await r.initialize(id, { repositories: [] } as any);
    writeFileSync(resolve(r.repo(id), "lock.txt"), lock);
    r.save(id, {
      definition,
      baseRevision: base,
      revision: base,
      branch: `workbench/${id}`,
      status: "sleeping",
      generation: 0,
      services: [],
    });
  };
  try {
    for (const id of ["one", "two", "changed", "other"])
      await initialize(id, id === "changed" ? "v2" : "v1");
    assert.equal(
      (await r.prepareChecked(fixtureSession("one", definition))).error,
      undefined,
    );
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one"]);
    assert.equal(
      readFileSync(resolve(r.repo("two"), "node_modules", "installed"), "utf8"),
      "cached package",
    );
    assert.equal(
      (await r.prepareChecked(fixtureSession("changed", definition))).error,
      undefined,
    );
    assert.equal(
      (
        await r.prepareChecked(
          fixtureSession("other", definition, { id: "other-project" }),
        )
      ).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other"]);
    // Losing a warm container must recreate it before inspecting its image.
    docker.containers.delete(r.name("two"));
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other"]);
    writeFileSync(resolve(r.repo("two"), "lock.txt"), "v3");
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other", "two"]);
    await r.configure("two", { ...definition, image: "different-image" });
    assert.ok(!existsSync(resolve(r.directory("two"), "setup.done")));
    assert.equal(
      (await r.prepareChecked(fixtureSession("two", definition))).error,
      undefined,
    );
    assert.deepEqual(installed, ["one", "changed", "other", "two", "two"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deferred preview failure retains a usable workspace and its causal error", async () => {
  const f = await deferredPreviewFixture();
  try {
    const originalWait = f.runtime.awaitPreview.bind(f.runtime);
    f.runtime.awaitPreview = async () => {
      throw new Error("Preview process exited before port 5173 opened");
    };
    const prepared = await f.runtime.prepareChecked(
      fixtureSession("s", f.definition),
      undefined,
      undefined,
      { deferPreview: true },
    );
    assert.equal(prepared.error, undefined);
    await assert.rejects(
      f.runtime.waitForPreview("s"),
      /Preview process exited/,
    );
    assert.equal(f.runtime.state("s")?.status, "ready");
    assert.equal(f.runtime.state("s")?.preview?.status, "failed");
    f.runtime.awaitPreview = originalWait;
    f.open();
    assert.equal(
      (await f.runtime.prepareChecked(fixtureSession("s", f.definition))).state
        .preview?.status,
      "ready",
    );
  } finally {
    await f.close();
  }
});

test("setup cache rejects tracked source and unsafe inputs and never caches a failed setup", async (t) => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-cache-boundary-"));
  const docker = fakeDocker();
  const r = new Runtime(
    { root, repositoryRoot: root, image: "fixture" },
    async (cmd, args, options) => {
      if (cmd === "docker" && args.at(-1) === "fail")
        return { code: 1, stdout: "", stderr: "setup failed" };
      return docker.run(cmd, args, options);
    },
  );
  mockSetupInputs(t, r);
  const definition = {
    ...defaultDefinition(),
    setup: "fail",
    ports: [],
    setupCache: { inputs: ["lock.txt"], directories: ["node_modules"] },
  };
  try {
    const base = await r.initialize("s", { repositories: [] } as any);
    writeFileSync(resolve(r.repo("s"), "lock.txt"), "v1");
    r.save("s", {
      definition,
      baseRevision: base,
      revision: base,
      branch: "workbench/s",
      status: "sleeping",
      generation: 0,
      services: [],
    });
    const failed = await r.prepareChecked(fixtureSession("s", definition));
    assert.match(failed.error!, /setup failed/);
    assert.ok(!existsSync(resolve(r.directory("s"), "setup.done")));
    const linked = resolve(r.repo("s"), "lock-link");
    symlinkSync("lock.txt", linked);
    await r.configure("s", {
      ...definition,
      setupCache: { ...definition.setupCache, inputs: ["lock-link"] },
    });
    assert.match(
      (await r.prepareChecked(fixtureSession("s", definition))).error!,
      /unsafe/i,
    );
    await r.configure("s", {
      ...definition,
      setupCache: { ...definition.setupCache, directories: ["source"] },
    });
    mkdirSync(resolve(r.repo("s"), "source"));
    writeFileSync(resolve(r.repo("s"), "source", "code.txt"), "tracked source");
    await r.git("s", ["add", "source"]);
    assert.match(
      (await r.prepareChecked(fixtureSession("s", definition))).error!,
      /wholly ignored/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a runtime that published the session's address itself is replaced so the door can listen there", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-door-migration-"));
  try {
    const docker = fakeDocker();
    let legacy = false;
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (
          cmd === "docker" &&
          args[0] === "inspect" &&
          args.includes("{{json .HostConfig.PortBindings}}")
        ) {
          docker.calls.push(args);
          if (!docker.containers.has(args.at(-1)!))
            return { code: 1, stdout: "", stderr: "No such object" };
          return {
            code: 0,
            stdout: `{"5173/tcp":[{"HostIp":"127.0.0.1","HostPort":"${legacy ? "41000" : ""}"}]}`,
            stderr: "",
          };
        }
        return docker.run(cmd, args, options);
      },
    );
    const definition = { ...defaultDefinition(), ports: [5173] };
    const removals = () =>
      docker.calls.filter(
        (a) => a[0] === "rm" && a.at(-1) === "workbench-one-runtime",
      ).length;
    await r.prepareChecked(fixtureSession("one", definition));
    assert.equal(removals(), 0);
    // Created before the door: the stable port is bound by Docker itself.
    // It is replaced when the session next wakes.
    legacy = true;
    await r.sleep("one");
    await r.prepareChecked(fixtureSession("one", definition));
    assert.equal(removals(), 1);
    assert.equal(
      docker.calls.filter(
        (a) => a[0] === "run" && a.includes("workbench-one-runtime"),
      ).length,
      2,
    );
    legacy = false;
    await r.sleep("one");
    await r.prepareChecked(fixtureSession("one", definition));
    assert.equal(removals(), 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("archived sessions give back containers, network, built image and data not saved as project data", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-release-archive-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      docker.run,
    );
    const service = (name: string, volume?: string) => ({
      name,
      image: "postgres:17",
      port: 5432,
      environment: {},
      ...(volume && { volume }),
    });
    const definition = {
      ...defaultDefinition(),
      ports: [],
      volumes: [{ name: "home", mount: "/data" }],
      services: [service("db", "db"), service("cache")],
      engine: true,
      seed: "node seed.js",
    };
    const session = (id: string) =>
      fixtureSession(id, definition, { allowContainerEngine: true });
    assert.equal((await r.prepareChecked(session("one"))).error, undefined);
    // Every session resource names this installation.
    const [, installation] = r.sessionLabels("one");
    assert.ok(docker.started("workbench-one-runtime")!.includes(installation));
    assert.ok(docker.started("workbench-one-db")!.includes(installation));
    for (const volume of ["data-home", "data-db", "engine-shared"])
      assert.ok(docker.volumes.has(`workbench-one-${volume}`), volume);
    // A running runtime is never released.
    assert.equal(await r.releaseArchive("one"), false);
    await r.sleep("one");
    r.save("one", {
      ...r.state("one")!,
      definition: {
        ...r.state("one")!.definition,
        build: { dockerfile: "Dockerfile", context: "." },
      },
    });
    docker.calls.length = 0;
    assert.equal(await r.releaseArchive("one"), true);
    for (const container of ["runtime", "engine", "db", "cache"])
      assert.ok(!docker.containers.has(`workbench-one-${container}`));
    const commands = docker.calls.map((a) => a.join(" "));
    // Removing a container also removes the unnamed volumes its image declared.
    assert.ok(commands.includes("rm -fv workbench-one-cache"));
    assert.ok(commands.includes("network rm workbench-one-network"));
    assert.ok(commands.includes("image rm workbench-one-image"));
    for (const volume of ["data-home", "data-db", "engine-shared"])
      assert.ok(!docker.volumes.has(`workbench-one-${volume}`), volume);
    // Released once; restoring recreates everything, and the seed runs again.
    docker.calls.length = 0;
    assert.equal(await r.releaseArchive("one"), false);
    assert.equal(docker.calls.length, 0);
    r.save("one", { ...r.state("one")!, definition });
    assert.equal((await r.prepareChecked(session("one"))).error, undefined);
    assert.ok(docker.containers.has("workbench-one-runtime"));
    assert.ok(docker.volumes.has("workbench-one-data-home"));
    assert.ok(
      docker.calls.some((a) => a[0] === "exec" && a.at(-1) === "node seed.js"),
    );
    assert.equal(r.state("one")!.releasedArchive, undefined);
    // A session released before data was released too is released again.
    await r.sleep("one");
    r.save("one", { ...r.state("one")!, released: true } as any);
    assert.equal(await r.releaseArchive("one"), true);
    assert.ok(!docker.volumes.has("workbench-one-data-home"));
    // A volume Docker refuses to remove is tried again on the next pass.
    const busy = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) =>
        args.join(" ") === "volume rm workbench-one-data-home"
          ? { code: 1, stdout: "", stderr: "volume is in use" }
          : docker.run(cmd, args, options),
    );
    r.save("one", { ...r.state("one")!, releasedArchive: undefined });
    assert.equal(await busy.releaseArchive("one"), false);
    assert.equal(busy.state("one")!.releasedArchive, undefined);
    // Saved project data is never part of a session's release.
    docker.volumes.add("workbench-project-project-1-abc-data-home");
    await r.prepareChecked(
      fixtureSession("two", definition, {
        allowContainerEngine: true,
        data: { snapshot: "abc", volumes: ["home"] },
      }),
    );
    await r.sleep("two");
    assert.equal(await r.releaseArchive("two"), true);
    assert.ok(!docker.volumes.has("workbench-two-data-home"));
    assert.ok(docker.volumes.has("workbench-project-project-1-abc-data-home"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("data volumes a changed definition no longer declares are removed", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-configure-volumes-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      docker.run,
    );
    const definition = {
      ...defaultDefinition(),
      ports: [],
      volumes: [
        { name: "home", mount: "/data" },
        { name: "old", mount: "/old" },
      ],
    };
    await r.prepareChecked(fixtureSession("one", definition));
    assert.ok(docker.volumes.has("workbench-one-data-old"));
    await r.configure("one", {
      ...definition,
      volumes: [{ name: "home", mount: "/data" }],
    });
    assert.ok(!docker.volumes.has("workbench-one-data-old"));
    assert.ok(docker.volumes.has("workbench-one-data-home"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("the orphan sweep removes only this installation's resources of sessions that no longer exist", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-orphans-"));
  try {
    const calls: string[][] = [];
    let r: Runtime;
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (cmd !== "docker") return command(cmd, args, options);
        calls.push(args);
        const mine = r.sessionLabels("x")[1].split("=")[1];
        const listing: Record<string, string[]> = {
          ps: ["workbench-gone-runtime\tgone", "workbench-one-runtime\tone"],
          "network ls": [
            "workbench-gone-network\tgone",
            "workbench-one-network\tone",
            "unrelated\tgone",
          ],
          "image ls": ["workbench-gone-image", "workbench-one-image"],
          "volume ls": [
            `workbench-gone-data-home\tgone\t${mine}`,
            "workbench-elsewhere-data-home\telsewhere\tother",
            "workbench-legacy-data-home\tlegacy\t",
            `workbench-one-data-home\tone\t${mine}`,
            "workbench-one-data-old\tone\t",
            `workbench-one-engine-shared\tone\t${mine}`,
          ],
        };
        const key = args[0] === "ps" ? "ps" : `${args[0]} ${args[1]}`;
        return ok((listing[key] ?? []).join("\n"));
      },
    );
    mkdirSync(r.directory("one"), { recursive: true });
    r.save("one", {
      definition: {
        ...defaultDefinition(),
        volumes: [{ name: "home", mount: "/data" }],
      },
      baseRevision: "a",
      revision: "a",
      branch: "b",
      services: [],
      generation: 0,
      status: "sleeping",
    });
    const removed = await r.releaseOrphans();
    assert.deepEqual(removed.sort(), [
      "workbench-gone-data-home",
      "workbench-gone-image",
      "workbench-gone-network",
      "workbench-gone-runtime",
      "workbench-one-data-old",
    ]);
    const [, installation] = r.sessionLabels("x");
    for (const list of calls.filter(
      (a) =>
        ["ps", "network", "image"].includes(a[0]) && a.includes("--filter"),
    ))
      assert.ok(list.includes(`label=${installation}`), list.join(" "));
    calls.length = 0;
    await r.pruneImages();
    assert.deepEqual(
      calls.slice(0, 2).map((a) => a.join(" ")),
      [
        `image prune --force --filter label=${installation}`,
        "image prune --force --filter label=workspace.agent-revision",
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("unused engine images, their CLI copies and retired agent base images are removed", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-prune-images-"));
  try {
    const calls: string[] = [];
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (cmd !== "docker") return command(cmd, args, options);
        const call = args.join(" ");
        calls.push(call);
        const current = `workbench-engine-cli-${hash(defaultEngineImage).slice(0, 12)}`;
        if (call.startsWith("volume ls"))
          return {
            code: 0,
            stdout: [
              `${current}\t${defaultEngineImage}`,
              "workbench-engine-cli-aaaaaaaaaaaa\tdocker:27.0.0-dind",
              "workbench-engine-cli-bbbbbbbbbbbb\tdocker:26.0.0-dind",
              "workbench-engine-cli-cccccccccccc\t",
              "unrelated-workbench-engine-cli-x\tdocker:25.0.0-dind",
            ].join("\n"),
            stderr: "",
          };
        // A session engine still uses the CLI copied from 26.0.0.
        if (call === "volume rm workbench-engine-cli-bbbbbbbbbbbb")
          return { code: 1, stdout: "", stderr: "volume is in use" };
        return { code: 0, stdout: "", stderr: "" };
      },
    );
    await r.pruneImages();
    const removals = calls.filter((c) => / rm /.test(` ${c} `));
    assert.deepEqual(removals, [
      "volume rm workbench-engine-cli-aaaaaaaaaaaa",
      "image rm docker:27.0.0-dind",
      "volume rm workbench-engine-cli-bbbbbbbbbbbb",
      // A CLI copy from before images were recorded names no image.
      "volume rm workbench-engine-cli-cccccccccccc",
      "image rm golang:1.25.14-bookworm",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("archived projects' caches are released; other projects' caches stay", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-release-caches-"));
  try {
    const docker = fakeDocker();
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) =>
        args[0] === "volume" && args[1] === "ls"
          ? {
              code: 0,
              stdout: [...docker.volumes]
                .map(
                  (v) =>
                    `${v}\t${/^workbench-cache-(project-\d)-/.exec(v)?.[1] ?? ""}`,
                )
                .join("\n"),
              stderr: "",
            }
          : docker.run(cmd, args, options),
    );
    await r.cacheArgs("project-1", ["bazel"]);
    await r.cacheArgs("project-2");
    assert.deepEqual(await r.releaseCaches([]), []);
    const removed = await r.releaseCaches(["project-1"]);
    assert.ok(removed.includes("workbench-cache-project-1-bazel"));
    assert.ok(removed.includes("workbench-cache-project-1-toolchains"));
    assert.ok(removed.every((v) => v.startsWith("workbench-cache-project-1-")));
    assert.ok(![...docker.volumes].some((v) => v.includes("project-1")));
    assert.ok(docker.volumes.has("workbench-cache-project-2-npm"));
    // The volumes carry the project they belong to.
    assert.ok(
      docker.calls.some(
        (a) =>
          a[1] === "create" &&
          a.includes("workbench.cache=project-2") &&
          a.at(-1) === "workbench-cache-project-2-npm",
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("runtimes get an executable /tmp, and a runtime from before it is replaced once", async () => {
  // Docker adds noexec to a tmpfs unless exec is explicit.
  assert.match(projectTmpfs, /^\/tmp:rw,exec,nosuid,nodev,size=\d+m$/);
  assert.doesNotMatch(projectTmpfs, /noexec/);
  const root = mkdtempSync(resolve(tmpdir(), "workbench-tmpfs-runtime-"));
  try {
    const docker = fakeDocker();
    let tmpfs = '{"/tmp":"rw,nosuid,noexec,size=512m"}';
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) =>
        args[0] === "inspect" &&
        args.includes("{{json .HostConfig.Tmpfs}}") &&
        docker.containers.has(args.at(-1)!)
          ? { code: 0, stdout: tmpfs, stderr: "" }
          : docker.run(cmd, args, options),
    );
    const definition = { ...defaultDefinition(), ports: [] };
    await r.prepareChecked(fixtureSession("one", definition));
    const run = docker.started("workbench-one-runtime")!;
    assert.equal(run[run.indexOf("--tmpfs") + 1], projectTmpfs);
    await r.sleep("one");
    docker.calls.length = 0;
    await r.prepareChecked(fixtureSession("one", definition));
    const replaced = () =>
      docker.calls.some((a) => a.join(" ") === "rm -fv workbench-one-runtime");
    assert.ok(replaced());
    assert.ok(docker.started("workbench-one-runtime"));
    const current = `{"/tmp":"${projectTmpfs.slice(5)}"}`;
    tmpfs = current;
    await r.sleep("one");
    docker.calls.length = 0;
    await r.prepareChecked(fixtureSession("one", definition));
    assert.ok(!replaced());
    // A ready, running runtime from before is replaced rather than reused,
    // by a turn's preparation and by manual control alike.
    tmpfs = '{"/tmp":"rw,nosuid,noexec,size=512m"}';
    assert.equal(r.state("one")!.status, "ready");
    docker.calls.length = 0;
    await r.prepareChecked(fixtureSession("one", definition));
    assert.ok(replaced());
    assert.ok(docker.started("workbench-one-runtime"));
    docker.calls.length = 0;
    await r.prepareManual(fixtureSession("one", definition));
    assert.ok(replaced());
    // A current running runtime is reused as before.
    tmpfs = current;
    docker.calls.length = 0;
    await r.prepareChecked(fixtureSession("one", definition));
    await r.prepareManual(fixtureSession("one", definition));
    assert.ok(!replaced());
    assert.equal(docker.started("workbench-one-runtime"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("the test command runs bounded in the runtime container, and a passing run is reused until the code or definition changes", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-validate-"));
  try {
    const docker = fakeDocker();
    const runs: string[][] = [];
    let reply = { code: 0, stdout: "ok", stderr: "" };
    const r = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      async (cmd, args, options) => {
        if (args[0] === "exec" && args.includes("validate")) {
          runs.push(args);
          return reply;
        }
        return docker.run(cmd, args, options);
      },
    );
    const definition = {
      ...defaultDefinition(),
      ports: [],
      test: "go test ./...",
    };
    await r.prepareChecked(fixtureSession("one", definition));
    const first = await r.validate("one", { timeoutMs: 90_000 });
    assert.equal(first.status, "passed");
    assert.equal(runs.length, 1);
    // The container's own user, variables and /repo; the bound applies inside.
    assert.deepEqual(runs[0].slice(0, 4), [
      "exec",
      "workbench-one-runtime",
      "sh",
      "-c",
    ]);
    assert.match(runs[0][4], /exec timeout -k 10 "\$1" sh -c "\$2"/);
    assert.deepEqual(runs[0].slice(5), ["validate", "90", "go test ./..."]);
    assert.match(
      readFileSync(
        resolve(r.directory("one"), "logs", "validation.log"),
        "utf8",
      ),
      /\$ go test \.\/\.\.\.\nok/,
    );
    // Nothing changed: the passing run is reused.
    const again = await r.validate("one");
    assert.equal(again.cached, true);
    assert.equal(runs.length, 1);
    // Changed code runs it again.
    writeFileSync(resolve(r.repo("one"), "main.go"), "package main\n");
    reply = { code: 1, stdout: "", stderr: "permission denied" };
    const failed = await r.validate("one");
    assert.equal(failed.status, "failed");
    assert.equal(failed.code, 1);
    assert.match(failed.output, /permission denied/);
    assert.equal(runs.length, 2);
    // A failure is never reused.
    reply = { code: 0, stdout: "ok", stderr: "" };
    assert.equal((await r.validate("one")).cached, undefined);
    assert.equal(runs.length, 3);
    assert.equal((await r.validate("one")).cached, true);
    // A changed test command runs again.
    await r.configure("one", { ...definition, test: "go test ./pkg/..." });
    await r.validate("one");
    assert.equal(runs.length, 4);
    assert.equal(runs[3].at(-1), "go test ./pkg/...");
    // So does a changed start, rebuild or initial-rebuild setting, which
    // the test may exercise; the idle timeout does not.
    await r.validate("one");
    assert.equal(runs.length, 4);
    const changes = [
      { start: "go run ./cmd/server" },
      { start: "go run ./cmd/server", refresh: "go build ./..." },
      {
        start: "go run ./cmd/server",
        refresh: "go build ./...",
        refreshOnPrepare: false,
      },
    ];
    for (const [i, change] of changes.entries()) {
      await r.configure("one", {
        ...definition,
        test: "go test ./pkg/...",
        ...change,
      });
      await r.validate("one");
      assert.equal(runs.length, 5 + i);
    }
    await r.configure("one", {
      ...definition,
      test: "go test ./pkg/...",
      ...changes[2],
      idleMinutes: 5,
    });
    assert.equal((await r.validate("one")).cached, true);
    assert.equal(runs.length, 7);
    reply = { code: 124, stdout: "", stderr: "" };
    writeFileSync(resolve(r.repo("one"), "main.go"), "package main\n\n");
    assert.equal((await r.validate("one")).status, "timed_out");
    // A caller asking about a definition the session no longer has gets no
    // result: the check and the run happen under the session lock.
    const asked = { ...definition, test: "false" };
    const ran = runs.length;
    await r.configure("one", { ...definition, test: "true" });
    const stale = await r.validate("one", { definition: asked });
    assert.equal(stale.status, "superseded");
    assert.equal(runs.length, ran);
    await r.configure("one", asked);
    reply = { code: 1, stdout: "", stderr: "" };
    assert.equal(
      (await r.validate("one", { definition: asked })).status,
      "failed",
    );
    assert.equal(runs.at(-1)!.at(-1), "false");
    await r.configure("one", { ...definition, test: "" });
    assert.equal((await r.validate("one")).status, "skipped");
    assert.equal(runs.length, 9);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("new runtimes and backing services share the worker pids limit", async () => {
  for (const limit of [undefined, 2048]) {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-pids-"));
    const docker = fakeDocker();
    try {
      const runtime = new Runtime(
        {
          root,
          repositoryRoot: root,
          image: "fixture",
          containerPidsLimit: limit,
        },
        docker.run,
      );
      const definition = {
        ...defaultDefinition(),
        ports: [],
        services: [{ name: "db", image: "postgres", environment: {} }],
      };
      const result = await runtime.prepareChecked(
        fixtureSession("s", definition),
      );
      assert.equal(result.error, undefined);
      for (const role of ["runtime", "db"]) {
        const args = docker.started(`workbench-s-${role}`)!;
        assert.deepEqual(
          args.filter((arg) => arg.startsWith("--pids-limit=")),
          [`--pids-limit=${limit ?? 1024}`],
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
