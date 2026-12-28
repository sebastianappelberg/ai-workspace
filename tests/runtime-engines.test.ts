import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  mkdtempDisposableSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Runtime, defaultEngineImage, hash } from "../server/runtime.ts";
import { command } from "../server/execution.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";

test("a container engine needs the owner's permission and shares the runtime's network and paths", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-engine-args-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  const r = new Runtime(
    {
      root,
      repositoryRoot: root,
      image: "agent",
      previewPorts: [42200, 42299],
    },
    docker.run,
  );
  const definition = {
    ...defaultDefinition(),
    ports: [],
    volumes: [{ name: "home", mount: "/data" }],
    engine: { preload: ["workspace-agent:local"] },
  };
  const refused = await r.prepareChecked(fixtureSession("engine", definition));
  assert.match(refused.error!, /owner must first allow it/);
  assert.equal(docker.started("workbench-engine-engine"), undefined);
  const allowed = await r.prepareChecked(
    fixtureSession("engine", definition, { allowContainerEngine: true }),
  );
  assert.equal(allowed.error, undefined);
  const engine = docker.started("workbench-engine-engine")!.join(" ");
  assert.ok(engine.includes("--privileged"));
  assert.ok(engine.includes("--network container:workbench-engine-runtime"));
  for (const mount of [
    "dst=/var/lib/docker",
    "src=workbench-engine-engine-shared,dst=/engine",
    "dst=/repo",
    "src=workbench-engine-data-home,dst=/data",
  ])
    assert.ok(engine.includes(mount), mount);
  const runtime = docker.started("workbench-engine-runtime")!.join(" ");
  assert.ok(runtime.includes("DOCKER_HOST=tcp://127.0.0.1:2375"));
  assert.ok(
    runtime.includes(
      "PATH=/opt/workbench-engine/bin:/usr/local/bin:/usr/bin:/bin:/var/cache/workbench/toolchains/bin",
    ),
  );
  assert.ok(runtime.includes("src=workbench-engine-engine-shared,dst=/engine"));
  // The engine stops before the runtime whose network it shares.
  docker.calls.length = 0;
  await r.sleep("engine");
  assert.deepEqual(
    docker.calls.filter((a) => a[0] === "stop").map((a) => a.at(-1)),
    ["workbench-engine-engine", "workbench-engine-runtime"],
  );
});

test("engine DNS follows the session network after recreation and reports startup failures", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-engine-dns-"),
  );
  const root = rootDir.path;
  const docker = fakeDocker();
  let address = "172.24.0.2",
    fail = false;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      if (
        cmd === "docker" &&
        args[0] === "inspect" &&
        args.some((a) => a.includes(".IPAddress"))
      ) {
        docker.calls.push(args);
        return { code: 0, stdout: address, stderr: "" };
      }
      if (
        cmd === "docker" &&
        args[0] === "exec" &&
        args.some((a) => a.includes("workbench-engine-dns")) &&
        fail
      )
        return {
          code: 1,
          stdout: "",
          stderr:
            "Session container-engine DNS forwarder exited; inspect engine-dns.log",
        };
      return docker.run(cmd, args, options);
    },
  );
  const definition = { ...defaultDefinition(), ports: [], engine: true };
  const target = fixtureSession("dns", definition, {
    allowContainerEngine: true,
  });
  assert.equal((await r.prepareChecked(target)).error, undefined);
  assert.ok(
    docker.started("workbench-dns-engine")!.includes("--dns=172.24.0.2"),
  );
  assert.ok(
    docker
      .started("workbench-dns-runtime")!
      .includes("net.ipv4.ip_unprivileged_port_start=0"),
  );
  const engines = docker.calls.filter(
    (a) => a[0] === "run" && a.includes("workbench-dns-engine"),
  ).length;
  await r.startEngine("dns", definition, false);
  assert.equal(
    docker.calls.filter(
      (a) => a[0] === "run" && a.includes("workbench-dns-engine"),
    ).length,
    engines,
  );
  await r.sleep("dns");
  docker.containers.delete("workbench-dns-runtime");
  docker.calls.length = 0;
  address = "172.25.0.2";
  assert.equal((await r.prepareChecked(target)).error, undefined);
  assert.ok(
    docker.started("workbench-dns-engine")!.includes("--dns=172.25.0.2"),
  );
  const launch = docker.calls.find(
    (a) => a[0] === "exec" && a.some((v) => v.includes("workbench-engine-dns")),
  )!;
  assert.equal(launch.at(-1), address);
  await r.sleep("dns");
  fail = true;
  const failure = await r.prepareChecked(target);
  assert.equal(failure.state.status, "failed");
  assert.match(failure.error!, /DNS forwarder exited; inspect engine-dns.log/);
});

// Host image IDs and sizes for template keys; `images` maps name to ID.
function templateDocker(images: Record<string, string>, size = 1000) {
  const docker = fakeDocker(images);
  const run: typeof command = async (cmd, args, options) => {
    if (
      cmd === "docker" &&
      args[0] === "image" &&
      args.includes("{{.Id}} {{.Size}}")
    ) {
      docker.calls.push(args);
      const names = args.slice(args.indexOf("{{.Id}} {{.Size}}") + 1);
      return names.every((n) => images[n])
        ? {
            code: 0,
            stdout: names.map((n) => `${images[n]} ${size}`).join("\n"),
            stderr: "",
          }
        : { code: 1, stdout: "", stderr: "No such image" };
    }
    return docker.run(cmd, args, options);
  };
  return { ...docker, run };
}

const engineDefinition = (preload = ["workspace-agent:local"]) => ({
  ...defaultDefinition(),
  ports: [],
  engine: { preload },
});

const builds = (calls: string[][]) =>
  calls.filter((a) => a[0] === "run" && a.some((x) => x.endsWith("-builder")));

const clones = (calls: string[][]) =>
  calls.filter((a) => a[0] === "run" && a.at(-1)?.startsWith("cp -a"));

test("interrupted engine copies are scoped, stopped before reuse, and discard only their partial destination", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-copy-recovery-"));
  const calls: string[][] = [];
  let unconfirmed = false;
  const runner: typeof command = async (_exe, args) => {
    calls.push(args);
    if (args[0] === "ps")
      return {
        code: 0,
        stdout: "abcdef012345 workbench-session-engine-data\n",
        stderr: "",
      };
    if (args[0] === "rm" && unconfirmed)
      return { code: 1, stdout: "", stderr: "busy", timedOut: true };
    return { code: 0, stdout: "", stderr: "" };
  };
  try {
    const runtime = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      runner,
    );
    await runtime.recoverEngineCopies();
    assert.ok(
      calls[0].includes(
        `label=workbench.engine-copy=${hash(root).slice(0, 12)}`,
      ),
    );
    assert.deepEqual(calls.slice(1), [
      ["rm", "-f", "abcdef012345"],
      ["volume", "rm", "workbench-session-engine-data"],
    ]);
    calls.length = 0;
    unconfirmed = true;
    await assert.rejects(
      runtime.recoverEngineCopies(),
      /Cannot stop an interrupted engine copy/,
    );
    assert.equal(
      calls.some((a) => a[0] === "volume"),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("failed engine copies remove their helper and partial volume; successful copies retain the volume", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-copy-cleanup-"));
  const calls: string[][] = [];
  let failed = true;
  const runner: typeof command = async (_exe, args) => {
    calls.push(args);
    return {
      code: args[0] === "run" && failed ? 1 : 0,
      stdout: "",
      stderr: args[0] === "run" && failed ? "copy failed" : "",
    };
  };
  try {
    const runtime = new Runtime(
      { root, repositoryRoot: root, image: "agent" },
      runner,
    );
    await assert.rejects(
      runtime.cloneEngineData("workbench-template", "workbench-target"),
      /copy failed/,
    );
    const name = calls[0][calls[0].indexOf("--name") + 1];
    assert.ok(
      calls[0].includes("workbench.engine-copy-destination=workbench-target"),
    );
    assert.deepEqual(calls.slice(1), [
      ["rm", "-f", name],
      ["volume", "rm", "workbench-target"],
    ]);
    calls.length = 0;
    failed = false;
    await runtime.cloneEngineData("workbench-template", "workbench-target");
    assert.deepEqual(calls.slice(1), [["rm", "-f", name]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engines with preloaded images start from one shared template and give their storage back on sleep", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-engine-template-"),
  );
  const root = rootDir.path;
  const docker = templateDocker({ "workspace-agent:local": "sha256:a1" });
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    docker.run,
  );
  const steps: string[] = [];
  const phase = (title: string) => steps.push(title);
  // Two projects with the same preload share the template.
  const first = await r.prepareChecked(
    fixtureSession("one", engineDefinition(), { allowContainerEngine: true }),
    undefined,
    phase,
  );
  assert.equal(first.error, undefined);
  assert.equal(
    (
      await r.prepareChecked(
        fixtureSession("two", engineDefinition(), {
          id: "project-2",
          allowContainerEngine: true,
        }),
        undefined,
        phase,
      )
    ).error,
    undefined,
  );
  const [build] = builds(docker.calls);
  assert.equal(builds(docker.calls).length, 1);
  // The template engine never joins a network or mounts project paths.
  assert.ok(build.join(" ").includes("--network none"));
  assert.ok(!build.join(" ").includes("/repo"));
  assert.ok(
    docker.calls.some((a) => a[0] === "stop" && a.at(-1)!.endsWith("-builder")),
    "the template engine stops cleanly before it is recorded",
  );
  const [template] = r.templates();
  assert.deepEqual(template.images, ["workspace-agent:local"]);
  const copies = clones(docker.calls).map((a) => a.join(" "));
  assert.equal(copies.length, 2);
  for (const [i, id] of ["one", "two"].entries()) {
    assert.ok(copies[i].includes(`src=${template.volume},dst=/from,readonly`));
    assert.ok(copies[i].includes(`src=workbench-${id}-engine-data,dst=/to`));
    assert.ok(copies[i].includes("--network none"));
    assert.ok(copies[i].includes("--cap-add MKNOD"));
  }
  assert.deepEqual(
    steps.filter((s) => /template/.test(s)),
    [
      "Preparing the shared engine template",
      "Copying the engine template",
      "Copying the engine template",
    ],
  );
  // Sleep removes the engine and its storage; waking copies the template again.
  docker.calls.length = 0;
  await r.sleep("one");
  assert.ok(
    docker.calls.some(
      (a) =>
        a[0] === "volume" &&
        a[1] === "rm" &&
        a[2] === "workbench-one-engine-data",
    ),
  );
  assert.equal(docker.volumes.has("workbench-one-engine-data"), false);
  assert.equal(
    (
      await r.prepareChecked(
        fixtureSession("one", engineDefinition(), {
          allowContainerEngine: true,
        }),
      )
    ).error,
    undefined,
  );
  assert.equal(builds(docker.calls).length, 0);
  assert.equal(clones(docker.calls).length, 1);
  // Release never touches a running engine or another installation's session.
  assert.equal(await r.releaseEngine("two"), false);
  assert.ok(docker.volumes.has("workbench-two-engine-data"));
  docker.volumes.add("workbench-elsewhere-engine-data");
  assert.equal(await r.releaseEngine("elsewhere"), false);
  assert.ok(docker.volumes.has("workbench-elsewhere-engine-data"));
  assert.deepEqual(await r.releasableEngines(), []);
  // A session that slept before sleep released storage is released later.
  r.save("two", { ...r.state("two")!, status: "sleeping" });
  docker.containers.delete("workbench-two-engine");
  assert.deepEqual(await r.releasableEngines(), ["two"]);
  assert.equal(await r.releaseEngine("two"), true);
  assert.equal(docker.volumes.has("workbench-two-engine-data"), false);
  assert.deepEqual(await r.releasableEngines(), []);
});

test("a ready engine copy is taken over by the next engine and refilled in the background", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-engine-spare-"),
  );
  const root = rootDir.path;
  const images: Record<string, string> = {
    "workspace-agent:local": "sha256:a1",
  };
  const docker = templateDocker(images);
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    docker.run,
  );
  const settle = async () => {
    for (let i = 0; i < 50 && (r as any).templateBuild; i++)
      await new Promise((d) => setTimeout(d, 10));
  };
  const upkeep = async () => {
    await r.maintainEngineTemplates([["workspace-agent:local"]]);
    await settle();
  };
  await upkeep();
  assert.equal(r.templates()[0].spare, undefined);
  await upkeep();
  const spare = r.templates()[0].spare!;
  assert.match(spare, /^workbench-engine-spare-[0-9a-f]{24}-[0-9a-f]{8}$/);
  assert.ok(docker.volumes.has(spare));
  const steps: string[] = [];
  docker.calls.length = 0;
  const result = await r.prepareChecked(
    fixtureSession("s", engineDefinition(), { allowContainerEngine: true }),
    undefined,
    (title) => steps.push(title),
  );
  assert.equal(result.error, undefined);
  assert.ok(steps.includes("Using a ready engine copy"));
  assert.equal(clones(docker.calls).length, 0);
  assert.ok(
    docker
      .started("workbench-s-engine")!
      .includes(`type=volume,src=${spare},dst=/var/lib/docker`),
  );
  assert.equal(r.state("s")!.engineVolume, spare);
  assert.equal(r.templates()[0].spare, undefined);
  // The taken copy belongs to the session now and is not swept.
  await upkeep();
  const next = r.templates()[0].spare!;
  assert.ok(next && next !== spare);
  assert.ok(docker.volumes.has(spare));
  // Copies nothing refers to are removed.
  const stray = `workbench-engine-spare-${r.templates()[0].key}-deadbeef`;
  docker.volumes.add(stray);
  await upkeep();
  assert.equal(docker.volumes.has(stray), false);
  assert.ok(docker.volumes.has(spare) && docker.volumes.has(next));
  // Sleep releases the taken copy; a rebuilt image removes the old
  // template together with its ready copy.
  await r.sleep("s");
  assert.equal(docker.volumes.has(spare), false);
  assert.equal(r.state("s")!.engineVolume, undefined);
  images["workspace-agent:local"] = "sha256:a2";
  await upkeep();
  assert.equal(docker.volumes.has(next), false);
  assert.equal(r.templates().length, 1);
  assert.equal((await r.storageReport()).templates[0].readyCopy, false);
});

test("a failed template copy falls back to loading images, while missing disk space stops preparation", async (t) => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-engine-fallback-"),
  );
  const root = rootDir.path;
  const docker = templateDocker({ "workspace-agent:local": "sha256:a1" });
  let clone = 0;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      if (
        cmd === "docker" &&
        args[0] === "run" &&
        args.at(-1)?.startsWith("cp -a")
      ) {
        docker.calls.push(args);
        return {
          code: clone,
          stdout: "",
          stderr: "cp: cannot preserve xattr",
        };
      }
      return docker.run(cmd, args, options);
    },
  );
  t.mock.method(r, "transfer", async () => {});
  const steps: string[] = [];
  clone = 1;
  const result = await r.prepareChecked(
    fixtureSession("s", engineDefinition(), { allowContainerEngine: true }),
    undefined,
    (title) => steps.push(title),
  );
  assert.equal(result.error, undefined);
  assert.ok(
    steps.includes(
      "Engine template unavailable; copying preloaded images directly",
    ),
  );
  // The partial copy is removed and the engine still starts.
  assert.equal(docker.volumes.has("workbench-s-engine-data"), false);
  assert.ok(docker.started("workbench-s-engine"));
  const huge = templateDocker({ "workspace-agent:local": "sha256:b2" }, 1e18);
  const full = new Runtime(
    { root: resolve(root, "full"), repositoryRoot: root, image: "agent" },
    huge.run,
  );
  const refused = await full.prepareChecked(
    fixtureSession("t", engineDefinition(), { allowContainerEngine: true }),
  );
  assert.match(
    refused.error!,
    /Not enough free disk space for the container engine: 2000000000\.0 GB needed/,
  );
  assert.equal(builds(huge.calls).length, 0);
  const absent = await full.prepareChecked(
    fixtureSession("u", engineDefinition(["missing:1"]), {
      allowContainerEngine: true,
    }),
  );
  assert.match(absent.error!, /A preloaded image is not on the host engine/);
});

test("template upkeep builds in the background, replaces rebuilt images and keeps unused templates for a while", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-engine-upkeep-"),
  );
  const root = rootDir.path;
  const images: Record<string, string> = {
    "workspace-agent:local": "sha256:a1",
    "postgres:17": "sha256:p1",
  };
  const docker = templateDocker(images);
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    docker.run,
  );
  const settle = async () => {
    for (let i = 0; i < 50 && (r as any).templateBuild; i++)
      await new Promise((d) => setTimeout(d, 10));
  };
  await r.maintainEngineTemplates([
    ["workspace-agent:local"],
    ["workspace-agent:local"],
    [],
  ]);
  await settle();
  const [agent] = r.templates();
  assert.equal(r.templates().length, 1);
  // An unused template stays during its grace period.
  await r.maintainEngineTemplates([["postgres:17"]]);
  await settle();
  assert.equal(r.templates().length, 2);
  // A rebuilt image supersedes its template at once.
  images["workspace-agent:local"] = "sha256:a2";
  await r.maintainEngineTemplates([["workspace-agent:local"], ["postgres:17"]]);
  await settle();
  const after = r.templates();
  assert.equal(after.length, 2);
  assert.ok(!after.some((t) => t.key === agent.key));
  assert.equal(docker.volumes.has(agent.volume), false);
  // Partial volumes of interrupted builds are removed; other installations' are not listed.
  docker.volumes.add("workbench-engine-template-0123456789abcdef01234567");
  await r.maintainEngineTemplates([["workspace-agent:local"], ["postgres:17"]]);
  assert.equal(
    docker.volumes.has("workbench-engine-template-0123456789abcdef01234567"),
    false,
  );
  assert.ok(
    docker.calls.some(
      (a) =>
        a[0] === "volume" &&
        a[1] === "ls" &&
        a.at(-1)!.startsWith("label=workbench.engine-template="),
    ),
  );
  const report = await r.storageReport();
  assert.equal(report.templates.length, 2);
  assert.ok(report.freeBytes["the workbench data disk"]! > 0);
});

test("engine provisioning settles before a failed preparation releases the session, so later configuration stands", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-engine-settle-"),
  );
  const root = rootDir.path;
  const docker = templateDocker({ "workspace-agent:local": "sha256:a1" });
  let slow = false,
    broken = false;
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      if (cmd === "docker" && args.includes("{{.Id}} {{.Size}}") && slow)
        await new Promise((done) => setTimeout(done, 300));
      if (cmd === "docker" && args[0] === "network" && broken) {
        docker.calls.push(args);
        return { code: 1, stdout: "", stderr: "network unavailable" };
      }
      return docker.run(cmd, args, options);
    },
  );
  const settle = async () => {
    for (let i = 0; i < 50 && (r as any).templateBuild; i++)
      await new Promise((d) => setTimeout(d, 10));
  };
  for (let i = 0; i < 2; i++) {
    await r.maintainEngineTemplates([["workspace-agent:local"]]);
    await settle();
  }
  const spare = r.templates()[0].spare!;
  assert.ok(spare);
  // Provisioning is still waiting for host images when preparation fails.
  slow = broken = true;
  const failed = await r.prepareChecked(
    fixtureSession("s", engineDefinition(), { allowContainerEngine: true }),
  );
  assert.match(failed.error!, /network unavailable/);
  broken = slow = false;
  const plain = { ...defaultDefinition(), ports: [] };
  await r.configure("s", plain);
  await new Promise((done) => setTimeout(done, 500));
  const state = r.state("s")!;
  assert.equal(state.generation, 1);
  assert.equal(state.definition.engine, undefined);
  assert.equal(state.engineVolume, undefined);
  // The copy taken over by the failed preparation went with the engine.
  assert.equal(docker.volumes.has(spare), false);
});

test("unused engine images and their CLI copies are removed", async () => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-prune-images-"),
  );
  const root = rootDir.path;
  const calls: string[] = [];
  const r = new Runtime(
    { root, repositoryRoot: root, image: "agent" },
    async (cmd, args, options) => {
      if (cmd !== "docker") return command(cmd, args, options);
      const call = args.join(" ");
      calls.push(call);
      const current = `workbench-engine-cli-${hash(defaultEngineImage).slice(0, 12)}`;
      if (call.startsWith("volume ls"))
        return {
          code: 0,
          stdout: [
            `${current}\t${defaultEngineImage}`,
            "workbench-engine-cli-aaaaaaaaaaaa\tdocker:27.0.0-dind",
            "workbench-engine-cli-bbbbbbbbbbbb\tdocker:26.0.0-dind",
            "workbench-engine-cli-cccccccccccc\t",
            "unrelated-workbench-engine-cli-x\tdocker:25.0.0-dind",
          ].join("\n"),
          stderr: "",
        };
      // A session engine still uses the CLI copied from 26.0.0.
      if (call === "volume rm workbench-engine-cli-bbbbbbbbbbbb")
        return { code: 1, stdout: "", stderr: "volume is in use" };
      return { code: 0, stdout: "", stderr: "" };
    },
  );
  await r.pruneImages();
  const removals = calls.filter((c) => / rm /.test(` ${c} `));
  assert.deepEqual(removals, [
    "volume rm workbench-engine-cli-aaaaaaaaaaaa",
    "image rm docker:27.0.0-dind",
    "volume rm workbench-engine-cli-bbbbbbbbbbbb",
    // A CLI copy from before images were recorded names no image.
    "volume rm workbench-engine-cli-cccccccccccc",
  ]);
});

test("startEngine caps DinD container memory by default and respects engineMemoryLimit", async () => {
  for (const [configured, expected] of [
    [undefined, "--memory=2048m"],
    ["3g", "--memory=3g"],
    ["512m", "--memory=512m"],
  ] as const) {
    using rootDir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-engine-memory-"),
    );
    const root = rootDir.path;
    const docker = fakeDocker();
    const r = new Runtime(
      {
        root,
        repositoryRoot: root,
        image: "agent",
        engineMemoryLimit: configured,
      },
      docker.run,
    );
    const definition = { ...defaultDefinition(), ports: [], engine: true };
    const result = await r.prepareChecked(
      fixtureSession("mem", definition, { allowContainerEngine: true }),
    );
    assert.equal(result.error, undefined);
    const engineArgs = docker.started("workbench-mem-engine")!;
    assert.ok(engineArgs.includes("--pids-limit=8192"));
    assert.ok(engineArgs.includes(expected), engineArgs.join(" "));
  }
});

test("buildTemplate caps template builder memory to 1024m or lower engineMemoryLimit", async () => {
  for (const [configured, expected] of [
    [undefined, "--memory=1024m"],
    ["4g", "--memory=1024m"],
    ["512m", "--memory=512m"],
  ] as const) {
    using rootDir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-template-memory-"),
    );
    const root = rootDir.path;
    const docker = templateDocker({ "workspace-agent:local": "sha256:m1" });
    const r = new Runtime(
      {
        root,
        repositoryRoot: root,
        image: "agent",
        engineMemoryLimit: configured,
      },
      docker.run,
    );
    const result = await r.prepareChecked(
      fixtureSession("tpl", engineDefinition(), { allowContainerEngine: true }),
    );
    assert.equal(result.error, undefined);
    const [build] = builds(docker.calls);
    assert.ok(build, "expected template builder container to start");
    assert.ok(build.includes(expected), build.join(" "));
  }
});

test("preload refreshes an existing tag in a session engine when the host image ID changed, even across different image stores", async (t) => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-stale-preload-"),
  );
  const root = rootDir.path;
  // Simulate a containerd-store host (manifest digests) and a classic DinD
  // engine (config digests) whose raw IDs never match for the same image.
  const hostImgs: Record<string, string> = {
    "node:22": "sha256:host-node-1",
    "workspace-agent:local": "sha256:host-manifest-1",
  };
  const engineImgs: Record<string, string> = {
    "workspace-agent:local": "sha256:dind-config-1",
  };
  const base = templateDocker(hostImgs);
  const run: typeof command = async (cmd, args, options) => {
    if (
      cmd === "docker" &&
      args[0] === "exec" &&
      args[2] === "docker" &&
      args[3] === "image" &&
      args[4] === "inspect"
    ) {
      base.calls.push(args);
      const img = args.at(-1)!;
      return engineImgs[img]
        ? { code: 0, stdout: engineImgs[img], stderr: "" }
        : { code: 1, stdout: "", stderr: "No such image" };
    }
    return base.run(cmd, args, options);
  };
  const r = new Runtime(
    { root, repositoryRoot: root, image: "workspace-agent:local" },
    run,
  );
  const transferred: [string, string][] = [];
  let transferCount = 0;
  t.mock.method(r, "transfer", async (image: string, engine: string) => {
    transferred.push([image, engine]);
    engineImgs[image] = `sha256:dind-config-${++transferCount + 1}`;
  });
  const definition = {
    ...engineDefinition(["workspace-agent:local"]),
    image: "node:22",
  };
  const session = fixtureSession("preload", definition, {
    allowContainerEngine: true,
  });

  // Initial prepare provisions from the template and records both host and DinD
  // IDs; reuse succeeds even though DinD's own image ID differs from the host's.
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.deepEqual(
    r.state("preload")?.preloadedImages?.["workspace-agent:local"],
    { host: "sha256:host-manifest-1", engine: "sha256:dind-config-1" },
  );
  const phases: string[] = [];
  assert.equal(
    (await r.prepareChecked(session, undefined, (title) => phases.push(title)))
      .error,
    undefined,
  );
  assert.deepEqual(phases, []);
  assert.deepEqual(transferred, []);

  // Host updates workspace-agent:local to a new manifest digest while node:22
  // (the runtime image) is unchanged. Prepare transfers the new image once and
  // records the new host and DinD IDs; subsequent prepare reuses it despite
  // differing host/DinD digests.
  hostImgs["workspace-agent:local"] = "sha256:host-manifest-2";
  const stalePhases: string[] = [];
  const refreshed = await r.prepareChecked(session, undefined, (title) =>
    stalePhases.push(title),
  );
  assert.equal(refreshed.error, undefined);
  assert.ok(
    stalePhases.includes("Copying a preloaded image into the engine"),
    `expected preload copy phase, got: ${stalePhases.join(", ")}`,
  );
  assert.deepEqual(transferred, [
    ["workspace-agent:local", r.name("preload", "engine")],
  ]);
  assert.deepEqual(
    r.state("preload")?.preloadedImages?.["workspace-agent:local"],
    { host: "sha256:host-manifest-2", engine: "sha256:dind-config-2" },
  );
  assert.notEqual(
    engineImgs["workspace-agent:local"],
    hostImgs["workspace-agent:local"],
  );

  // Subsequent prepare reuses the engine with no further transfers.
  const againPhases: string[] = [];
  assert.equal(
    (
      await r.prepareChecked(session, undefined, (title) =>
        againPhases.push(title),
      )
    ).error,
    undefined,
  );
  assert.deepEqual(againPhases, []);
  assert.equal(transferred.length, 1);

  // If the session pulls, builds, or retags an older image under the preloaded
  // name inside DinD while the host ID is unchanged, prepare detects the DinD
  // ID change and transfers the current image again.
  engineImgs["workspace-agent:local"] = "sha256:dind-config-1";
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.equal(transferred.length, 2);
  assert.deepEqual(
    r.state("preload")?.preloadedImages?.["workspace-agent:local"],
    { host: "sha256:host-manifest-2", engine: "sha256:dind-config-3" },
  );

  // Subsequent prepare reuses the refreshed DinD image with no further transfers.
  const afterRetagPhases: string[] = [];
  assert.equal(
    (
      await r.prepareChecked(session, undefined, (title) =>
        afterRetagPhases.push(title),
      )
    ).error,
    undefined,
  );
  assert.deepEqual(afterRetagPhases, []);
  assert.equal(transferred.length, 2);

  // If the image is removed inside DinD while the host ID is unchanged, prepare
  // detects it is missing and transfers it again.
  delete engineImgs["workspace-agent:local"];
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.equal(transferred.length, 3);

  // A legacy template on disk for the current host image ID without
  // engineImages is rebuilt with DinD IDs (removing any old spare volume)
  // rather than adopted without an engine ID, and a stored state missing its
  // engine ID is never reused without refreshing.
  const currentKey = (await r.templateKey(["workspace-agent:local"])).key;
  const seedSession = fixtureSession("seed-preload", definition, {
    allowContainerEngine: true,
  });
  assert.equal((await r.prepareChecked(seedSession)).error, undefined);
  const currentTemplate = r.template(currentKey);
  assert.ok(currentTemplate?.engineImages?.["workspace-agent:local"]);
  const staleSpare = `workbench-engine-spare-${currentKey}-oldspare`;
  base.volumes.add(staleSpare);
  const templatePath = resolve(root, "engine-templates", `${currentKey}.json`);
  const legacyTemplate = { ...currentTemplate, spare: staleSpare };
  delete legacyTemplate.engineImages;
  writeFileSync(templatePath, JSON.stringify(legacyTemplate));
  const buildsBefore = builds(base.calls).length;
  const legacySession = fixtureSession("legacy-preload", definition, {
    allowContainerEngine: true,
  });
  assert.equal((await r.prepareChecked(legacySession)).error, undefined);
  assert.equal(builds(base.calls).length, buildsBefore + 1);
  assert.equal(base.volumes.has(staleSpare), false);
  assert.equal(
    r.template(currentKey)?.engineImages?.["workspace-agent:local"],
    engineImgs["workspace-agent:local"],
  );
  assert.deepEqual(
    r.state("legacy-preload")?.preloadedImages?.["workspace-agent:local"],
    {
      host: "sha256:host-manifest-2",
      engine: engineImgs["workspace-agent:local"],
    },
  );
  // Even if a session's saved state lacks an engine ID, tryReuseReady declines
  // reuse and preload refreshes + records the DinD ID.
  const st = r.state("legacy-preload")!;
  writeFileSync(
    resolve(r.directory("legacy-preload"), "runtime.json"),
    JSON.stringify({
      ...st,
      preloadedImages: {
        "workspace-agent:local": { host: "sha256:host-manifest-2" },
      },
    }),
  );
  const transfersBefore = transferred.length;
  assert.equal((await r.prepareChecked(legacySession)).error, undefined);
  assert.equal(transferred.length, transfersBefore + 1);
  assert.deepEqual(
    r.state("legacy-preload")?.preloadedImages?.["workspace-agent:local"],
    {
      host: "sha256:host-manifest-2",
      engine: engineImgs["workspace-agent:local"],
    },
  );
});

test("replacing a stale runtime removes its engine first so interruption after runtime recreation still recreates the engine", async (t) => {
  using rootDir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-stale-engine-interrupt-"),
  );
  const root = rootDir.path;
  const hostImgs: Record<string, string> = {
    "workspace-agent:local": "sha256:v1",
  };
  const base = templateDocker(hostImgs);
  let interruptAfterRuntimeRun = false;
  const runtimeName = "workbench-engint-runtime";
  const engineName = "workbench-engint-engine";
  const run: typeof command = async (cmd, args, options) => {
    const res = await base.run(cmd, args, options);
    if (
      interruptAfterRuntimeRun &&
      cmd === "docker" &&
      args[0] === "run" &&
      args[args.indexOf("--name") + 1] === runtimeName
    ) {
      interruptAfterRuntimeRun = false;
      throw new Error("Worker interrupted after recreating runtime");
    }
    return res;
  };
  const r = new Runtime(
    { root, repositoryRoot: root, image: "workspace-agent:local" },
    run,
  );
  const transferred: [string, string][] = [];
  t.mock.method(r, "transfer", async (image: string, engine: string) => {
    transferred.push([image, engine]);
  });
  assert.equal(r.name("engint"), runtimeName);
  assert.equal(r.name("engint", "engine"), engineName);
  const session = fixtureSession("engint", engineDefinition(), {
    allowContainerEngine: true,
  });

  // Initial prepare starts both runtime and engine.
  assert.equal((await r.prepareChecked(session)).error, undefined);
  assert.ok(base.containers.has(runtimeName));
  assert.ok(base.containers.has(engineName));

  // Move runtime image tag and interrupt immediately after recreating the runtime container.
  hostImgs["workspace-agent:local"] = "sha256:v2";
  interruptAfterRuntimeRun = true;
  base.calls.length = 0;
  const interrupted = await r.prepareChecked(session);
  assert.match(interrupted.error ?? "", /Worker interrupted/);
  // Engine was removed before runtime was removed, so no old engine lingers on the dead network namespace.
  const engRm = base.calls.findIndex(
    (a) => a[0] === "rm" && a.at(-1) === engineName,
  );
  const rtRm = base.calls.findIndex(
    (a) => a[0] === "rm" && a.at(-1) === runtimeName,
  );
  assert.ok(
    engRm >= 0 && rtRm > engRm,
    "engine must be removed before runtime",
  );
  assert.equal(base.containers.has(engineName), false);

  // Retrying preparation sees the runtime up to date and recreates the missing engine attached to it.
  base.calls.length = 0;
  const recovered = await r.prepareChecked(session);
  assert.equal(recovered.error, undefined);
  assert.ok(base.containers.has(engineName));
  assert.ok(
    base.calls.some(
      (a) => a[0] === "run" && a[a.indexOf("--name") + 1] === engineName,
    ),
    "expected retry to recreate the engine container",
  );
});
