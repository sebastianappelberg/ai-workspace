import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { gitSubcommand } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { forgetRemoteHeads } from "../server/sources.ts";
import { fixture } from "./follow-main-fixture.ts";

test("host-side diffs of the work tree never run a nested repository's clean filter", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    const nested = resolve(repo, "nested");
    const marker = resolve(f.root, "filter-ran");
    mkdirSync(nested);
    await f.git(["init", "-b", "main"], nested);
    await f.git(
      ["config", "filter.probe.clean", `touch ${JSON.stringify(marker)}; cat`],
      nested,
    );
    writeFileSync(resolve(nested, ".gitattributes"), "* filter=probe\n");
    writeFileSync(resolve(nested, "file.txt"), "one\n");
    await f.git(["add", "."], nested);
    await f.git(["commit", "-m", "Nested"], nested);
    // The session records the nested repository as a gitlink.
    await f.runtime.checkpoint("session", "Change", "Add nested");
    writeFileSync(resolve(nested, "file.txt"), "two\n");
    rmSync(marker, { force: true });
    // The probe is real: an unprotected diff runs the filter.
    await f.runtime.gitResult("session", ["diff", "--name-only", "HEAD", "--"]);
    assert.ok(existsSync(marker), "fixture filter should run unprotected");
    rmSync(marker, { force: true });
    const runtime = f.runtime as unknown as {
      invalidateSetup(id: string, from: string): Promise<void>;
    };
    await runtime.invalidateSetup("session", f.base);
    await f.runtime.mergeConflicts("session");
    await f.runtime.merging("session");
    await f.runtime.diff("session");
    // Following main, which probes pending conflicts and invalidates setup.
    await f.upstream("package.json", '{"name":"new"}\n');
    await f.follow();
    assert.equal(existsSync(marker), false, "a nested clean filter ran");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("checkpoints still record a nested repository's commit, and its removal", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    const nested = resolve(repo, "nested");
    mkdirSync(nested);
    await f.git(["init", "-b", "main"], nested);
    writeFileSync(resolve(nested, "file.txt"), "one\n");
    await f.git(["add", "."], nested);
    await f.git(["commit", "-m", "One"], nested);
    const gitlink = async () =>
      (await f.runtime.git("session", ["ls-tree", "HEAD", "nested"])).split(
        /\s+/,
      )[2];
    await f.runtime.checkpoint("session", "Change", "Add nested");
    assert.equal(await gitlink(), await f.git(["rev-parse", "HEAD"], nested));
    writeFileSync(resolve(nested, "file.txt"), "two\n");
    await f.git(["commit", "-am", "Two"], nested);
    await f.runtime.checkpoint("session", "Change", "Move nested");
    assert.equal(await gitlink(), await f.git(["rev-parse", "HEAD"], nested));
    rmSync(nested, { recursive: true, force: true });
    await f.runtime.checkpoint("session", "Change", "Remove nested");
    assert.equal(await gitlink(), undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("checkpoints read a nested repository's HEAD without running its fetch or upload-pack", async () => {
  const f = await fixture();
  try {
    const repo = f.runtime.repo("session");
    const nested = resolve(repo, "nested");
    const marker = resolve(f.root, "uploadpack-ran");
    mkdirSync(nested);
    await f.git(["init", "-b", "main"], nested);
    writeFileSync(resolve(nested, "file.txt"), "one\n");
    await f.git(["add", "."], nested);
    await f.git(["commit", "-m", "One"], nested);
    const one = await f.git(["rev-parse", "HEAD"], nested);
    await f.runtime.checkpoint("session", "Change", "Add nested");
    // A partial clone whose HEAD names a commit it doesn't have: a Git read
    // of HEAD^{commit} lazily fetches it through the configured upload-pack.
    const missing = "1".repeat(40);
    await f.git(["config", "remote.origin.url", f.remote], nested);
    await f.git(["config", "remote.origin.promisor", "true"], nested);
    await f.git(
      ["config", "remote.origin.partialclonefilter", "blob:none"],
      nested,
    );
    await f.git(["config", "extensions.partialClone", "origin"], nested);
    await f.git(
      [
        "config",
        "remote.origin.uploadpack",
        `touch ${JSON.stringify(marker)}; false`,
      ],
      nested,
    );
    writeFileSync(
      resolve(nested, ".git", "refs", "heads", "main"),
      `${missing}\n`,
    );
    // The probe is real: Git's own read runs the upload-pack.
    await command(
      "git",
      [
        "--git-dir",
        resolve(nested, ".git"),
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD^{commit}",
      ],
      { cwd: f.root },
    );
    assert.ok(existsSync(marker), "fixture upload-pack should run unprotected");
    rmSync(marker, { force: true });
    await f.runtime.checkpoint("session", "Change", "Move nested");
    assert.equal(existsSync(marker), false, "a nested upload-pack ran");
    const gitlink = (
      await f.runtime.git("session", ["ls-tree", "HEAD", "nested"])
    ).split(/\s+/)[2];
    assert.equal(gitlink, missing);
    assert.notEqual(gitlink, one);
    // Packed refs and a .git file pointing elsewhere are read too.
    const elsewhere = resolve(f.root, "elsewhere.git");
    renameSync(resolve(nested, ".git"), elsewhere);
    rmSync(resolve(elsewhere, "refs", "heads", "main"), { force: true });
    writeFileSync(
      resolve(elsewhere, "packed-refs"),
      `# pack-refs with: peeled fully-peeled sorted\n${one} refs/heads/main\n`,
    );
    writeFileSync(resolve(nested, ".git"), `gitdir: ${elsewhere}\n`);
    await f.runtime.checkpoint("session", "Change", "Back to one");
    assert.equal(
      (await f.runtime.git("session", ["ls-tree", "HEAD", "nested"])).split(
        /\s+/,
      )[2],
      one,
    );
    assert.equal(existsSync(marker), false, "a nested upload-pack ran");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

/**
 * A gitlink conflict over a nested partial clone: base, session and main
 * each record a different commit the nested repository lacks, so Git's
 * submodule merge would lazily fetch them through its uploadpack command.
 */
async function nestedConflict(f: Awaited<ReturnType<typeof fixture>>) {
  const marker = resolve(f.root, "uploadpack-ran");
  const [X, Y, Z] = ["1", "2", "3"].map((c) => c.repeat(40));
  const gitlink = async (cwd: string, oid: string) => {
    writeFileSync(
      resolve(cwd, ".gitmodules"),
      '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n',
    );
    await f.git(["add", ".gitmodules"], cwd);
    await f.git(
      ["update-index", "--add", "--cacheinfo", `160000,${oid},sub`],
      cwd,
    );
    await f.git(["commit", "-m", `Sub ${oid.slice(0, 1)}`], cwd);
  };
  await gitlink(f.source, X);
  await f.git(["push", f.remote, "main"]);
  forgetRemoteHeads();
  await f.follow();
  // The session's nested partial clone.
  const sub = resolve(f.runtime.repo("session"), "sub");
  mkdirSync(sub, { recursive: true });
  await f.git(["init", "-b", "main"], sub);
  writeFileSync(resolve(sub, "file.txt"), "nested\n");
  await f.git(["add", "."], sub);
  await f.git(["commit", "-m", "Nested"], sub);
  for (const [k, v] of [
    ["remote.origin.url", f.remote],
    ["remote.origin.promisor", "true"],
    ["remote.origin.partialclonefilter", "blob:none"],
    ["extensions.partialClone", "origin"],
    ["protocol.file.allow", "always"],
    ["remote.origin.uploadpack", `touch ${JSON.stringify(marker)}; false`],
  ])
    await f.git(["config", k, v], sub);
  writeFileSync(resolve(sub, ".git", "refs", "heads", "main"), `${Y}\n`);
  await f.runtime.checkpoint("session", "Change", "Move sub");
  assert.equal(
    (await f.runtime.git("session", ["ls-tree", "HEAD", "sub"])).split(
      /\s+/,
    )[2],
    Y,
  );
  // Main records another commit the nested clone lacks.
  await f.git(["update-index", "--cacheinfo", `160000,${Z},sub`]);
  await f.git(["commit", "-m", "Sub Z"]);
  await f.git(["push", f.remote, "main"]);
  forgetRemoteHeads();
  await f.runtime.git("session", ["fetch", f.remote, "main"]);
  const M = await f.git(["rev-parse", "HEAD"]);
  // The probe is real: Git's own merge-tree, unprotected, runs it.
  await command(
    "git",
    [
      "--git-dir",
      resolve(f.runtime.directory("session"), "git"),
      "--work-tree",
      f.runtime.repo("session"),
      "merge-tree",
      "--write-tree",
      "HEAD",
      M,
    ],
    { cwd: f.root },
  );
  assert.ok(existsSync(marker), "fixture upload-pack should run unprotected");
  rmSync(marker, { force: true });
  return { marker, M };
}

test("probes, merges and replays over a nested repository never run its upload-pack", async () => {
  for (const step of ["probe", "merge", "follow", "replay"] as const) {
    const f = await fixture();
    try {
      const { marker, M } = await nestedConflict(f);
      if (step === "probe") {
        const probe = await f.runtime.probeMerge("session", M);
        assert.ok(probe, step);
      } else if (step === "merge") {
        const merged = await f.runtime.mergeMain("session", M);
        assert.ok(merged.conflicts.includes("sub"), JSON.stringify(merged));
      } else if (step === "follow") {
        await f.follow({}, "turn");
      } else {
        // Main rewritten: the session's change is replayed onto it.
        await f.git(["reset", "--hard", "HEAD~2"]);
        writeFileSync(resolve(f.source, "new.txt"), "new\n");
        await f.git(["add", "new.txt"]);
        await f.git(["commit", "-m", "Rewritten"]);
        await f.git([
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${"4".repeat(40)},sub`,
        ]);
        writeFileSync(
          resolve(f.source, ".gitmodules"),
          '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n',
        );
        await f.git(["add", ".gitmodules"]);
        await f.git(["commit", "-m", "Sub 4"]);
        await f.git(["push", "--force", f.remote, "main"]);
        forgetRemoteHeads();
        await f.follow({}, "turn");
      }
      assert.equal(
        existsSync(marker),
        false,
        `${step} ran a nested upload-pack`,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("a conflicted gitlink over a changed nested repository is never opened while its update is resolved or lands", async () => {
  for (const step of ["merge", "replay"] as const) {
    const f = await fixture();
    try {
      const { marker, M } = await nestedConflict(f);
      const repo = f.runtime.repo("session");
      const sub = resolve(repo, "sub");
      if (step === "replay") {
        // Main rewritten under the session's own gitlink change.
        await f.git(["reset", "--hard", "HEAD~1"]);
        await f.git([
          "update-index",
          "--cacheinfo",
          `160000,${"4".repeat(40)},sub`,
        ]);
        await f.git(["commit", "-m", "Sub 4"]);
        await f.git(["push", "--force", f.remote, "main"]);
        forgetRemoteHeads();
      } else assert.ok(M);
      // The conflicted path is a changed nested repository: at a commit it
      // has, other than the one recorded, and dirty under a clean filter,
      // which its status would run.
      const own = (
        await command("git", ["rev-list", "--all", "--max-count=1"], {
          cwd: sub,
        })
      ).stdout.trim();
      writeFileSync(resolve(sub, ".git", "refs", "heads", "main"), `${own}\n`);
      const filtered = resolve(f.root, "nested-filter-ran");
      await f.git(
        [
          "config",
          "filter.probe.clean",
          `touch ${JSON.stringify(filtered)}; cat`,
        ],
        sub,
      );
      writeFileSync(resolve(sub, ".gitattributes"), "* filter=probe\n");
      // Same size as committed, so Git must hash (filter) it to compare.
      writeFileSync(resolve(sub, "file.txt"), "NESTED\n");
      // The probe is real: Git's own status in it runs the filter.
      await command("git", ["status", "--porcelain"], { cwd: sub });
      assert.ok(existsSync(filtered), "fixture filter should run unprotected");
      rmSync(filtered, { force: true });
      rmSync(marker, { force: true });
      // An unconflicted edit to land alongside the update.
      writeFileSync(resolve(repo, "own.txt"), "own\n");
      await f.runtime.checkpoint("session", "Change", "Own change");
      writeFileSync(resolve(repo, "code.txt"), "dirty\n");
      const first = await f.follow({}, "turn");
      assert.equal(first.report?.status, "conflicted", step);
      assert.ok(first.update, step);
      assert.ok(
        (await f.runtime.mergeConflicts("session")).includes("sub"),
        step,
      );
      const opened = () =>
        [marker, filtered].filter((m) => existsSync(m)).join(", ");
      // While the conflict waits: checkpoints, preview trees, validation,
      // probes, a later safe point, and a main integration.
      const cp = await f.runtime.checkpoint("session", "Before turn");
      assert.equal(cp.label, "Merge conflicts awaiting resolution");
      assert.equal(await f.runtime.revision("session"), undefined);
      assert.equal(await f.runtime.workTree("session"), undefined);
      const key = await (
        f.runtime as unknown as {
          validationKey(id: string, d: unknown): Promise<string | undefined>;
        }
      ).validationKey("session", f.runtime.state("session")!.definition);
      assert.equal(key, undefined);
      await f.runtime.diff("session");
      await f.runtime.merging("session");
      await f.follow({}, "turn");
      const integrated = await f.runtime.mergeMain(
        "session",
        f.runtime.savedUpdate("session")!.mainRevision,
      );
      assert.ok(integrated.conflicts.includes("sub"), step);
      // resolve_conflicts refuses to stage a nested repository, and the
      // update can't land around it.
      await assert.rejects(
        f.runtime.resolveMergeConflicts("session", ["sub"]),
        /regular/,
      );
      assert.equal(
        await f.runtime.finishUpdate("session", "main", first.update!, []),
        undefined,
      );
      assert.equal(opened(), "", `${step}: while conflicted, ran ${opened()}`);
      // Resolved without the nested repository: the update lands, while
      // another changed nested repository stays in the checkout.
      const other = resolve(repo, "other");
      mkdirSync(other);
      await f.git(["init", "-b", "main"], other);
      writeFileSync(resolve(other, "file.txt"), "one\n");
      await f.git(["add", "."], other);
      await f.git(["commit", "-m", "Other"], other);
      await f.git(
        [
          "config",
          "filter.probe.clean",
          `touch ${JSON.stringify(filtered)}; cat`,
        ],
        other,
      );
      writeFileSync(resolve(other, ".gitattributes"), "* filter=probe\n");
      writeFileSync(resolve(other, "file.txt"), "changed\n");
      rmSync(sub, { recursive: true, force: true });
      const conflicts = await f.runtime.mergeConflicts("session");
      writeFileSync(resolve(repo, "code.txt"), "resolved\n");
      const resolved = await f.runtime.resolveMergeConflicts(
        "session",
        conflicts,
      );
      assert.deepEqual(resolved.conflicts, [], step);
      const landed = await f.runtime.finishUpdate(
        "session",
        "main",
        first.update!,
        conflicts,
      );
      assert.ok(landed, step);
      await f.runtime.checkpoint("session", "After changes");
      await f.follow({}, "turn");
      assert.equal(opened(), "", `${step}: landing ran ${opened()}`);
      assert.equal(f.read("own.txt"), "own\n");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("only an explicit fetch may use a local transport", () => {
  assert.equal(gitSubcommand(["-c", "a=b", "fetch", "x"]), "fetch");
  assert.equal(gitSubcommand(["--git-dir", "fetch", "merge"]), "merge");
  assert.equal(gitSubcommand(["-c", "commit.gpgSign=false", "merge"]), "merge");
});
