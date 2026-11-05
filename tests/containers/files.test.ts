import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { Runtime, runtimeUser } from "../../server/runtime.ts";
import { sessionFile } from "../../server/files.ts";
import { command } from "../../server/execution.ts";
import { sessionFileBoundary, sessionFileRace } from "../session-files.ts";

const image = process.env.AGENT_IMAGE || "workspace-agent:local";
const helper = { image, user: runtimeUser };
function runtime(name: string) {
  return async (repo: string) => {
    const result = await command("docker", [
      "run",
      "-d",
      "--name",
      name,
      "--user",
      runtimeUser,
      "--network=none",
      "--read-only",
      "--mount",
      `type=bind,src=${repo},dst=/repo`,
      "--entrypoint",
      "sleep",
      image,
      "infinity",
    ]);
    assert.equal(result.code, 0, result.stderr);
    return name;
  };
}

test("runtime file reads and writes reject traversal and stale writes through the installed helper", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-files-"));
  const r = new Runtime({ root, repositoryRoot: root, image });
  const id = `files-${randomUUID()}`;
  try {
    mkdirSync(r.repo(id), { recursive: true });
    writeFileSync(resolve(r.repo(id), "file.txt"), "original");
    await runtime(r.name(id))(r.repo(id));
    await assert.rejects(r.read(id, "../file.txt"));
    await assert.rejects(r.read(id, ".git/config"));
    assert.throws(() => r.directory("../other"));
    const old = await r.read(id, "file.txt");
    await assert.rejects(
      r.write(id, "file.txt", "binary\u0000content", old.version),
    );
    assert.equal(
      readFileSync(resolve(r.repo(id), "file.txt"), "utf8"),
      "original",
    );
    await r.write(id, "file.txt", "changed", old.version);
    await assert.rejects(r.write(id, "file.txt", "stale", old.version));
    assert.equal((await r.read(id, "file.txt")).content, "changed");
  } finally {
    await command("docker", ["rm", "-f", r.name(id)]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("installed file helper rejects .git aliases, links, binary and stale writes", async () => {
  await sessionFileBoundary(helper, runtime(`workbench-files-${randomUUID()}`));
});

test("installed file helper never follows a concurrently swapped directory link", async () => {
  await sessionFileRace(50, helper, runtime(`workbench-files-${randomUUID()}`));
});

test("file helper falls back to a disposable container and preserves causal failures", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-files-fallback-"));
  try {
    writeFileSync(resolve(root, "file.txt"), "fallback");
    const file = await sessionFile(root, "file.txt", undefined, {
      ...helper,
      runtime: "missing-runtime",
    });
    assert.equal(file.content, "fallback");
    await assert.rejects(
      sessionFile(root, "file.txt", undefined, {
        ...helper,
        image: "missing-image",
        runtime: "missing-runtime",
      }),
      /operation failed: .*missing-image/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// POSIX hosts also exercise the native openat path; Windows uses the same
// script in Linux because its kernel cannot provide openat/O_NOFOLLOW.
if (process.platform !== "win32") {
  test("native file helper rejects .git aliases, links, binary and stale writes", () =>
    sessionFileBoundary());
  test("native file helper never follows a concurrently swapped directory link", () =>
    sessionFileRace(200));
}

test("Workspace code helper reads live source in a read-only installed helper container", async () => {
  const { sessionCode } = await import("../../server/files.ts");
  const { codeQuerySchema } = await import("../../server/protocol.ts");
  const root = mkdtempSync(resolve(tmpdir(), "workbench-code-helper-"));
  try {
    writeFileSync(resolve(root, "new.ts"), "untracked needle\n");
    const read = await sessionCode(
      root,
      codeQuerySchema.parse({ action: "read", path: "new.ts" }),
      helper,
    );
    assert.equal(read.content, "untracked needle\n");
    const search = await sessionCode(
      root,
      codeQuerySchema.parse({
        action: "search",
        path: "new.ts",
        query: "needle",
      }),
      helper,
    );
    assert.equal((search.matches as any[])[0].line, 1);
    const tree = await sessionCode(
      root,
      codeQuerySchema.parse({ action: "tree" }),
      helper,
    );
    assert.ok((tree.entries as any[]).some((e) => e.path === "new.ts"));
    assert.equal(
      readFileSync(resolve(root, "new.ts"), "utf8"),
      "untracked needle\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
