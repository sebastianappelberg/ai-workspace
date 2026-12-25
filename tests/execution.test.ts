import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  command,
  containerPidsArg,
  buildCacheLimit,
  containerPidsLimit,
  defaultEngineMemoryLimit,
  engineMemoryArg,
  engineMemoryLimit,
  pipeCommands,
  stopSubscriptionContainer,
  templateEngineMemoryArg,
  templateEngineMemoryLimit,
} from "../server/execution.ts";

test("commands survive a child closing stdin and preserve its causal error", async () => {
  const result = await command(
    process.execPath,
    ["-e", "process.stderr.write('setup failed'); process.exit(23)"],
    {
      input: "x".repeat(16 * 1024 * 1024),
    },
  );
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /setup failed/);
});

test("commands reject spawn errors without an unhandled stdin error", async () => {
  await assert.rejects(
    command("workbench-nonexistent-executable", [], {
      input: "x".repeat(1024 * 1024),
    }),
    /ENOENT/,
  );
});

function pair(sourceCode: string, destinationCode: string) {
  return [
    spawn(process.execPath, ["-e", sourceCode], {
      stdio: ["ignore", "pipe", "pipe"],
    }),
    spawn(process.execPath, ["-e", destinationCode], {
      stdio: ["pipe", "ignore", "pipe"],
    }),
  ] as const;
}

test("image pipes finish only after the consumer has loaded all input", async () => {
  const children = pair(
    "process.stdout.end('image archive')",
    "let s=''; process.stdin.on('data', b=>s+=b); process.stdin.on('end',()=>process.exit(s==='image archive'?0:1))",
  );
  await pipeCommands(...children);
  assert.equal(children[0].exitCode, 0);
  assert.equal(children[1].exitCode, 0);
});

test("a failed image loader cannot crash the worker or leave its exporter running", async () => {
  const children = pair(
    "setInterval(()=>process.stdout.write(Buffer.alloc(1024*1024)),1)",
    "process.stderr.write('engine disappeared'); process.exit(23)",
  );
  await assert.rejects(pipeCommands(...children), /engine disappeared/);
  for (const child of children)
    assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test("a failed image exporter stops a waiting loader", async () => {
  const children = pair(
    "process.stderr.write('export failed'); process.exit(23)",
    "process.stdin.resume(); setInterval(()=>{},1000)",
  );
  await assert.rejects(pipeCommands(...children), /export failed/);
  for (const child of children)
    assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test("image pipes bound hung subprocesses and reap both sides", async () => {
  const children = pair(
    "setInterval(()=>{},1000)",
    "process.stdin.resume(); setInterval(()=>{},1000)",
  );
  await assert.rejects(
    pipeCommands(...children, { timeoutMs: 100 }),
    /timed out/,
  );
  for (const child of children)
    assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test("image pipes handle an exporter that cannot spawn", async () => {
  const source = spawn("workbench-nonexistent-executable", [], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const destination = spawn(
    process.execPath,
    ["-e", "process.stdin.resume(); setInterval(()=>{},1000)"],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  await assert.rejects(pipeCommands(source, destination), /ENOENT/);
  assert.ok(destination.exitCode !== null || destination.signalCode !== null);
});

test("worker shutdown cancels image copies and reaps both clients", async () => {
  const controller = new AbortController();
  const children = pair(
    "setInterval(()=>{},1000)",
    "process.stdin.resume(); setInterval(()=>{},1000)",
  );
  const finished = pipeCommands(...children, { signal: controller.signal });
  controller.abort();
  await assert.rejects(finished, /cancelled/);
  for (const child of children)
    assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test("a timed-out Docker stop permits recovery only after termination is independently confirmed", async () => {
  for (const state of ["false", "true", "unavailable"] as const) {
    const runner: typeof command = async (_exe, args) =>
      args[0] === "stop"
        ? { code: 1, stdout: "", stderr: "slow daemon", timedOut: true }
        : { code: state === "unavailable" ? 1 : 0, stdout: state, stderr: "" };
    if (state === "false") await stopSubscriptionContainer("fixture", runner);
    else
      await assert.rejects(
        stopSubscriptionContainer("fixture", runner),
        /Cannot confirm/,
      );
  }
});

test("project container pids limits default to 1024 and always remain finite", () => {
  const config = { root: "/unused", repositoryRoot: "/unused", image: "test" };
  assert.equal(containerPidsArg(config), "--pids-limit=1024");
  assert.equal(
    containerPidsArg({ ...config, containerPidsLimit: 2048 }),
    "--pids-limit=2048",
  );
  for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => containerPidsLimit(value), /positive safe integer/);
});

test("the build cache limit is a size or off, 2GB unless set", () => {
  assert.equal(buildCacheLimit(), "2GB");
  for (const value of ["off", "500MB", "20GB"])
    assert.equal(buildCacheLimit(value), value);
  for (const value of ["", "0GB", "2", "2 GB", "all", "2GB --all"])
    assert.throws(() => buildCacheLimit(value), /BUILD_CACHE_LIMIT must be/);
});

test("engine memory limits default to 2048m/1024m, validate sizes, and cap template builds", () => {
  const config = { root: "/unused", repositoryRoot: "/unused", image: "test" };
  assert.equal(defaultEngineMemoryLimit, "2048m");
  assert.equal(templateEngineMemoryLimit, "1024m");
  assert.equal(engineMemoryLimit(), "2048m");
  assert.equal(engineMemoryArg(config), "--memory=2048m");
  assert.equal(templateEngineMemoryArg(config), "--memory=1024m");

  assert.equal(engineMemoryLimit("256m"), "256m");
  assert.equal(engineMemoryLimit("512m"), "512m");
  assert.equal(engineMemoryLimit("4G"), "4g");
  assert.equal(
    engineMemoryArg({ ...config, engineMemoryLimit: "4G" }),
    "--memory=4g",
  );
  assert.equal(
    templateEngineMemoryArg({ ...config, engineMemoryLimit: "4g" }),
    "--memory=1024m",
  );
  assert.equal(
    templateEngineMemoryArg({ ...config, engineMemoryLimit: "512m" }),
    "--memory=512m",
  );

  for (const value of [
    "",
    "0m",
    "128m",
    "255m",
    "2048",
    "2GB",
    "2 g",
    "2048m --privileged",
    "-1g",
  ])
    assert.throws(
      () => engineMemoryLimit(value),
      /ENGINE_MEMORY_LIMIT must be/,
    );
});
