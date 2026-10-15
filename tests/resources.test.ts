import test from "node:test";
import assert from "node:assert/strict";
import {
  hostResources,
  parseBytes,
  sessionResources,
} from "../server/resources.ts";

test("docker stats rows are grouped by session and role", () => {
  const a = "a".repeat(64),
    b = "b".repeat(64),
    c = "c".repeat(64),
    gone = "d".repeat(64);
  const listed = [
    `${a}\tworkbench-s1-runtime\ts1\t`,
    `${b}\tworkbench-s1-db\ts1\t`,
    `${c}\tworkbench-exec-e1\ts1\tagent`,
    `${gone}\tworkbench-s2-runtime\ts2\t`,
  ].join("\n");
  const stats = [
    JSON.stringify({ ID: a, CPUPerc: "12.5%", MemUsage: "512MiB / 2GiB" }),
    JSON.stringify({
      ID: b.slice(0, 12),
      CPUPerc: "0.25%",
      MemUsage: "64MiB / 1GiB",
    }),
    JSON.stringify({ ID: c, CPUPerc: "80%", MemUsage: "1.5GiB / 2GiB" }),
    "Error response from daemon: No such container",
  ].join("\n");
  const [s1, ...others] = sessionResources(listed, stats);
  assert.equal(others.length, 0);
  assert.equal(s1.sessionId, "s1");
  assert.equal(s1.cpuPercent, 92.75);
  assert.equal(s1.memoryBytes, (512 + 64 + 1536) * 1024 ** 2);
  assert.deepEqual(
    s1.containers.map((x) => x.role),
    ["runtime", "service:db", "agent"],
  );
  assert.equal(s1.containers[0].memoryLimitBytes, 2 * 1024 ** 3);
});
test("memory sizes in docker's binary and decimal units", () => {
  assert.equal(parseBytes("1.5GiB"), 1.5 * 1024 ** 3);
  assert.equal(parseBytes("200kB"), 200_000);
  assert.equal(parseBytes(" 0B "), 0);
  assert.equal(parseBytes("--"), undefined);
});
test("host figures report CPUs and available memory", () => {
  const host = hostResources();
  assert.ok(host.cpus > 0);
  assert.equal(host.load.length, 3);
  assert.ok(host.memoryAvailableBytes > 0);
  assert.ok(host.memoryAvailableBytes <= host.memoryTotalBytes);
});
