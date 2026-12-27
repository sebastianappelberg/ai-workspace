import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { command } from "../server/execution.ts";
import { Runtime } from "../server/runtime.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";

const day = 24 * 60 * 60_000;
const short = (ref: string) =>
  ref.replace(/^docker\.io\//, "").replace(/^library\//, "");

/** A Docker with images by short name, a registry, and containers by image ID. */
function setup() {
  const dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-pulled-"));
  const root = dir.path;
  const docker = fakeDocker();
  const images = new Map<string, string>([["agent:latest", "sha256:a9e"]]);
  const registry = new Map<string, string>([
    ["postgres:16", "sha256:16"],
    ["redis:7", "sha256:7"],
  ]);
  const digests = new Map<string, string>();
  const usedBy = new Set<string>();
  const calls: string[] = [];
  const hooks: {
    pulling?: () => void;
    pulled?: () => void;
    checking?: () => unknown;
    truncated?: true;
    removing?: () => Promise<unknown> | void;
    down?: boolean;
    /** Answers a call instead of this Docker, or rejects. */
    answer?: (call: string) => { code: number; stdout: string } | undefined;
  } = {};
  const run: typeof command = async (cmd, args, options) => {
    if (cmd !== "docker") return command(cmd, args, options);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const failed = (stderr: string) => ({ code: 1, stdout: "", stderr });
    const last = args.at(-1)!;
    const name = short(last).includes(":")
      ? short(last)
      : `${short(last)}:latest`;
    const call = args.join(" ");
    const answer = hooks.answer?.(call);
    if (answer) return { ...answer, stderr: "" };
    if (call.startsWith("image inspect --format {{.Id}}")) {
      if (hooks.down) return failed("Cannot connect to the Docker daemon");
      const id = digests.get(last) ?? images.get(name);
      return id ? ok(`${id}\n`) : failed(`Error: No such image: ${last}`);
    }
    if (call.startsWith("image inspect --format [{{json .RepoTags}}")) {
      if (hooks.down) return failed("Cannot connect to the Docker daemon");
      const names = [...images, ...digests]
        .filter(([, id]) => id === last)
        .map(([reference]) => reference);
      return names.length
        ? ok(
            JSON.stringify([
              names.filter((x) => !x.includes("@")),
              names.filter((x) => x.includes("@")),
            ]),
          )
        : failed(`Error: No such image: ${last}`);
    }
    if (call.startsWith("image ls"))
      return hooks.truncated
        ? { ...ok("sha256:other"), truncated: true }
        : ok([...images.values()].join("\n"));
    if (args[0] === "pull") {
      calls.push(`pull ${last}`);
      hooks.pulling?.();
      const id = registry.get(name);
      if (!id) return failed(`pull access denied for ${last}`);
      const same = images.get(name) === id;
      images.set(name, id);
      const digest = `sha256:d${id.slice(7)}`;
      digests.set(`${name.replace(/[:@].*/, "")}@${digest}`, id);
      hooks.pulled?.();
      return ok(
        `Digest: ${digest}\nStatus: ${same ? "Image is up to date" : "Downloaded newer image"} for ${last}`,
      );
    }
    if (args[0] === "ps" && call.includes("ancestor=")) {
      await hooks.checking?.();
      return ok(usedBy.has(last.split("=").at(-1)!) ? "c0ffee\n" : "");
    }
    if (args[0] === "image" && args[1] === "rm") {
      calls.push(call);
      // Every removal comes after a save in its pass: `record` indents.
      const text = readFileSync(file, "utf8");
      assert.equal(text, JSON.stringify(JSON.parse(text)), "Saved first");
      await hooks.removing?.();
      const tags = [...images].filter(([, id]) => id === last);
      if (tags.length > 1) return failed("conflict: several repositories");
      for (const names of [images, digests])
        for (const [reference, id] of names)
          if (id === last) names.delete(reference);
      return ok();
    }
    return docker.run(cmd, args, options);
  };
  const start = () =>
    new Runtime({ root, repositoryRoot: root, image: "agent" }, run);
  const runtime = start();
  const file = resolve(root, "pulled-images.json");
  const saved = () =>
    existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const prepare = (
    id: string,
    service: string,
    image = "agent",
    worker = runtime,
  ) =>
    worker.prepareChecked(
      fixtureSession(id, {
        ...defaultDefinition(),
        image,
        ports: [],
        services: [{ name: "db", image: service, environment: {} }],
      }),
    );
  return {
    runtime,
    start,
    docker,
    images,
    digests,
    registry,
    usedBy,
    calls,
    hooks,
    file,
    saved,
    prepare,
    record: (records: object) =>
      writeFileSync(file, JSON.stringify(records, null, 2)),
    ago: (days: number) => new Date(Date.now() - days * day).toISOString(),
    [Symbol.dispose]: () => dir.remove(),
  };
}

test("a missing image is pulled once and recorded; one that was there is not", async () => {
  using s = setup();
  s.images.set("redis:7", "sha256:7");
  await Promise.all([
    s.prepare("one", "postgres:16"),
    s.prepare("two", "docker.io/library/postgres:16"),
    s.prepare("three", "redis:7"),
  ]);
  assert.equal(s.calls.length, 1, s.calls.join());
  assert.match(s.calls[0], /^pull .*postgres:16$/);
  assert.deepEqual(s.saved(), { "postgres:16": { id: "sha256:16" } });
});

test("a changed service version lets the old image go after 14 days, also across a worker restart", async () => {
  using s = setup();
  s.registry.set("postgres:17", "sha256:17");
  await s.prepare("one", "postgres:16");
  // The project's definition changes, and the session takes it over.
  const { definition } = s.runtime.state("one")!;
  await s.runtime.configure("one", {
    ...definition,
    services: [{ ...definition.services[0], image: "postgres:17", port: 5432 }],
  });
  await s.prepare("one", "postgres:17");
  assert.deepEqual(await s.runtime.prunePulledImages(["postgres:17"], []), []);
  const { "postgres:16": old, "postgres:17": current } = s.saved();
  assert.ok(old.unusedSince);
  assert.deepEqual(current, { id: "sha256:17" });
  // A restarted worker goes on with the same period.
  await s.start().prunePulledImages(["postgres:17"], []);
  assert.deepEqual(s.saved()["postgres:16"], old);
  s.record({
    "postgres:16": { ...old, unusedSince: s.ago(15) },
    "postgres:17": current,
  });
  assert.deepEqual(await s.start().prunePulledImages(["postgres:17"], []), [
    "postgres:16",
  ]);
  assert.deepEqual([...s.images.keys()].sort(), [
    "agent:latest",
    "postgres:17",
  ]);
});

test("a sleeping session keeps its images; an archived one gives them back and pulls them when restored", async () => {
  using s = setup();
  const due = { "postgres:16": { id: "sha256:16", unusedSince: s.ago(30) } };
  assert.equal((await s.prepare("one", "postgres:16")).error, undefined);
  await s.runtime.sleep("one");
  s.record(due);
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.deepEqual(s.saved(), { "postgres:16": { id: "sha256:16" } });
  assert.equal((await s.prepare("one", "postgres:16")).error, undefined);
  assert.deepEqual(s.calls, ["pull postgres:16"]);
  // Archived: its containers go at once, the image after its period.
  await s.runtime.sleep("one");
  assert.ok(await s.runtime.releaseArchive("one"));
  assert.ok(!s.docker.containers.has("workbench-one-db"));
  assert.deepEqual(await s.runtime.prunePulledImages([], ["one"]), []);
  s.record(due);
  assert.deepEqual(await s.runtime.prunePulledImages([], ["one"]), [
    "postgres:16",
  ]);
  // Restored.
  assert.equal((await s.prepare("one", "postgres:16")).error, undefined);
  assert.deepEqual(s.calls, [
    "pull postgres:16",
    "image rm sha256:16",
    "pull postgres:16",
  ]);
  assert.ok(s.docker.containers.has("workbench-one-db"));
  assert.deepEqual(s.saved(), { "postgres:16": { id: "sha256:16" } });
});

test("an image someone else brought is never recorded", async () => {
  using s = setup();
  // Its tag is new, but the image was there by another name.
  s.images.set("mine:1", "sha256:16");
  await s.prepare("one", "postgres:16");
  // Someone else's pull finished first.
  s.hooks.pulling = () => s.images.set("redis:7", "sha256:7");
  await s.prepare("two", "redis:7");
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.saved(), {});
});

test("a cut image list proves nothing, so the pulled image is not recorded", async () => {
  using s = setup();
  s.images.set("mine:1", "sha256:16");
  s.hooks.truncated = true;
  await s.prepare("one", "postgres:16");
  assert.deepEqual(s.calls, ["pull postgres:16"]);
  assert.deepEqual(s.saved(), {});
});

test("an image that takes over the name is neither recorded nor removed", async () => {
  using s = setup();
  // Right after the pull: the record still names what the pull brought.
  s.hooks.pulled = () => s.images.set("postgres:16", "sha256:theirs");
  await s.prepare("one", "postgres:16");
  assert.deepEqual(s.saved(), { "postgres:16": { id: "sha256:16" } });
  assert.deepEqual(await s.runtime.prunePulledImages([], ["one"]), []);
  assert.deepEqual(s.saved(), {});
  // While a pass runs.
  s.images.set("redis:7", "sha256:7");
  s.record({ "redis:7": { id: "sha256:7", unusedSince: s.ago(30) } });
  s.hooks.checking = () => s.images.set("redis:7", "sha256:theirs");
  await s.runtime.prunePulledImages([], ["one"]);
  assert.equal(s.images.get("redis:7"), "sha256:theirs");
  assert.deepEqual(s.calls, ["pull postgres:16"]);
});

test("an image anything else refers to stays, and its record goes", async () => {
  const id = "sha256:7";
  const digest = "redis@sha256:d7";
  for (const [name, others, removed] of [
    ["redis:7", [digest], true],
    ["redis:7", [digest, "mine:1"], false],
    ["redis:7", [digest, "ghcr.io/me/redis@sha256:d7"], false],
    ["redis:7", [digest, "redis@sha256:e7"], false],
    // Its own tag is gone, and only someone else's remains.
    ["redis:7", ["mine:1"], false],
    [digest, [], true],
    [digest, ["redis:7"], false],
    [digest, ["redis@sha256:e7"], false],
  ] as const) {
    using s = setup();
    const only = others[0] === "mine:1";
    for (const x of [...(only ? [] : [name]), ...others])
      (x.includes("@") ? s.digests : s.images).set(x, id);
    s.record({ [name]: { id, unusedSince: s.ago(30) } });
    const about = `${name} beside ${others.join()}`;
    assert.deepEqual(
      await s.runtime.prunePulledImages([], []),
      removed ? [name] : [],
      about,
    );
    assert.deepEqual(s.calls, removed ? [`image rm ${id}`] : [], about);
    assert.deepEqual(s.saved(), {}, about);
  }
});

test("a missing image loses its record before the pull, whoever brings it back", async () => {
  using s = setup();
  s.record({ "postgres:16": { id: "sha256:16", unusedSince: s.ago(30) } });
  s.hooks.pulling = () => {
    assert.deepEqual(s.saved(), {});
    s.images.set("postgres:16", "sha256:16");
  };
  await s.prepare("one", "postgres:16");
  assert.deepEqual(s.calls, ["pull postgres:16"]);
  assert.deepEqual(s.saved(), {});
});

test("a record that can't be saved is deleted, and nothing is removed", async () => {
  using s = setup();
  const due = (name: string) => ({
    [name]: { id: s.images.get(name), unusedSince: s.ago(30) },
  });
  s.images.set("postgres:16", "sha256:16");
  s.images.set("redis:7", "sha256:7");
  // Writing the new file fails: a directory has its place.
  mkdirSync(`${s.file}.tmp`);
  s.record({ "postgres:16": { id: "sha256:16" }, ...due("redis:7") });
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.equal(existsSync(s.file), false);
  // With the outdated record still there, this process removes nothing more.
  rmSync(s.file, { force: true });
  mkdirSync(s.file);
  await s.prepare("one", "missing:1").catch(() => {});
  rmSync(s.file, { recursive: true });
  rmSync(`${s.file}.tmp`, { recursive: true });
  s.record(due("redis:7"));
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.deepEqual(
    s.calls.filter((call) => call.startsWith("image rm")),
    [],
  );
});

test("a due image isn't removed when its pass can't save, even as the only record", async () => {
  using s = setup();
  const due = { "redis:7": { id: "sha256:7", unusedSince: s.ago(30) } };
  s.images.set("redis:7", "sha256:7");
  s.record(due);
  mkdirSync(`${s.file}.tmp`);
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.equal(existsSync(s.file), false);
  assert.deepEqual(s.calls, []);
  rmSync(`${s.file}.tmp`, { recursive: true });
  // The save after a removal fails: the record goes the same way.
  s.record(due);
  s.hooks.removing = () => void mkdirSync(`${s.file}.tmp`);
  assert.deepEqual(await s.runtime.prunePulledImages([], []), ["redis:7"]);
  assert.equal(existsSync(s.file), false);
});

test("a failed fact never leads to a removal, and restarts the period unless the image is known to be unused", async () => {
  type Setup = ReturnType<typeof setup>;
  const id = "sha256:7";
  const directory = (s: Setup) => s.runtime.directory("other");
  const state = (s: Setup, content: string) => {
    mkdirSync(directory(s), { recursive: true });
    writeFileSync(resolve(directory(s), "runtime.json"), content);
  };
  const failing =
    (part: string, answer = { code: 1, stdout: "" }) =>
    (s: Setup) =>
      void (s.hooks.answer = (call) =>
        call.includes(part) ? answer : undefined);
  const throwing = (part: string) => (s: Setup) =>
    void (s.hooks.answer = (call) => {
      if (call.includes(part)) throw new Error("spawn failed");
      return undefined;
    });
  const failures: Record<string, (s: Setup) => void> = {
    none: () => {},
    application: () => {},
    "list of sessions": (s) => {
      rmSync(resolve(directory(s), ".."), { recursive: true, force: true });
      writeFileSync(resolve(directory(s), ".."), "");
    },
    "partial state": (s) => state(s, "{partial"),
    "null state": (s) => state(s, "null"),
    "state without definition": (s) => state(s, "{}"),
    "state without image": (s) => state(s, '{"definition":{"services":[]}}'),
    "state that is a directory": (s) =>
      void mkdirSync(resolve(directory(s), "runtime.json"), {
        recursive: true,
      }),
    containers: failing(`ancestor=${id}`),
    "containers, thrown": throwing(`ancestor=${id}`),
    inspection: failing(`RepoDigests}}] ${id}`),
    "inspection, thrown": throwing(`RepoDigests}}] ${id}`),
    "inspection, unclear": failing(`RepoDigests}}] ${id}`, {
      code: 0,
      stdout: "[[",
    }),
    "another image's containers": failing("ancestor=sha256:16"),
    "another image's inspection": failing("RepoDigests}}] sha256:16"),
  };
  for (const [failure, fail] of Object.entries(failures))
    for (const use of ["nothing", "application", "session", "container"])
      for (const days of [30, 13, undefined]) {
        using s = setup();
        const about = `${failure} fails, used by ${use}, unused for ${days}`;
        s.images.set("redis:7", id);
        s.images.set("postgres:16", "sha256:16");
        if (use === "session") {
          await s.prepare("one", "redis:7");
          s.calls.length = 0;
        }
        if (use === "container") s.usedBy.add(id);
        const image = { id, ...(days && { unusedSince: s.ago(days) }) };
        s.record({ "redis:7": image, "postgres:16": { id: "sha256:16" } });
        fail(s);
        const removed = await s.runtime.prunePulledImages(
          failure === "application"
            ? undefined
            : use === "application"
              ? ["redis:7"]
              : [],
          [],
        );
        const goes = failure === "none" && use === "nothing" && days === 30;
        assert.deepEqual(removed, goes ? ["redis:7"] : [], about);
        assert.deepEqual(s.calls, goes ? [`image rm ${id}`] : [], about);
        const saved = s.saved();
        // Only a complete pass starts a period.
        if (failure !== "none")
          assert.deepEqual(saved["postgres:16"], { id: "sha256:16" }, about);
        if (goes) assert.equal(saved["redis:7"], undefined, about);
        else if (use === "nothing" && failure === "none" && !days)
          assert.ok(saved["redis:7"].unusedSince, about);
        else
          assert.deepEqual(
            saved["redis:7"],
            use === "nothing" && /none|another/.test(failure) ? image : { id },
            about,
          );
        if (use === "nothing") continue;
        // The use ends, and every fact is there again.
        s.hooks.answer = undefined;
        s.usedBy.clear();
        rmSync(resolve(directory(s), ".."), { recursive: true, force: true });
        assert.deepEqual(await s.runtime.prunePulledImages([], []), [], about);
        assert.deepEqual(s.calls, [], about);
      }
});

test("an image that can't go after all starts its period over", async () => {
  // Docker refuses because of a new container, or can't tell in the last look.
  for (const [part, nth] of [
    ["image rm", 1],
    ["RepoDigests", 2],
  ] as const) {
    using s = setup();
    s.images.set("redis:7", "sha256:7");
    s.record({ "redis:7": { id: "sha256:7", unusedSince: s.ago(30) } });
    let asked = 0;
    s.hooks.answer = (call) =>
      call.includes(part) && ++asked === nth
        ? { code: 1, stdout: "" }
        : undefined;
    assert.deepEqual(await s.runtime.prunePulledImages([], []), [], part);
    assert.equal(asked, nth);
    assert.deepEqual(s.saved(), { "redis:7": { id: "sha256:7" } }, part);
    assert.deepEqual(await s.runtime.prunePulledImages([], []), [], part);
    assert.deepEqual(s.calls, [], part);
  }
});

test("a pass leaves alone what a starting session records meanwhile", async () => {
  using s = setup();
  s.images.set("redis:7", "sha256:7");
  s.record({ "redis:7": { id: "sha256:7", unusedSince: s.ago(30) } });
  // The pass has read the records, and hears of containers only afterwards.
  s.hooks.checking = () => s.prepare("one", "redis:7", "postgres:16");
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.deepEqual(s.calls, ["pull postgres:16"]);
  assert.deepEqual(s.saved(), {
    "redis:7": { id: "sha256:7" },
    "postgres:16": { id: "sha256:16" },
  });
});

test("a record that can't be read is deleted, so no old period outlives a use it missed", async () => {
  using s = setup();
  s.images.set("redis:7", "sha256:7");
  writeFileSync(s.file, "{partial");
  await s.prepare("one", "redis:7");
  assert.equal(existsSync(s.file), false);
});

test("a pull that fails says which image and why; Docker decides when it can't be asked", async () => {
  using s = setup();
  const { error } = await s.prepare("one", "postgres:16", "missing:local");
  assert.match(
    String(error),
    /Could not pull the image missing:local: pull access denied/,
  );
  assert.equal(s.docker.started("workbench-one-runtime"), undefined);
  s.hooks.down = true;
  s.calls.length = 0;
  await s.prepare("two", "redis:7");
  assert.deepEqual(s.calls, []);
  assert.ok(s.docker.started("workbench-two-db"));
});

test("a recorded image goes after 14 days unused, counted from the first pass that saw it", async () => {
  using s = setup();
  s.images.set("postgres:16", "sha256:16");
  s.record({ "postgres:16": { id: "sha256:16" } });
  const prune = () => s.runtime.prunePulledImages([], []);
  assert.deepEqual(await prune(), []);
  assert.ok(
    Date.now() - Date.parse(s.saved()["postgres:16"].unusedSince) < day,
  );
  s.record({ "postgres:16": { id: "sha256:16", unusedSince: s.ago(13.9) } });
  assert.deepEqual(await prune(), []);
  s.record({ "postgres:16": { id: "sha256:16", unusedSince: s.ago(14.1) } });
  assert.deepEqual(await prune(), ["postgres:16"]);
  assert.deepEqual(s.calls, ["image rm sha256:16"]);
  assert.deepEqual(s.saved(), {});
});

test("every kind of use keeps an image and restarts its period", async () => {
  const id = "sha256:16abcdef0123";
  const cases: [string, string[], string?][] = [
    ["postgres:16", ["postgres:16"]],
    ["postgres:16", ["docker.io/library/postgres:16"]],
    ["postgres:latest", ["index.docker.io/postgres"]],
    ["localhost:5000/db:latest", ["localhost:5000/db"]],
    // A tag and a digest may be the same image.
    ["postgres:16", ["postgres@sha256:beef"]],
    ["postgres@sha256:beef", ["docker.io/library/postgres:16"]],
    ["postgres:16", [id]],
    ["postgres:16", ["16abcdef"]],
    ["postgres:16", [], id],
    ["agent:latest", []],
    ["docker:28.5.2-dind", []],
  ];
  for (const [name, inUse, container] of cases) {
    using s = setup();
    s.images.set(name, id);
    if (container) s.usedBy.add(container);
    s.record({ [name]: { id, unusedSince: s.ago(30) } });
    assert.deepEqual(await s.runtime.prunePulledImages(inUse, []), []);
    assert.deepEqual(s.saved(), { [name]: { id } }, `${name} ${inUse}`);
  }
  // Another tag, or another registry's repository, is another image.
  using s = setup();
  s.images.set("postgres:16", id);
  s.record({ "postgres:16": { id, unusedSince: s.ago(30) } });
  assert.deepEqual(
    await s.runtime.prunePulledImages(
      ["postgres:17", "ghcr.io/library/postgres:16"],
      [],
    ),
    ["postgres:16"],
  );
});

test("a definition stored for a session counts until it is archived, its preload list also then", async () => {
  using s = setup();
  await s.prepare("one", "postgres:16");
  const state = s.runtime.state("one")!;
  s.runtime.save("one", {
    ...state,
    definition: { ...state.definition, engine: { preload: ["redis:7"] } },
  });
  s.images.set("redis:7", "sha256:7");
  const old = {
    "postgres:16": { id: "sha256:16", unusedSince: s.ago(30) },
    "redis:7": { id: "sha256:7", unusedSince: s.ago(30) },
  };
  s.record(old);
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  s.record(old);
  assert.deepEqual(await s.runtime.prunePulledImages([], ["one"]), [
    "postgres:16",
  ]);
});

test("in doubt an image stays", async () => {
  using s = setup();
  const old = s.ago(30);
  s.images.set("postgres:16", "sha256:rebuilt");
  s.images.set("redis:7", "sha256:7");
  s.record({
    // The tag moved, the image is gone, the dates can't be right.
    "postgres:16": { id: "sha256:16", unusedSince: old },
    "gone:1": { id: "sha256:1", unusedSince: old },
    "redis:7": { id: "sha256:7", unusedSince: "soon" },
  });
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.deepEqual(Object.keys(s.saved()), ["redis:7"]);
  for (const unusedSince of [s.ago(-30), "0", "2001"]) {
    s.record({ "redis:7": { id: "sha256:7", unusedSince } });
    assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
    const restarted = Date.now() - Date.parse(s.saved()["redis:7"].unusedSince);
    assert.ok(restarted >= 0 && restarted < day, unusedSince);
  }
  // Docker can't say: the period starts over once it can.
  s.record({ "redis:7": { id: "sha256:7", unusedSince: old } });
  s.hooks.down = true;
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.deepEqual(s.saved(), { "redis:7": { id: "sha256:7" } });
  s.hooks.down = false;
  // A damaged or lost record only means that images stay.
  writeFileSync(s.file, "{partial");
  assert.deepEqual(await s.runtime.prunePulledImages([], []), []);
  assert.deepEqual(s.calls, []);
});

test("a session starting while its image is due keeps it, or pulls it again", async () => {
  using s = setup();
  const due = {
    "postgres:16": { id: "sha256:16", unusedSince: s.ago(30) },
  };
  s.images.set("postgres:16", "sha256:16");
  s.record(due);
  await s.prepare("first", "postgres:16");
  assert.deepEqual(s.saved(), { "postgres:16": { id: "sha256:16" } });
  // The removal is already running when the next session starts.
  s.record(due);
  let started: Promise<unknown> | undefined;
  s.hooks.removing = async () => {
    started = s.prepare("second", "postgres:16");
    await new Promise((done) => setTimeout(done, 200));
  };
  assert.deepEqual(await s.runtime.prunePulledImages([], ["first"]), [
    "postgres:16",
  ]);
  await started;
  assert.deepEqual(s.calls, ["image rm sha256:16", "pull postgres:16"]);
  assert.ok(s.docker.started("workbench-second-db"));
  assert.deepEqual(s.saved(), { "postgres:16": { id: "sha256:16" } });
});
