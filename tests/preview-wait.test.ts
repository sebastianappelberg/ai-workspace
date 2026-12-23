// Preview readiness waits on real timers and sockets, so these run apart
// from the other runtime tests and side by side, each with its own runtime.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Runtime } from "../server/runtime.ts";
import { defaultDefinition } from "../shared/types.ts";
import { fakeDocker, fixtureSession } from "./runtime-fixture.ts";

/**
 * A published preview port whose application is not up until `open` is set.
 * Like Docker's, it drops connections until then. It stays bound throughout:
 * once released, a concurrent test could take it and answer in its place.
 */
async function publishedPort() {
  const preview = { open: false, port: 0, close: () => void server.close() };
  const server = createServer((_, response) =>
    preview.open ? response.end("ok") : response.destroy(),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  preview.port = (server.address() as AddressInfo).port;
  return preview;
}

describe("preview waits", { concurrency: true }, () => {
  test("a preview is awaited while its process runs and fails once the process exits", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-preview-wait-"));
    const preview = await publishedPort();
    try {
      let running = true;
      const docker = fakeDocker();
      const r = new Runtime(
        { root, repositoryRoot: root, image: "agent" },
        async (cmd, args, options) =>
          cmd === "docker" &&
          args[0] === "exec" &&
          args.some((a) => a.includes("/proc/net/tcp"))
            ? { code: running ? 0 : 1, stdout: "", stderr: "" }
            : docker.run(cmd, args, options),
      );
      mkdirSync(resolve(r.directory("s"), "logs"), { recursive: true });
      writeFileSync(
        resolve(r.directory("s"), "logs", "preview.log"),
        "compile error: missing package\n",
      );
      const services = [
        { port: 5173, target: `http://127.0.0.1:${preview.port}` },
      ];
      // A slow build keeps the preview down past several polls.
      setTimeout(() => (preview.open = true), 1500);
      await r.awaitPreview("s", services, 30_000);
      preview.open = false;
      running = false;
      await assert.rejects(
        r.awaitPreview("s", services, 30_000),
        /exited before port 5173 opened\. compile error: missing package/,
      );
      running = true;
      await assert.rejects(
        r.awaitPreview("s", services, 600),
        /did not open within 1 seconds/,
      );
    } finally {
      preview.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a broken preview stops blocking turns: loopback listeners fail at once, repeat timeouts are short and rebuilds restart it", async () => {
    const root = mkdtempSync(resolve(tmpdir(), "workbench-preview-repeat-"));
    const preview = await publishedPort();
    try {
      let probe = 0;
      const docker = fakeDocker();
      const r = new Runtime(
        { root, repositoryRoot: root, image: "agent" },
        async (cmd, args, options) => {
          if (cmd === "docker" && args[0] === "port")
            return {
              code: 0,
              stdout: `127.0.0.1:${preview.port}\n`,
              stderr: "",
            };
          if (
            cmd === "docker" &&
            args[0] === "exec" &&
            args.some((a) => a.includes("/proc/net/tcp"))
          ) {
            docker.calls.push(args);
            return { code: probe, stdout: "", stderr: "" };
          }
          return docker.run(cmd, args, options);
        },
      );
      r.previewWait = { start: 1500, repeat: 600 };
      const definition = {
        ...defaultDefinition(),
        ports: [5173],
        refresh: "npm run build",
        start: "npm start",
        previewAlwaysOn: true,
      };
      const steps: string[] = [];
      const phase = (title: string) => steps.push(title);
      const first = await r.prepareChecked(
        fixtureSession("s", definition),
        undefined,
        phase,
      );
      assert.match(first.error!, /did not open within 2 seconds/);
      assert.ok(!steps.includes("Checking the preview briefly"));
      // Unchanged code and definition: the next turn checks only briefly.
      steps.length = 0;
      const repeated = await r.prepareChecked(
        fixtureSession("s", definition),
        undefined,
        phase,
      );
      assert.match(repeated.error!, /did not open within 1 seconds/);
      assert.ok(steps.includes("Checking the preview briefly"));
      // An explicit environment retry still waits the full time.
      const retried = await r.prepareChecked(
        fixtureSession("s", definition),
        undefined,
        undefined,
        { fullPreviewWait: true },
      );
      assert.match(retried.error!, /did not open within 2 seconds/);
      // The rebuild restarts a preview left running by an earlier attempt.
      const order = docker.calls
        .filter((a) => a[0] === "exec")
        .map((a) =>
          a.at(-1) === "npm run build"
            ? "refresh"
            : // Not the clean-up before a build, which looks for its mark alone.
              a.some((x) => /signal\.SIGTERM/.test(x) && /PREVIEW=1/.test(x))
              ? "stop"
              : undefined,
        )
        .filter(Boolean);
      assert.deepEqual(order.slice(0, 2), ["refresh", "stop"]);
      // A listener only the container can reach fails without waiting.
      probe = 3;
      r.previewWait = { start: 60_000, repeat: 60_000 };
      const started = Date.now();
      const loopback = await r.prepareChecked(fixtureSession("s", definition));
      assert.match(
        loopback.error!,
        /listens only on loopback inside the container.*0\.0\.0\.0:5173/,
      );
      assert.ok(Date.now() - started < 10_000);
      // Once the preview opens, the timeout is forgotten.
      probe = 0;
      preview.open = true;
      const ready = await r.prepareChecked(fixtureSession("s", definition));
      assert.equal(ready.error, undefined);
      assert.equal(ready.state.status, "ready");
      assert.equal(r.state("s")!.previewTimeout, undefined);
    } finally {
      preview.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(
    "a failed preview port cancels and drains sibling polls before returning or publishing failure",
    { timeout: 10_000 },
    async () => {
      for (const background of [false, true]) {
        const root = mkdtempSync(resolve(tmpdir(), "workbench-multi-preview-"));
        const docker = fakeDocker();
        let pendingArrived!: () => void,
          pendingClosed!: () => void,
          probeEntered!: () => void,
          retryEntered!: () => void,
          releaseProbe!: () => void,
          errorMade!: () => void;
        const pendingRequest = new Promise<void>(
          (done) => (pendingArrived = done),
        );
        const closedRequest = new Promise<void>(
          (done) => (pendingClosed = done),
        );
        const enteredProbe = new Promise<void>((done) => (probeEntered = done));
        const enteredRetry = new Promise<void>((done) => (retryEntered = done));
        const heldProbe = new Promise<void>((done) => (releaseProbe = done));
        const causalFailure = new Promise<void>((done) => (errorMade = done));
        let requests = 0,
          probes = 0,
          closed = false;
        const server = createServer((request, response) => {
          requests++;
          if (request.url === "/pending") {
            response.on("close", pendingClosed);
            pendingArrived();
          } else response.destroy();
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const services = [
          { port: 5173, target: origin + "/failed" },
          { port: 5174, target: origin + "/pending" },
          { port: 5175, target: origin + "/retry" },
          { port: 5176, target: origin + "/retry" },
        ];
        const runtime = new Runtime(
          { root, repositoryRoot: root, image: "fixture" },
          async (cmd, args, options) => {
            if (
              cmd === "docker" &&
              args[0] === "exec" &&
              services.some((s) => String(s.port) === args.at(-1))
            ) {
              probes++;
              if (closed) return { code: 1, stdout: "", stderr: "closed" };
              if (args.at(-1) === "5173") {
                await Promise.all([pendingRequest, enteredProbe, enteredRetry]);
                return { code: 3, stdout: "", stderr: "loopback listener" };
              }
              if (args.at(-1) === "5175") {
                probeEntered();
                await heldProbe;
              }
              if (args.at(-1) === "5176") retryEntered();
              return { code: 0, stdout: "", stderr: "" };
            }
            return docker.run(cmd, args, options);
          },
        );
        runtime.logs = async () => {
          errorMade();
          return [{ name: "preview.log", content: "original startup error" }];
        };
        try {
          const definition = {
            ...defaultDefinition(),
            start: "preview",
            ports: services.map((s) => s.port),
          };
          const base = await runtime.initialize("s");
          runtime.save("s", {
            definition,
            baseRevision: base,
            revision: base,
            branch: "workbench/s",
            status: "ready",
            generation: 0,
            services,
            preview: { status: "starting", attempt: "multi-port" },
          });
          if (background) runtime.resumePreviewCheck("s");
          let finished = false;
          const waiting = (
            background
              ? runtime.waitForPreview("s")
              : runtime.awaitPreview("s", services, 3000)
          )
            .then(
              () => undefined,
              (error: Error) => error,
            )
            .then((error) => {
              finished = true;
              return error;
            });
          await causalFailure;
          await new Promise((done) => setImmediate(done));
          assert.equal(
            finished,
            false,
            "failure must wait for an in-flight sibling probe",
          );
          if (background)
            assert.equal(runtime.state("s")?.preview?.status, "starting");
          await closedRequest;
          releaseProbe();
          const error = await waiting;
          assert.match(
            error!.message,
            /Preview port 5173 listens only on loopback/,
          );
          assert.match(error!.message, /original startup error/);
          if (background) {
            assert.equal(runtime.state("s")?.preview?.status, "failed");
            await runtime.stopPreviewChecks();
            await runtime.sleep("s");
            await runtime.configure("s", {
              ...definition,
              variables: { GENERATION: "replacement" },
            });
          }
          const stopped = { requests, probes };
          await new Promise((done) => setTimeout(done, 650));
          assert.deepEqual(
            { requests, probes },
            stopped,
            "no orphan polls after failure or lifecycle changes",
          );
        } finally {
          closed = true;
          releaseProbe();
          await runtime.stopPreviewChecks();
          server.closeAllConnections();
          await new Promise<void>((done) => server.close(() => done()));
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );
});
