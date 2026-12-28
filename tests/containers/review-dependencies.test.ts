// The mounts a review gets, made by a real Docker engine.
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Runtime } from "../../server/runtime.ts";
import { mountsRefused } from "../../server/runtime/review-dependencies.ts";
import { command } from "../../server/execution.ts";
import { defaultDefinition } from "../../shared/types.ts";

const image = process.env.AGENT_IMAGE || "workspace-agent:local";

test(
  "a review resolves installed modules, can write none of them, and never reaches outside the checkout",
  { timeout: 300_000 },
  async () => {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-review-mounts-"));
    const r = new Runtime({ root, repositoryRoot: root, image });
    const id = `review-mounts-${Date.now()}`;
    const at = (path: string) => resolve(r.repo(id), path);
    const file = (path: string, content: string) => {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), content);
    };
    const odd = 'packages/a,b "c"=d:e';
    const inReview = (
      s: { repo: string; git: string; mounts: string[] },
      script: string,
    ) =>
      command(
        "docker",
        [
          "run",
          "--rm",
          "--name",
          `${id}-agent`,
          "--network=none",
          "--read-only",
          "--cap-drop=ALL",
          "--user",
          `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
          "--mount",
          `type=bind,src=${s.repo},dst=/repo,readonly`,
          "--mount",
          `type=bind,src=${s.git},dst=/repo/.git,readonly`,
          ...s.mounts.flatMap((mount) => ["--mount", mount]),
          "-w",
          "/repo",
          image,
          "sh",
          "-c",
          script,
        ],
        { timeout: 30_000 },
      );
    let swapping: ReturnType<typeof spawn> | undefined;
    try {
      const base = await r.initialize(id);
      r.save(id, {
        definition: defaultDefinition(),
        baseRevision: base,
        revision: base,
        branch: `workbench/${id}`,
        generation: 0,
        status: "ready",
        services: [],
      });
      file("check.mjs", 'import { v } from "dep"; console.log("root", v);');
      file(`${odd}/check.mjs`, 'import { v } from "dep"; console.log(v);');
      const { revision } = await r.checkpoint(id, "Code");
      for (const [folder, value] of [
        ["node_modules", 1],
        [`${odd}/node_modules`, 2],
      ] as const) {
        file(
          `${folder}/dep/package.json`,
          '{"type":"module","exports":"./i.js"}',
        );
        file(`${folder}/dep/i.js`, `export const v = ${value};`);
      }
      const review = () =>
        r.reviewSnapshot(id, resolve(root, "review"), revision);
      const snapshot = await review();
      assert.equal(snapshot.unavailable, undefined);
      assert.equal(snapshot.mounts.length, 2);
      const ran = await inReview(
        snapshot,
        `node check.mjs && node '${odd}/check.mjs' && git status --porcelain
for f in new node_modules/new node_modules/dep/i.js .git/new; do (echo x > "$f") 2>/dev/null && echo "wrote $f"; done; true`,
      );
      assert.equal(ran.code, 0, ran.stderr);
      assert.equal(ran.stdout, "root 1\n2\n");
      assert.equal(
        readFileSync(at("node_modules/dep/i.js"), "utf8"),
        "export const v = 1;",
      );

      // Project code that keeps swapping the directory for a link to the host.
      const outside = resolve(root, "outside");
      mkdirSync(outside);
      writeFileSync(resolve(outside, "host-file"), "HOST");
      swapping = spawn(
        process.execPath,
        [
          "-e",
          `const fs=require("fs"),[,n,o]=process.argv;
for(;;){fs.renameSync(n,n+"2");fs.symlinkSync(o,n);fs.unlinkSync(n);fs.renameSync(n+"2",n)}`,
          at("node_modules"),
          outside,
        ],
        { stdio: "ignore" },
      );
      const seen = { mounted: 0, refused: 0 };
      for (let i = 0; i < 40; i++) {
        const run = await inReview(snapshot, "ls node_modules");
        assert.ok(!run.timedOut);
        assert.doesNotMatch(run.stdout, /host-file/);
        if (run.code) {
          // What the harness starts the review again on, under the same name.
          assert.ok(mountsRefused(run), JSON.stringify(run));
          seen.refused++;
        } else {
          assert.equal(run.stdout, "dep\n");
          seen.mounted++;
        }
      }
      // Both happened, so the swaps did meet the mounts.
      assert.ok(seen.mounted && seen.refused, JSON.stringify(seen));
      const ended = new Promise((done) => swapping!.once("exit", done));
      swapping.kill("SIGKILL");
      await ended;

      // A volume still in use keeps naming another checkout, so it isn't used.
      const volume = r.name(id, "checkout");
      const holder = `${id}-holder`;
      const docker = async (...args: string[]) => {
        const run = await command("docker", args);
        assert.equal(run.code, 0, run.stderr);
      };
      await docker("volume", "rm", volume);
      await docker(
        "volume",
        "create",
        "--opt",
        "type=none",
        "--opt",
        "o=bind",
        "--opt",
        `device=${outside}`,
        volume,
      );
      await docker(
        "create",
        "--name",
        holder,
        "--mount",
        `type=volume,src=${volume},dst=/held`,
        image,
        "true",
      );
      const stale = await review();
      await docker("rm", "--force", holder);
      assert.deepEqual(stale.mounts, []);
      assert.match(stale.unavailable!, /names another folder/);
      // Once it is free, the next review names the right one again.
      // (Ending the swaps midway may have left the root's directory renamed.)
      const again = await inReview(await review(), `node '${odd}/check.mjs'`);
      assert.equal(again.stdout, "2\n", again.stderr);

      // Removing the volume removes no files.
      await command("docker", ["volume", "rm", r.name(id, "checkout")]);
      assert.ok(existsSync(at(`${odd}/node_modules/dep/i.js`)));
    } finally {
      swapping?.kill("SIGKILL");
      await command("docker", ["volume", "rm", r.name(id, "checkout")]);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
