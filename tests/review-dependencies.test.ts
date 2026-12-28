// An independent review gets the session's node_modules as read-only mounts,
// which neither change the reviewed snapshot nor lead out of the checkout.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { Runtime } from "../server/runtime.ts";
import {
  engineDevice,
  mountsRefused,
  mountValue,
} from "../server/runtime/review-dependencies.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker } from "./runtime-fixture.ts";

const posixOnly = { skip: process.platform === "win32" };

async function reviewed(t: TestContext, docker = fakeDocker()) {
  const root = mkdtempSync(resolve(tmpdir(), "review-dependencies-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    docker.run,
  );
  const base = await r.initialize("s");
  r.save("s", {
    definition: defaultDefinition(),
    baseRevision: base,
    revision: base,
    branch: "workbench/s",
    generation: 0,
    status: "ready",
    services: [],
  });
  const at = (path: string) => resolve(r.repo("s"), path);
  const directory = resolve(root, "review");
  return {
    r,
    root,
    at,
    docker,
    file(path: string, content = "x") {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), content);
    },
    async review() {
      const { revision } = await r.checkpoint("s", "Review");
      return r.reviewSnapshot("s", directory, revision);
    },
  };
}

const mount = (path: string) =>
  `type=volume,src=workbench-s-checkout,dst=/repo/${path},readonly,volume-nocopy,volume-subpath=${path}`;

test("a review mounts root and workspace node_modules read-only over the exact commit, also when retried", async (t) => {
  const s = await reviewed(t);
  s.file("package.json", "{}");
  s.file("packages/app/index.ts");
  s.file("node_modules/dep/index.js", "installed");
  s.file("packages/app/node_modules/dep/index.js", "nested");
  s.file(".venv/bin/python");
  // The commit has no such folder, so the snapshot gets none.
  s.file("untracked/node_modules/dep/index.js");
  const expected = [mount("node_modules"), mount("packages/app/node_modules")];
  for (let attempt = 0; attempt < 2; attempt++) {
    s.docker.calls.length = 0;
    const snapshot = await s.review();
    assert.deepEqual([...snapshot.mounts].sort(), expected);
    assert.equal(snapshot.unavailable, undefined);
    // Mount points exist and are empty; nothing was copied.
    for (const path of ["node_modules", "packages/app/node_modules"]) {
      assert.ok(lstatSync(resolve(snapshot.repo, path)).isDirectory());
      assert.ok(!existsSync(resolve(snapshot.repo, path, "dep")));
    }
    assert.ok(!existsSync(resolve(snapshot.repo, "untracked")));
    assert.ok(!existsSync(resolve(snapshot.repo, ".venv")));
    // The volume names the checkout, anew for each review.
    const create = s.docker.calls.findIndex(
      (a) => a[0] === "volume" && a[1] === "create",
    );
    const args = s.docker.calls[create];
    assert.ok(args.includes(`device=${engineDevice(s.r.repo("s"))}`));
    assert.ok(args.includes("workbench.session=s"));
    assert.deepEqual(s.docker.calls[create - 1], [
      "volume",
      "rm",
      "workbench-s-checkout",
    ]);
    // Installed files in the snapshot are no change to the commit.
    writeFileSync(resolve(snapshot.repo, "node_modules", "file"), "");
    const status = await s.r.run("git", [
      "--git-dir",
      snapshot.git,
      "--work-tree",
      snapshot.repo,
      "status",
      "--porcelain",
    ]);
    assert.equal(status.stdout, "");
    // The retry removes the snapshot only.
    assert.equal(
      readFileSync(s.at("node_modules/dep/index.js"), "utf8"),
      "installed",
    );
  }
});

test("a review without installed dependencies runs on the plain snapshot", async (t) => {
  const s = await reviewed(t);
  s.file("package.json", "{}");
  const snapshot = await s.review();
  assert.deepEqual(snapshot.mounts, []);
  assert.equal(snapshot.unavailable, undefined);
  assert.ok(!existsSync(resolve(snapshot.repo, "node_modules")));
  assert.deepEqual(s.docker.calls, []);
});

test(
  "linked dependencies and folders are never mounted",
  posixOnly,
  async (t) => {
    const s = await reviewed(t);
    const outside = resolve(s.root, "outside");
    mkdirSync(resolve(outside, "node_modules"), { recursive: true });
    // A committed link to a folder that holds node_modules.
    symlinkSync(outside, s.at("linked"));
    s.file("app/index.ts");
    s.file("swapped/index.ts");
    await s.r.checkpoint("s", "Commit");
    symlinkSync(resolve(outside, "node_modules"), s.at("node_modules"));
    symlinkSync("../../outside", s.at("app/node_modules"));
    await s.r.git("s", ["update-index", "--skip-worktree", "swapped/index.ts"]);
    rmSync(s.at("swapped"), { recursive: true });
    symlinkSync(outside, s.at("swapped"));
    const { revision } = s.r.state("s")!;
    const snapshot = await s.r.reviewSnapshot(
      "s",
      resolve(s.root, "review"),
      revision,
    );
    assert.deepEqual(snapshot.mounts, []);
    assert.deepEqual(s.docker.calls, []);
  },
);

test(
  "a workspace replaced while dependencies are listed costs only its own mount",
  posixOnly,
  async (t) => {
    const docker = fakeDocker();
    let replace: (() => void) | undefined;
    const s = await reviewed(t, {
      ...docker,
      run: async (cmd, args, options) => {
        const result = await docker.run(cmd, args, options);
        // Project code acts between Git's listing and the worker's own look.
        if (args.includes("--ignored")) replace?.();
        return result;
      },
    });
    s.file("app/index.ts");
    s.file("app/node_modules/dep/index.js");
    s.file("node_modules/dep/index.js");
    const { revision } = await s.r.checkpoint("s", "Code");
    for (const replacement of [
      () => writeFileSync(s.at("app"), "a file"),
      () => symlinkSync("app", s.at("app")),
    ]) {
      let replaced = 0;
      replace = () => {
        replaced++;
        renameSync(s.at("app"), s.at("moved"));
        replacement();
      };
      const snapshot = await s.r.reviewSnapshot(
        "s",
        resolve(s.root, "review"),
        revision,
      );
      assert.equal(replaced, 1);
      assert.deepEqual(snapshot.mounts, [mount("node_modules")]);
      assert.equal(snapshot.unavailable, undefined);
      assert.ok(existsSync(resolve(snapshot.repo, "app/index.ts")));
      rmSync(s.at("app"));
      renameSync(s.at("moved"), s.at("app"));
    }
  },
);

test(
  "a folder the commit replaces with a link gets no mount point through it",
  posixOnly,
  async (t) => {
    const s = await reviewed(t);
    const outside = resolve(s.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, s.at("app"));
    const { revision } = await s.r.checkpoint("s", "Linked");
    // The working tree has moved on to a real folder with dependencies.
    rmSync(s.at("app"));
    s.file("app/node_modules/dep/index.js");
    const snapshot = await s.r.reviewSnapshot(
      "s",
      resolve(s.root, "review"),
      revision,
    );
    assert.deepEqual(snapshot.mounts, []);
    assert.ok(!existsSync(resolve(outside, "node_modules")));
  },
);

test("what the reviewed commit tracks in node_modules is not hidden", async (t) => {
  const s = await reviewed(t);
  s.file("node_modules/vendored/index.js", "tracked");
  s.file("app/index.ts");
  await s.r.git("s", ["add", "-f", "node_modules/vendored/index.js"]);
  const { revision } = await s.r.checkpoint("s", "Vendor");
  s.file("node_modules/installed/index.js");
  s.file("app/node_modules/dep/index.js");
  const review = () =>
    s.r.reviewSnapshot("s", resolve(s.root, "review"), revision);
  let snapshot = await review();
  assert.deepEqual(snapshot.mounts, [mount("app/node_modules")]);
  // Nor when only the reviewed commit, not the session's index, tracks it.
  await s.r.git("s", ["rm", "-r", "--cached", "node_modules"]);
  snapshot = await review();
  assert.deepEqual(snapshot.mounts, [mount("app/node_modules")]);
  assert.equal(
    readFileSync(
      resolve(snapshot.repo, "node_modules/vendored/index.js"),
      "utf8",
    ),
    "tracked",
  );
});

test("a checkout volume that can't be made anew is used only if it names this checkout", async (t) => {
  const docker = fakeDocker();
  const s = await reviewed(t, {
    ...docker,
    run: async (cmd, args, options) =>
      cmd === "docker" && args[0] === "volume" && args[1] === "rm"
        ? { code: 1, stdout: "", stderr: "volume is in use" }
        : docker.run(cmd, args, options),
  });
  s.file("package.json", "{}");
  s.file("node_modules/dep/index.js");
  const create = (device: string) =>
    docker.run("docker", [
      "volume",
      "create",
      "--opt",
      `device=${device}`,
      "workbench-s-checkout",
    ]);
  // Left from before the data folder moved, and still in use.
  await create("/earlier/checkout");
  const stale = await s.review();
  assert.deepEqual(stale.mounts, []);
  assert.match(stale.unavailable!, /names another folder/);
  assert.ok(!existsSync(resolve(stale.repo, "node_modules")));
  // One an earlier review of this checkout left is as good as new.
  await docker.run("docker", ["volume", "rm", "workbench-s-checkout"]);
  await create(engineDevice(s.r.repo("s")));
  assert.deepEqual((await s.review()).mounts, [mount("node_modules")]);
});

test("a review runs without dependencies, and says why, when Docker can't make their volume", async (t) => {
  const docker = fakeDocker();
  const s = await reviewed(t, {
    ...docker,
    run: async (cmd, args, options) =>
      cmd === "docker" && args[1] === "create"
        ? { code: 1, stdout: "", stderr: "no such driver" }
        : docker.run(cmd, args, options),
  });
  s.file("package.json", "{}");
  s.file("node_modules/dep/index.js");
  const snapshot = await s.review();
  assert.deepEqual(snapshot.mounts, []);
  assert.match(snapshot.unavailable!, /no such driver/);
  assert.ok(!existsSync(resolve(snapshot.repo, "node_modules")));
});

test("a review runs without dependencies, and says why, when Git can't list them", async (t) => {
  const docker = fakeDocker();
  const s = await reviewed(t, {
    ...docker,
    run: async (cmd, args, options) =>
      args.includes("--ignored")
        ? { code: 128, stdout: "", stderr: "fatal: index file corrupt" }
        : docker.run(cmd, args, options),
  });
  s.file("package.json", "{}");
  s.file("node_modules/dep/index.js");
  const snapshot = await s.review();
  assert.deepEqual(snapshot.mounts, []);
  assert.match(snapshot.unavailable!, /index file corrupt/);
  assert.ok(existsSync(resolve(snapshot.repo, "package.json")));
});

test("only a container Docker never started counts as refused mounts", () => {
  const refused = (code: number, stderr: string, stdout = "") =>
    mountsRefused({ code, stdout, stderr });
  assert.ok(refused(125, "invalid argument: unexpected key volume-subpath"));
  assert.ok(refused(127, "docker: Error response from daemon: no such file"));
  assert.ok(!refused(127, "sh: codex: not found"));
  assert.ok(!refused(1, "docker: mentioned by the agent"));
  assert.ok(!refused(125, "", '{"type":"thread.started"}'));
  assert.ok(!refused(0, ""));
});

test("any path stays one field of a mount", () => {
  assert.equal(mountValue(["type=volume", "readonly"]), "type=volume,readonly");
  assert.equal(
    mountValue(["dst=/repo/a,readonly=false", 'src=b "c"']),
    '"dst=/repo/a,readonly=false","src=b ""c"""',
  );
});

test("the checkout is named as Docker's own machine sees it", () => {
  assert.equal(engineDevice("/data/s/repo", "linux"), "/data/s/repo");
  assert.equal(
    engineDevice("C:\\Users\\me\\repo", "win32"),
    "/run/desktop/mnt/host/c/Users/me/repo",
  );
});
