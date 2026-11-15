// How long reads of collected logs take at the size the plan promises: 14 days
// of a million lines, across a busy app and a quiet one. Not part of `npm test`,
// because it writes about half a gigabyte under TMPDIR, so point that at a real
// disk. Run: TMPDIR=<dir> node --import tsx scripts/bench-operations-logs.ts
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { OperationsLogs } from "../server/connections/index.ts";

const total = Number(process.argv[2] ?? 1_000_000);
const directory = mkdtempSync(resolve(tmpdir(), "ops-logs-bench-"));
const path = resolve(directory, "logs.sqlite");
const logs = new OperationsLogs(path);
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
const busy = "11111111-1111-4111-8111-111111111111",
  quiet = "22222222-2222-4222-8222-222222222222";
const words =
  "request handled user session database query timeout retry connection refused cache miss feed import event venue lecture museum parser token queue worker".split(
    " ",
  );
let seed = 42;
const random = (n: number) => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed % n;
};
const start = Date.now() - 14 * 24 * 3600_000;
const step = (14 * 24 * 3600_000) / total;
const added = performance.now();
for (let i = 0; i < total; i += 500) {
  const lines = Array.from({ length: Math.min(500, total - i) }, (_, n) => {
    const roll = random(1000);
    return {
      cursor: String(1_000_000_000 + i + n),
      time: new Date(start + (i + n) * step).toISOString(),
      severity: roll === 0 ? 17 : roll < 10 ? 13 : 9,
      body:
        Array.from(
          { length: 6 + random(12) },
          () => words[random(words.length)],
        ).join(" ") + (roll === 0 ? " needle-rare" : ""),
      attributes: {
        path: `/api/${words[random(words.length)]}`,
        status: "200",
      },
    };
  });
  logs.add(busy, { lines });
}
logs.add(quiet, {
  lines: [
    {
      cursor: "1",
      time: new Date().toISOString(),
      severity: 17,
      body: "request handled badly on the quiet app",
    },
  ],
});
console.log(
  `Wrote ${total.toLocaleString()} lines at ${Math.round(total / ((performance.now() - added) / 1000)).toLocaleString()} a second.`,
);
logs.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
console.log(
  `File: ${Math.round(statSync(path).size / 1e6)} MB. In use: ${Math.round(logs.usedBytes() / 1e6)} MB.`,
);
const old = new Date(start + 2 * 24 * 3600_000).toISOString();
const later = new Date(start + 3 * 24 * 3600_000).toISOString();
const empty = new Date(start - 24 * 3600_000).toISOString();
const cases: [string, string, Parameters<OperationsLogs["query"]>[1]][] = [
  ["newest page", busy, { limit: 200 }],
  ["search, common word", busy, { q: "request", limit: 200 }],
  ["search, two common words", busy, { q: "request timeout", limit: 200 }],
  ["search, short prefix", busy, { q: "r", limit: 200 }],
  ["search, phrase", busy, { q: '"connection refused"', limit: 200 }],
  ["search, rare word", busy, { q: "needle", limit: 200 }],
  ["search, absent word", busy, { q: "zzzznothing", limit: 200 }],
  ["search, attribute", busy, { q: "api lecture", limit: 200 }],
  [
    "search + errors only",
    busy,
    { q: "request", severity: "error", limit: 200 },
  ],
  [
    "search + a day long ago",
    busy,
    { q: "timeout", from: old, to: later, limit: 200 },
  ],
  ["errors only", busy, { severity: "error", limit: 200 }],
  ["warnings and errors", busy, { severity: "warn", limit: 200 }],
  ["a day long ago", busy, { from: old, to: later, limit: 200 }],
  [
    "errors, a day long ago",
    busy,
    { severity: "error", from: old, to: later, limit: 200 },
  ],
  ["a range with nothing", busy, { to: empty, limit: 200 }],
  ["quiet app, common word", quiet, { q: "request", limit: 200 }],
  ["quiet app, no match", quiet, { q: "timeout", limit: 200 }],
  ["quiet app, newest", quiet, { limit: 200 }],
];
let slowest = 0;
for (const [name, connection, query] of cases) {
  const times: number[] = [];
  let found = 0;
  for (let run = 0; run < 5; run++) {
    const began = performance.now();
    found = logs.query([connection], query).lines.length;
    times.push(performance.now() - began);
  }
  const worst = Math.max(...times);
  slowest = Math.max(slowest, worst);
  console.log(
    `${name.padEnd(28)} ${String(found).padStart(4)} lines  worst of 5: ${worst.toFixed(1)} ms`,
  );
}
const swept = performance.now();
logs.sweep(Date.now(), 0);
console.log(`One sweep batch: ${(performance.now() - swept).toFixed(0)} ms.`);
logs.close();
rmSync(directory, { recursive: true, force: true });
console.log(`Slowest read: ${slowest.toFixed(1)} ms.`);
process.exitCode = slowest < 1000 ? 0 : 1;
