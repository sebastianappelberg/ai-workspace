// The log store on its own: what's kept, what's found, what's let go.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  OperationsLogs,
  logRetentionMs,
  type CollectedLine,
} from "../server/connections/logs.ts";

const garden = "11111111-aaaa-4aaa-8aaa-111111111111",
  almanac = "22222222-bbbb-4bbb-8bbb-222222222222";
const start = Date.parse("2026-11-01T00:00:00Z");
const made = (
  n: number,
  extra: Partial<CollectedLine> = {},
): CollectedLine => ({
  cursor: String(n),
  time: new Date(start + n * 1000).toISOString(),
  severity: 9,
  body: `line ${n}`,
  ...extra,
});
const bodies = (page: { lines: { body: string }[] }) =>
  page.lines.map((l) => l.body);

test("a page and its cursor land together, and a page sent twice records nothing twice", () => {
  const logs = new OperationsLogs();
  assert.equal(logs.cursor(garden), undefined);
  assert.equal(logs.add(garden, { lines: [made(1), made(2)] }), 2);
  assert.equal(logs.cursor(garden), "2");
  assert.equal(logs.add(garden, { lines: [made(1), made(2), made(3)] }), 1);
  assert.equal(logs.cursor(garden), "3");
  assert.deepEqual(bodies(logs.query([garden], {})), [
    "line 1",
    "line 2",
    "line 3",
  ]);
  // Something failing part way keeps neither the lines nor the cursor.
  const broken = { ...made(4), body: undefined as unknown as string };
  assert.throws(() => logs.add(garden, { lines: [made(5), broken] }));
  assert.equal(logs.cursor(garden), "3");
  assert.equal(logs.query([garden], {}).lines.length, 3);
  logs.close();
});

test("a full disk says so and moves no cursor, and collection carries on once there's room", () => {
  const logs = new OperationsLogs();
  logs.add(garden, { lines: [made(1)] });
  const pages = Number(logs.db.prepare("PRAGMA page_count").get()!.page_count);
  logs.db.exec(`PRAGMA max_page_count=${pages}`);
  const page = Array.from({ length: 200 }, (_, i) =>
    made(i + 2, { body: `line ${i + 2} ${"x".repeat(2000)}` }),
  );
  assert.throws(() => logs.add(garden, { lines: page }), /full/);
  assert.equal(logs.cursor(garden), "1");
  assert.equal(logs.query([garden], {}).lines.length, 1);
  logs.db.exec("PRAGMA max_page_count=1000000");
  assert.equal(logs.add(garden, { lines: page }), 200);
  assert.equal(logs.cursor(garden), "201");
  logs.close();
});

test("an app that reuses a cursor for a new line doesn't lose that line", () => {
  const logs = new OperationsLogs();
  logs.add(garden, { lines: [made(1)] });
  const later = made(1, {
    time: new Date(start + 3600_000).toISOString(),
    body: "after its store was lost",
  });
  logs.add(garden, { lines: [later], gap: true });
  assert.deepEqual(bodies(logs.query([garden], {})).filter(Boolean), [
    "line 1",
    "after its store was lost",
  ]);
  logs.close();
});

test("a gap is recorded once, says how much is missing, and survives filters", () => {
  const logs = new OperationsLogs();
  // With nothing to resume from there's nothing missing.
  logs.add(garden, { lines: [made(1)], gap: true });
  assert.equal(logs.query([garden], {}).lines.length, 1);
  logs.add(garden, { lines: [made(500)], gap: true });
  const { lines } = logs.query([garden], {});
  assert.equal(lines.length, 3);
  assert.equal(lines[1].gap, true);
  assert.equal(lines[1].gapFrom, made(1).time);
  assert.equal(lines[1].time, made(500).time);
  assert.ok(
    logs.query([garden], { severity: "error" }).lines.every((l) => l.gap),
  );
  assert.equal(logs.query([garden], { severity: "error" }).lines.length, 1);
  // A gap with nothing after it: start again from whatever the app next holds.
  logs.add(garden, { lines: [], gap: true });
  assert.equal(logs.cursor(garden), undefined);
  logs.close();
});

test("search is by words, only over the asked connection, and nothing typed is syntax", () => {
  const logs = new OperationsLogs();
  logs.add(garden, {
    lines: [
      made(1, { body: "Connection refused by mail-server" }),
      made(2, { body: "refused the connection" }),
      made(3, { body: "job finished", attributes: { job: "digest" } }),
    ],
  });
  logs.add(almanac, {
    lines: [made(1, { body: "Connection refused on the other app" })],
  });
  const found = (q: string) => bodies(logs.query([garden], { q }));
  assert.equal(found("refused").length, 2);
  assert.equal(found("REFUSED connection").length, 2);
  assert.equal(found("ref").length, 2, "Words match as prefixes");
  assert.deepEqual(found('"connection refused"'), [
    "Connection refused by mail-server",
  ]);
  assert.deepEqual(found("digest"), ["job finished"]);
  assert.deepEqual(found("mail-server"), ["Connection refused by mail-server"]);
  for (const odd of [
    'AND OR NOT "',
    "col:umn",
    "scope:x",
    "a*",
    "(((",
    "NEAR(a b)",
    "^start",
    "'; DROP TABLE log_lines; --",
  ])
    assert.doesNotThrow(() => found(odd), odd);
  assert.deepEqual(found("---"), [], "Nothing to search for finds nothing");
  assert.deepEqual(
    bodies(logs.query([almanac], { q: "refused" })),
    ["Connection refused on the other app"],
    "A search stays within its connection",
  );
  assert.deepEqual(found("scope:" + "c11111111aaaa4aaa8aaa111111111111"), []);
  logs.close();
});

test("filters and paging: level, time, older pages and the live tail", () => {
  const logs = new OperationsLogs();
  logs.add(garden, {
    lines: Array.from({ length: 30 }, (_, i) =>
      made(i + 1, { severity: i % 10 === 9 ? 17 : i % 5 === 4 ? 13 : 9 }),
    ),
  });
  assert.equal(logs.query([garden], { severity: "error" }).lines.length, 3);
  assert.equal(logs.query([garden], { severity: "warn" }).lines.length, 6);
  assert.equal(logs.query([garden], { severity: "info" }).lines.length, 30);
  const window = logs.query([garden], {
    from: made(10).time,
    to: made(12).time,
  });
  assert.deepEqual(bodies(window), ["line 10", "line 11", "line 12"]);
  assert.deepEqual(
    bodies(logs.query([garden], { to: new Date(start - 1000).toISOString() })),
    [],
  );
  assert.deepEqual(
    bodies(
      logs.query([garden], { from: new Date(start + 90_000).toISOString() }),
    ),
    [],
  );
  const newest = logs.query([garden], { limit: 10 });
  assert.equal(newest.more, true);
  assert.deepEqual(bodies(newest)[0], "line 21", "Oldest first within a page");
  const older = logs.query([garden], {
    limit: 25,
    before: newest.lines[0].id,
  });
  assert.equal(older.more, false);
  assert.equal(bodies(older).at(-1), "line 20");
  const tail = logs.query([garden], { after: older.lines[0].id, limit: 3 });
  assert.deepEqual(bodies(tail), ["line 2", "line 3", "line 4"]);
  assert.equal(tail.more, true);
  assert.deepEqual(
    bodies(logs.query([garden], { after: newest.lines.at(-1)!.id })),
    [],
  );
  logs.close();
});

test("two connections read as one log, in arrival order", () => {
  const logs = new OperationsLogs();
  logs.add(garden, { lines: [made(1)] });
  logs.add(almanac, { lines: [made(2)] });
  logs.add(garden, { lines: [made(3)] });
  assert.deepEqual(bodies(logs.query([garden, almanac], {})), [
    "line 1",
    "line 2",
    "line 3",
  ]);
  logs.close();
});

test("secrets are removed before a line is stored or searchable", () => {
  const logs = new OperationsLogs();
  logs.add(garden, {
    lines: [
      made(1, {
        body: "Authorization: Bearer abc.def.ghi and sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
        attributes: { url: "https://user:hunter2hunter2@example.com/x" },
      }),
    ],
  });
  const stored = JSON.stringify(
    logs.db.prepare("SELECT * FROM log_lines").all(),
  );
  assert.ok(!stored.includes("sk-ant-api03"), stored);
  assert.ok(!stored.includes("hunter2hunter2"), stored);
  assert.deepEqual(bodies(logs.query([garden], { q: "hunter2hunter2" })), []);
  logs.close();
});

test("attributes stay readable after redaction, with credential values withheld", () => {
  const logs = new OperationsLogs();
  logs.add(garden, {
    lines: [
      made(1, {
        attributes: {
          password: "test-value",
          DB_PASSWORD: "hunter2hunter2",
          "api-key": "abc123",
          note: 'password=inline-value and "quotes" stay valid',
          auth: "Bearer abc.def.ghi",
          job: "digest",
          empty: "",
        },
      }),
    ],
  });
  // Reading is what used to fail: the stored text was no longer JSON.
  const [line] = logs.query([garden], {}).lines;
  assert.equal(line.attributes!.password, "[redacted]");
  assert.equal(line.attributes!.DB_PASSWORD, "[redacted]");
  assert.equal(line.attributes!["api-key"], "[redacted]");
  assert.equal(line.attributes!.auth, "[redacted]");
  assert.equal(line.attributes!.job, "digest");
  assert.equal(line.attributes!.empty, "");
  assert.match(line.attributes!.note, /^password=\[redacted\]/);
  assert.match(line.attributes!.note, /"quotes" stay valid$/);
  const stored = JSON.stringify(
    logs.db.prepare("SELECT * FROM log_lines").all(),
  );
  for (const secret of [
    "test-value",
    "hunter2hunter2",
    "abc123",
    "inline-value",
  ])
    assert.ok(!stored.includes(secret), secret);
  assert.deepEqual(bodies(logs.query([garden], { q: "hunter2hunter2" })), []);
  assert.deepEqual(bodies(logs.query([garden], { q: "digest" })), ["line 1"]);
  logs.close();
});

test("old lines expire by arrival, oldest first, however wrong the app's clock was", () => {
  const logs = new OperationsLogs();
  const arrived = Date.parse("2026-11-01T00:00:00Z");
  logs.add(
    garden,
    { lines: [made(1), made(2, { time: "2099-01-01T00:00:00.000Z" })] },
    new Date(arrived).toISOString(),
  );
  logs.add(
    garden,
    { lines: [made(3)] },
    new Date(arrived + 3 * 86_400_000).toISOString(),
  );
  assert.equal(logs.sweep(arrived + logRetentionMs - 1000), false);
  assert.equal(logs.query([garden], {}).lines.length, 3);
  assert.equal(logs.sweep(arrived + logRetentionMs + 1000), true);
  assert.equal(logs.sweep(arrived + logRetentionMs + 1000), false);
  assert.deepEqual(bodies(logs.query([garden], {})), ["line 3"]);
  assert.deepEqual(bodies(logs.query([garden], { q: "line" })), ["line 3"]);
  // The cursor stays: collection carries on from where it was.
  assert.equal(logs.cursor(garden), "3");
  logs.close();
});

test("over the cap, the oldest lines across all apps go first", () => {
  const logs = new OperationsLogs();
  for (let i = 0; i < 3000; i++)
    logs.add(i % 2 ? garden : almanac, {
      lines: [made(i + 1, { body: `line ${i + 1} ${"x".repeat(200)}` })],
    });
  const used = logs.usedBytes();
  while (logs.sweep(Date.now(), used / 2));
  assert.ok(logs.usedBytes() <= used / 2, "It came down below the cap");
  const left = [
    ...logs.query([garden], { limit: 500 }).lines,
    ...logs.query([almanac], { limit: 500 }).lines,
  ];
  assert.ok(left.length > 0, "It kept what fits");
  const oldest = Math.min(...left.map((l) => Date.parse(l.time)));
  assert.ok(oldest > start + 1000, "What went was the oldest");
  assert.ok(left.some((l) => l.body.startsWith("line 3000")));
  assert.equal(
    logs.sweep(Date.now(), used * 2),
    false,
    "Under the cap, it's done",
  );
  logs.close();
});

test("a forgotten connection's lines vanish at once and are gone after sweeping, even at restart", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-logs-"));
  const path = resolve(directory, "logs.sqlite");
  try {
    let logs = new OperationsLogs(path);
    logs.add(garden, {
      lines: Array.from({ length: 1500 }, (_, i) => made(i + 1)),
    });
    logs.add(almanac, { lines: [made(1)] });
    logs.forget(garden);
    assert.equal(logs.cursor(garden), undefined);
    // Stopping before it finished: the next start carries on.
    logs.close();
    logs = new OperationsLogs(path);
    assert.equal(logs.cursor(almanac), "1");
    while (logs.sweep());
    assert.equal(
      logs.db
        .prepare("SELECT COUNT(*) n FROM log_lines WHERE connection_id=?")
        .get(garden)!.n,
      0,
    );
    assert.equal(
      logs.db.prepare("SELECT * FROM log_forgotten").all().length,
      0,
    );
    assert.deepEqual(bodies(logs.query([garden], { q: "line" })), []);
    assert.deepEqual(bodies(logs.query([almanac], { q: "line" })), ["line 1"]);
    logs.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("lines and cursors survive a restart of the application", () => {
  const directory = mkdtempSync(resolve(tmpdir(), "ops-logs-"));
  const path = resolve(directory, "logs.sqlite");
  try {
    let logs = new OperationsLogs(path);
    logs.add(garden, { lines: [made(1)] });
    logs.close();
    logs = new OperationsLogs(path);
    assert.equal(logs.cursor(garden), "1");
    logs.add(garden, { lines: [made(1), made(2)] });
    assert.deepEqual(bodies(logs.query([garden], {})), ["line 1", "line 2"]);
    assert.deepEqual(bodies(logs.query([garden], { q: "1" })), ["line 1"]);
    logs.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
