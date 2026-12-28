import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { sessionFile } from "../../server/files.ts";
import { stopChild } from "../../server/child-process.ts";
import { command } from "../../server/execution.ts";

export async function sessionFileBoundary(
  helper?: { image: string; user: string },
  /** Starts a runtime container mounting the checkout at /repo. */
  runtime?: (repo: string) => Promise<string>,
) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-session-file-"));
  mkdirSync(resolve(root, "repo"));
  const container = helper && {
    ...helper,
    runtime: await runtime?.(resolve(root, "repo")),
  };
  const read = (path: string) =>
    sessionFile(resolve(root, "repo"), path, undefined, container);
  const write = (path: string, content: string, version: string) =>
    sessionFile(resolve(root, "repo"), path, { content, version }, container);
  try {
    const repo = resolve(root, "repo");
    mkdirSync(resolve(repo, "dir"));
    mkdirSync(resolve(repo, ".git"));
    writeFileSync(resolve(repo, ".git", "config"), "secret");
    writeFileSync(resolve(repo, "dir", "file.txt"), "original");
    symlinkSync("/etc", resolve(repo, "escape"));
    symlinkSync("dir/file.txt", resolve(repo, "link.txt"));
    for (const path of [
      "../x",
      ".git/config",
      ".GIT/config",
      ".Git./config",
      ".git /config",
      "GIT~1/config",
      "dir//file.txt",
      "dir\\file.txt",
    ])
      await assert.rejects(read(path), /Invalid session path/, path);
    for (const path of ["escape/passwd", "link.txt"])
      await assert.rejects(read(path), /unsafe|unlinked regular/, path);
    if (container)
      await assert.rejects(read("dir/file.txt:stream"), /Invalid session path/);
    linkSync(resolve(repo, "dir", "file.txt"), resolve(root, "outside"));
    await assert.rejects(read("dir/file.txt"), /unlinked regular/);
    rmSync(resolve(root, "outside"));
    const old = await read("dir/file.txt");
    assert.equal(old.content, "original");
    await assert.rejects(
      write("dir/file.txt", "binary\u0000content", old.version),
      /Invalid editor content/,
    );
    assert.equal(
      readFileSync(resolve(repo, "dir/file.txt"), "utf8"),
      "original",
    );
    await assert.rejects(read("missing.txt"), /File not found/);
    await write("dir/file.txt", "changed", old.version);
    await assert.rejects(
      write("dir/file.txt", "x", old.version),
      /File changed/,
    );
    await assert.rejects(
      write(".GIT/config", "x", "missing"),
      /Invalid session path/,
    );
    assert.equal(
      readFileSync(resolve(repo, ".git", "config"), "utf8"),
      "secret",
    );
    const created = await write("new/deep/file.txt", "new", "missing");
    assert.equal(
      readFileSync(resolve(repo, "new/deep/file.txt"), "utf8"),
      "new",
    );
    assert.equal((await read("new/deep/file.txt")).version, created.version);
    assert.deepEqual(
      readdirSync(resolve(repo, "dir")).filter((n) => n.startsWith(".")),
      [],
    );
    await assert.rejects(
      sessionFile(resolve(root, "absent"), "file.txt", undefined, helper),
      /unavailable or unsafe/,
    );
    assert.equal(existsSync(resolve(root, "absent")), false);
  } finally {
    if (container?.runtime)
      await command("docker", ["rm", "-f", container.runtime]);
    rmSync(root, { recursive: true, force: true });
  }
}

/** Reads never leave the checkout while a directory is swapped for a link. */
export async function sessionFileRace(
  reads: number,
  helper?: { image: string; user: string },
  runtime?: (repo: string) => Promise<string>,
) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-session-race-"));
  const repo = resolve(root, "repo");
  mkdirSync(resolve(repo, "dir"), { recursive: true });
  // A followed link exposes protected content even in a container that only
  // mounts /repo. An unmounted host sibling would make the race vacuous there.
  mkdirSync(resolve(repo, ".git", "outside"), { recursive: true });
  writeFileSync(resolve(repo, "dir", "file.txt"), "inside");
  writeFileSync(resolve(repo, ".git", "outside", "file.txt"), "outside");
  const container = helper && { ...helper, runtime: await runtime?.(repo) };
  const swapper = spawn(
    process.execPath,
    [
      "-e",
      `
    const fs = require('node:fs');
    let stage = 0;
    const timer = setInterval(() => {
      try {
        if (stage === 0) fs.renameSync('dir', 'real');
        else if (stage === 1) fs.symlinkSync('.git/outside', 'dir', 'dir');
        else if (stage === 2) fs.unlinkSync('dir');
        else fs.renameSync('real', 'dir');
        stage = (stage + 1) % 4;
      } catch (error) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      }
    }, 2);
    process.on('message', () => { clearInterval(timer); process.exitCode = 0; process.disconnect(); });
    process.send('ready');
  `,
    ],
    { cwd: repo, stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  try {
    await once(swapper, "message", { signal: AbortSignal.timeout(5000) });
    let inside = 0;
    for (let i = 0; i < reads; i++) {
      const result = await sessionFile(
        repo,
        "dir/file.txt",
        undefined,
        container,
      ).catch((error: Error) => error);
      if (result instanceof Error)
        assert.doesNotMatch(result.message, /outside/);
      else {
        assert.equal(result.content, "inside");
        inside++;
      }
    }
    assert.ok(inside > 0, "some reads complete between swaps");
  } finally {
    await stopChild(swapper, { graceMs: 1000 });
    if (container?.runtime)
      await command("docker", ["rm", "-f", container.runtime]);
    rmSync(root, { recursive: true, force: true });
  }
}
