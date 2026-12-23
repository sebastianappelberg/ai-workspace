import test from "node:test";
import { spawnSync } from "node:child_process";
import { codeScript } from "../server/files.ts";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  linkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Runtime } from "../server/runtime.ts";
import { defaultDefinition } from "../shared/types.ts";
import { command } from "../server/execution.ts";
import {
  inspectRepository,
  prepareRepositoryRead,
} from "../server/repository-reader.ts";
import { fixedAccess } from "../server/sources.ts";

async function fixture() {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-code-read-"));
  const runtime = new Runtime({ root, repositoryRoot: root, image: "fixture" });
  const base = await runtime.initialize("session");
  runtime.save("session", {
    baseRevision: base,
    revision: base,
    branch: "workbench/session",
    definition: defaultDefinition(),
    status: "sleeping",
    generation: 0,
    services: [],
  });
  const read = (action: string, query: object = {}, revision?: string) =>
    inspectRepository(runtime, "session", {
      source: { kind: "session", revision },
      query: { action, ...query },
    });
  return {
    root,
    runtime,
    base,
    read,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
// Native openat requires POSIX. Windows uses a Linux image, exercised in
// tests/containers/files.test.ts, never the placeholder image in this fixture.
const liveTest = process.platform === "win32" ? test.skip : test;
liveTest(
  "large ignored searches page under the native limit or the Darwin fallback",
  () => {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-listing-"));
    try {
      // Simulate a wide directory without creating thousands of files. The
      // helper still stats every entry and reads both real files for page one.
      writeFileSync(resolve(root, "a"), "needle");
      writeFileSync(resolve(root, "b"), "needle");
      const search = (platform: string, count: number) => {
        const fixture = String.raw`import os, sys, contextlib, types
sys.platform = sys.argv[1]
def listing(fd):
 yield 'a'
 yield 'b'
 for i in range(int(sys.argv[2])): yield 'x'*220+str(i)
os.listdir=lambda fd: list(listing(fd))
os.scandir=lambda fd: contextlib.nullcontext(types.SimpleNamespace(name=n) for n in listing(fd))
stat_file=os.stat
os.stat=lambda name, **kwargs: stat_file('a', **kwargs)
`;
        const result = spawnSync(
          "python3",
          ["-I", "-c", fixture + codeScript, platform, String(count)],
          {
            encoding: "utf8",
            input: JSON.stringify({
              root,
              inspection: {
                action: "search",
                includeIgnored: true,
                query: "needle",
                limit: 1,
              },
            }),
          },
        );
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      for (const platform of new Set([process.platform, "darwin"])) {
        const page = search(platform, 50000);
        assert.equal(page.matches?.[0]?.path, "a", JSON.stringify(page));
        assert.deepEqual(page.position, { path: "b", line: 0 });
      }
      const refused = search("darwin", 125000);
      assert.equal(refused.status, 429);
      assert.match(refused.error, /Source listing budget exceeded/);
      if (process.platform === "linux")
        assert.equal(search("linux", 125000).matches[0].path, "a");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
liveTest(
  "Workspace reads live tracked, untracked and ignored source without changing Git or starting a runtime",
  async () => {
    const f = await fixture();
    try {
      const repo = f.runtime.repo("session");
      writeFileSync(resolve(repo, "tracked.ts"), "export const before = 1;\n");
      const checkpoint = await f.runtime.checkpoint("session", "source");
      writeFileSync(resolve(repo, "tracked.ts"), "export const changed = 2;\n");
      writeFileSync(
        resolve(repo, "new.ts"),
        "export const untracked = 'needle';\n",
      );
      writeFileSync(resolve(repo, ".gitignore"), "ignored.ts\n");
      writeFileSync(resolve(repo, "ignored.ts"), "ignored needle\n");
      const index = readFileSync(
        resolve(f.runtime.directory("session"), "git/index"),
      );
      const head = await f.runtime.git("session", ["rev-parse", "HEAD"]);
      const listing = await f.read("tree");
      assert.ok((listing.entries as any[]).some((e) => e.path === "new.ts"));
      assert.ok(
        !(listing.entries as any[]).some((e) => e.path === "ignored.ts"),
      );
      const live = await f.read("read", { path: "tracked.ts" });
      assert.match(live.content as string, /changed/);
      assert.equal((live.provenance as any).immutable, false);
      assert.equal((live.provenance as any).headSha, checkpoint.revision);
      assert.match(
        (await f.read("read", { path: "new.ts" })).content as string,
        /untracked/,
      );
      assert.match(
        (await f.read("read", { path: "ignored.ts" })).content as string,
        /ignored/,
      );
      assert.ok(
        (
          (await f.read("search", { query: "needle", includeIgnored: true }))
            .matches as any[]
        ).some((m) => m.path === "ignored.ts"),
      );
      assert.match((await f.read("diff")).content as string, /untracked/);
      assert.match(
        (await f.read("read", { path: "tracked.ts" }, checkpoint.revision))
          .content as string,
        /before/,
      );
      assert.deepEqual(
        readFileSync(resolve(f.runtime.directory("session"), "git/index")),
        index,
      );
      assert.equal(await f.runtime.git("session", ["rev-parse", "HEAD"]), head);
      assert.equal(f.runtime.state("session")?.status, "sleeping");
    } finally {
      f.cleanup();
    }
  },
);
for (const source of ["live", "snapshot"] as const)
  (source === "live" ? liveTest : test)(
    `Workspace ${source} source paging, versions, binary metadata and literal paths are bounded`,
    async () => {
      const f = await fixture();
      try {
        const repo = f.runtime.repo("session");
        for (const name of ["a.ts", "b.ts", "c.ts"])
          writeFileSync(resolve(repo, name), "needle one\nneedle two\n");
        let revision: string | undefined;
        const capture = async () => {
          if (source === "snapshot")
            revision = (await f.runtime.checkpoint("session", "snapshot"))
              .revision;
        };
        const inspect = (action: string, query: object) =>
          f.read(action, query, revision);
        await capture();
        const first = await inspect("tree", { limit: 1 });
        assert.equal((first.entries as any[]).length, 1);
        const next = await inspect("tree", {
          limit: 1,
          cursor: first.nextCursor,
        });
        assert.notEqual(
          (next.entries as any[])[0].path,
          (first.entries as any[])[0].path,
        );
        await assert.rejects(
          inspect("tree", { limit: 2, cursor: first.nextCursor }),
          /cursor/i,
        );
        const matches = await inspect("search", { query: "needle", limit: 1 });
        const more = await inspect("search", {
          query: "needle",
          limit: 1,
          cursor: matches.nextCursor,
        });
        assert.notDeepEqual(more.matches, matches.matches);
        const read = await inspect("read", { path: "a.ts" });
        writeFileSync(resolve(repo, "a.ts"), "new");
        await capture();
        await assert.rejects(
          inspect("read", { path: "a.ts", expectedVersion: read.fileVersion }),
          /source_changed/,
        );
        writeFileSync(resolve(repo, "large.ts"), "x".repeat(1_100_000) + "END");
        await capture();
        assert.equal(
          (await inspect("read", { path: "large.ts", offset: 1_100_000 }))
            .content,
          "END",
        );
        writeFileSync(resolve(repo, "binary.dat"), Buffer.from([0, 1, 2]));
        await capture();
        const binary = await inspect("read", { path: "binary.dat" });
        assert.equal(binary.binary, true);
        assert.equal(binary.content, undefined);
        writeFileSync(resolve(repo, "-option.ts"), "literal");
        await capture();
        assert.equal(
          (await inspect("read", { path: "-option.ts" })).content,
          "literal",
        );
      } finally {
        f.cleanup();
      }
    },
  );
test("Workspace rejects unsafe source paths before invoking a file helper", async () => {
  const f = await fixture();
  try {
    for (const path of [
      "../outside",
      "/etc/passwd",
      ".git/config",
      ".GiT/config",
      "C:/secret",
      "a/../../outside",
      "a\\outside",
    ])
      await assert.rejects(f.read("read", { path }), /Invalid repository path/);
  } finally {
    f.cleanup();
  }
});
liveTest("Workspace live reads reject symlinks and hardlinks", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    writeFileSync(resolve(f.root, "outside"), "private outside");
    symlinkSync(resolve(f.root, "outside"), resolve(repo, "escape"));
    linkSync(resolve(f.root, "outside"), resolve(repo, "hardlink"));
    for (const path of ["escape", "hardlink"])
      await assert.rejects(
        f.read("read", { path }),
        /Session source path is unavailable or unsafe/,
      );
  } finally {
    f.cleanup();
  }
});
test("remote reads resolve non-default branches and exact commits through the existing private mirror", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session"),
      remote = "https://github.com/acme/private";
    writeFileSync(resolve(repo, "file.ts"), "default source\n");
    const before = await f.runtime.checkpoint("session", "default");
    await f.runtime.git("session", ["branch", "feature"]);
    await f.runtime.git("session", ["checkout", "feature"]);
    writeFileSync(resolve(repo, "file.ts"), "feature needle\n");
    const feature = await f.runtime.checkpoint("session", "feature");
    await f.runtime.git("session", ["checkout", "workbench/session"]);
    const calls: string[][] = [];
    f.runtime.run = async (exe, args, options) => {
      calls.push(args);
      return command(
        exe,
        args.map((arg) =>
          arg === remote ? resolve(f.runtime.directory("session"), "git") : arg,
        ),
        options,
      );
    };
    const input = {
      projectId: "project",
      sourceId: "repo",
      remote,
      ref: { kind: "branch", name: "feature" },
    };
    const snapshot = await prepareRepositoryRead(
      f.runtime,
      input,
      fixedAccess("fixture-token"),
      "read1",
    );
    assert.equal(snapshot.commitSha, feature.revision);
    const source = { kind: "repository", ...snapshot, readId: "read1" };
    const content = await inspectRepository(f.runtime, "session", {
      source,
      query: { action: "read", path: "file.ts" },
    });
    assert.match(content.content as string, /feature needle/);
    assert.equal((content.provenance as any).commitSha, feature.revision);
    assert.equal((content.provenance as any).immutable, true);
    const exact = await prepareRepositoryRead(
      f.runtime,
      { ...input, ref: { kind: "commit", sha: before.revision } },
      fixedAccess("fixture-token"),
      "read2",
    );
    assert.equal(exact.commitSha, before.revision);
    const defaultRead = await prepareRepositoryRead(
      f.runtime,
      { ...input, ref: { kind: "default" } },
      fixedAccess("fixture-token"),
      "read3",
    );
    assert.equal(defaultRead.commitSha, before.revision);
    await assert.rejects(
      prepareRepositoryRead(
        f.runtime,
        { ...input, ref: { kind: "branch", name: "../HEAD" } },
        fixedAccess("fixture-token"),
        "invalid",
      ),
    );
    assert.ok(calls.some((args) => args.includes("--bare")));
  } finally {
    f.cleanup();
  }
});

liveTest(
  "live scoped and ignored search pages retain sibling files next to directories",
  async () => {
    const f = await fixture();
    try {
      const { mkdirSync } = await import("node:fs");
      const repo = f.runtime.repo("session");
      mkdirSync(resolve(repo, "src/server"), { recursive: true });
      writeFileSync(resolve(repo, "src/server/z.ts"), "needle\n".repeat(60));
      writeFileSync(resolve(repo, "src/server.ts"), "needle sibling\n");
      writeFileSync(resolve(repo, "src/server-test.ts"), "needle dash\n");
      for (const query of [
        { path: "src" },
        { path: "src", includeIgnored: true },
        { includeIgnored: true },
      ]) {
        const matches: any[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await f.read("search", {
            query: "needle",
            ...query,
            ...(cursor && { cursor }),
          });
          matches.push(...(page.matches as any[]));
          cursor = page.nextCursor as string | undefined;
          assert.equal(page.complete, !cursor);
          assert.ok(++pages < 10, "search makes progress");
        } while (cursor);
        assert.equal(matches.length, 62);
        assert.equal(
          new Set(matches.map((m) => `${m.path}:${m.line}`)).size,
          62,
        );
        assert.ok(matches.some((m) => m.path === "src/server.ts"));
        assert.ok(matches.some((m) => m.path === "src/server-test.ts"));
      }
    } finally {
      f.cleanup();
    }
  },
);
liveTest(
  "scoped discovery respects ignores and walking search skips unsupported filenames",
  async () => {
    const f = await fixture();
    try {
      const { mkdirSync } = await import("node:fs");
      const repo = f.runtime.repo("session");
      mkdirSync(resolve(repo, "src"));
      writeFileSync(resolve(repo, ".gitignore"), "*.log\n");
      writeFileSync(resolve(repo, "src/debug.log"), "needle ignored\n");
      writeFileSync(resolve(repo, "src/code.ts"), "needle code\n");
      writeFileSync(
        resolve(repo, "src/unsupported:name.ts"),
        "needle unsupported\n",
      );
      const ordinary = await f.read("search", { path: "src", query: "needle" });
      assert.deepEqual(
        (ordinary.matches as any[]).map((m) => m.path),
        ["src/code.ts"],
      );
      const tree = await f.read("tree", { path: "src" });
      assert.ok(
        !(tree.entries as any[]).some((e) => e.path === "src/debug.log"),
      );
      const ignored = await f.read("search", {
        path: "src",
        query: "needle",
        includeIgnored: true,
      });
      assert.deepEqual(
        (ignored.matches as any[]).map((m) => m.path),
        ["src/code.ts", "src/debug.log"],
      );
      assert.equal(ignored.skipped, 1);
      assert.equal(ignored.complete, true);
      assert.match(
        (await f.read("read", { path: "src/debug.log" })).content as string,
        /ignored/,
      );
    } finally {
      f.cleanup();
    }
  },
);

for (const kind of ["Workspace", "session"] as const) {
  test(`${kind} diffs never execute filters from a dirty nested repository`, async () => {
    const f = await fixture();
    try {
      const sub = resolve(f.runtime.repo("session"), "sub");
      const marker = resolve(f.root, "nested-filter-ran");
      mkdirSync(sub);
      const git = async (...args: string[]) => {
        const r = await command("git", ["-C", sub, ...args]);
        assert.equal(r.code, 0, r.stderr);
        return r.stdout.trim();
      };
      await git("init");
      await git("config", "user.name", "Fixture");
      await git("config", "user.email", "fixture@example.test");
      writeFileSync(resolve(sub, "a.txt"), "original\n");
      await git("add", "a.txt");
      await git("commit", "-m", "Initial nested revision");
      const before = await git("rev-parse", "HEAD");
      const checkpoint = await f.runtime.checkpoint(
        "session",
        "Add nested repository",
      );
      f.runtime.save("session", {
        ...f.runtime.state("session")!,
        baseRevision: checkpoint.revision,
      });
      writeFileSync(resolve(sub, "a.txt"), "committed change\n");
      await git("add", "a.txt");
      await git("commit", "-m", "Advance nested revision");
      const after = await git("rev-parse", "HEAD");
      await git("config", "filter.evil.clean", `touch '${marker}' && cat`);
      writeFileSync(resolve(sub, ".gitattributes"), "*.txt filter=evil\n");
      // Equal lengths force Git to compare content through the clean filter,
      // rather than detecting the dirty file from its size alone.
      writeFileSync(resolve(sub, "a.txt"), "different change\n");
      const diff =
        kind === "Workspace"
          ? await f.read("diff")
          : await f.runtime.diff("session");
      assert.equal(
        existsSync(marker),
        false,
        "diff must not execute a session-controlled clean filter on the host",
      );
      assert.match(
        diff.content as string,
        new RegExp(`-Subproject commit ${before}`),
      );
      assert.match(
        diff.content as string,
        new RegExp(`\\+Subproject commit ${after}`),
      );
    } finally {
      f.cleanup();
    }
  });
}
