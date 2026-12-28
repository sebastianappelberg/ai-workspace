import test from "node:test";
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
  mkdtempDisposableSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Runtime } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";
import { sourceFor } from "./source-fixture.ts";

test("checkpoints restore code without resetting backing database state", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-checkpoints-"),
  );
  const root = rootDir.path;
  const r = new Runtime({ root, repositoryRoot: root, image: "test" });
  const base = await r.initialize("session");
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
});

test("scratch checkout initialization resumes after interruption without losing files", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-init-retry-"),
  );
  const root = rootDir.path;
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
    await assert.rejects(r.initialize(step), /Worker stopped/);
    writeFileSync(resolve(r.repo(step), "notes.txt"), "keep this\n");
    const revision = await r.initialize(step);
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
    assert.equal(await r.initialize(step), revision);
    assert.equal(
      readFileSync(resolve(r.repo(step), "README.md"), "utf8"),
      "owner edits\n",
    );
  }
});

test("source checkout recovers a config lock left during origin registration", async () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-origin-"));
  const r = new Runtime({
    root: dir.path,
    repositoryRoot: dir.path,
    image: "test",
  });
  const revision = await r.initialize("source");
  const gitDir = resolve(r.directory("session"), "git");
  const lock = resolve(gitDir, "config.lock");
  const source = {
    target: { remote: String.raw`C:\work\notes #1\vault.git` },
    async mirror(): Promise<never> {
      throw new Error("The existing clone should be reused");
    },
  };
  // The clone finished, but Git was stopped while writing the new config.
  const clone = await r.run("git", [
    "clone",
    "--bare",
    resolve(r.directory("source"), "git"),
    gitDir,
  ]);
  assert.equal(clone.code, 0, clone.stderr);
  writeFileSync(lock, "partial config");
  assert.equal(await r.initialize("session", source), revision);
  assert.equal(
    await r.git("session", ["config", "--get-all", "remote.origin.url"]),
    source.target.remote,
  );
  assert.equal(
    await r.git("session", ["branch", "--show-current"]),
    "workbench/session",
  );
  assert.ok(existsSync(resolve(r.repo("session"), "README.md")));

  // An initialized session's lock may belong to another Git operation.
  writeFileSync(lock, "in use");
  assert.equal(await r.initialize("session", source), revision);
  assert.equal(readFileSync(lock, "utf8"), "in use");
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
      sources: [
        {
          id: "repo",
          name: "source",
          profile: "git_source",
          remote: pathToFileURL(source).href,
        },
      ],
    } as any;
    await r.initialize("session", sourceFor(r, project, "repo", "token"));
    assert.equal(
      readFileSync(resolve(r.repo("session"), "hello.txt"), "utf8"),
      "from source\n",
    );
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  }
});

test("independent review uses an immutable snapshot when the live application changes files", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-review-"));
  const root = rootDir.path;
  const r = new Runtime({ root, repositoryRoot: root, image: "fixture" }),
    base = await r.initialize("session");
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
});

test("source listing respects Git ignores, retains untracked source and tracked ignored files, and never follows links", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-source-list-"),
  );
  const root = rootDir.path;
  const r = new Runtime({ root, repositoryRoot: root, image: "fixture" });
  await r.initialize("session");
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
});

test("unchanged checkpoints retain the revision while real edits get descriptive commits", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-commit-subject-"),
  );
  const root = rootDir.path;
  const r = new Runtime({ root, repositoryRoot: root, image: "fixture" });
  const base = await r.initialize("session");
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
});

test("checkpoints on Windows hosts keep executable modes the filesystem cannot show", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-file-mode-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "fixture" });
    const base = await r.initialize("session");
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
    await r.initialize("s");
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
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-review-retry-"),
  );
  const root = rootDir.path;
  const r = new Runtime({ root, repositoryRoot: root, image: "fixture" }),
    base = await r.initialize("session");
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
});

test("checkpoints are labelled by the commit they create, or by the moment when nothing changed", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-labels-"));
  const root = rootDir.path;
  const r = new Runtime({ root, repositoryRoot: root, image: "test" });
  const base = await r.initialize("session");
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
  // The base the checkpoint was taken on travels with it, so restoring brings it back.
  assert.deepEqual(start, {
    revision: base,
    label: "Session start",
    baseRevision: base,
  });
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
});

test("new sessions clone a shared mirror and fetch only upstream changes", async () => {
  using rootDir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-mirror-"));
  const root = rootDir.path;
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
    (await command("git", ["init", "-q", "-b", "main"], { cwd: source })).code,
    0,
  );
  await commit("first.txt");
  const remote = pathToFileURL(source).href;
  const project = {
    sources: [{ id: "repo", name: "s", remote }],
  } as any;
  await r.initialize("first", sourceFor(r, project, "repo", "token"));
  await commit("second.txt");
  await r.initialize("second", sourceFor(r, project, "repo", "token"));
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
  await r.initialize("third", sourceFor(r, project, "repo", "token"));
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
});
