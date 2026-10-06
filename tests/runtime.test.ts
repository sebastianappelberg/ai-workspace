import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Runtime, hash } from "../server/runtime.ts";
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
