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
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Runtime, hash } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { parseProvider, reviewVerdict } from "../server/providers.ts";
import { defaultDefinition } from "../shared/types.ts";
import { definitionSchema } from "../server/validation.ts";
test("file boundary rejects traversal, git writes, symlinks, special files and stale writes", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-files-"));
  try {
    const runtime = new Runtime({ root, repositoryRoot: root, image: "test" });
    mkdirSync(runtime.repo("session"), { recursive: true });
    writeFileSync(resolve(runtime.repo("session"), "file.txt"), "original");
    symlinkSync("/etc", resolve(runtime.repo("session"), "escape"));
    assert.throws(() => runtime.read("session", "../file.txt"));
    assert.throws(() => runtime.read("session", "escape/passwd"));
    assert.throws(() => runtime.read("session", ".git/config"));
    assert.throws(() => runtime.directory("../other"));
    const old = runtime.read("session", "file.txt");
    await runtime.write("session", "file.txt", "changed", old.version);
    await assert.rejects(
      runtime.write("session", "file.txt", "stale", old.version),
    );
    assert.equal(runtime.read("session", "file.txt").content, "changed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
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
        async (_cmd, args) => {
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
      mkdirSync(r.repo("session"), { recursive: true });
      r.save("session", {
        definition,
        baseRevision: "base",
        revision: "base",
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
      assert.equal(result.state.baseRevision, "base");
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
test("editor rejects hard links and binary writes without changing files", async () => {
  const fs = await import("node:fs");
  const root = mkdtempSync(resolve(tmpdir(), "workbench-links-"));
  try {
    const r = new Runtime({ root, repositoryRoot: root, image: "fixture" });
    mkdirSync(r.repo("session"), { recursive: true });
    const target = resolve(r.repo("session"), "file.txt");
    writeFileSync(target, "original");
    const old = r.read("session", "file.txt");
    await assert.rejects(
      r.write("session", "file.txt", "binary\u0000content", old.version),
    );
    assert.equal(readFileSync(target, "utf8"), "original");
    fs.linkSync(target, resolve(r.repo("session"), "hardlink.txt"));
    assert.throws(() => r.read("session", "hardlink.txt"));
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
