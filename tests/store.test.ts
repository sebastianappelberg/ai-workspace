import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity, observePasses } from "../server/store.ts";
import type { Tables } from "../shared/types.ts";

const meta = (id: string, value: string) => ({ ...entity(id), value });

test("observers see records other observers wrote, each change once, before the commit", () => {
  const store = new Store();
  const seen: string[] = [];
  store.observe("meta", (before, after) => {
    seen.push(`${after.id}:${before?.value ?? "-"}>${after.value}`);
    // A record an observer writes is observed in the next pass.
    if (after.id === "a") store.put("meta", meta("b", after.value));
    if (after.id === "b" && after.value === "1")
      store.put("meta", meta("b", "2"));
  });
  store.put("meta", meta("a", "1"));
  assert.deepEqual(seen, ["a:->1", "b:->1", "b:1>2"]);
  assert.equal(store.get("meta", "b")?.value, "2");
});

test("a throwing observer rolls back only its own writes", () => {
  const store = new Store();
  const logged: string[] = [];
  const error = console.error;
  console.error = (m: string) => logged.push(m);
  try {
    store.observe("meta", (_before, after) => {
      if (after.id !== "a") return;
      store.put("meta", meta("half-done", "x"));
      throw new Error("observer broke");
    });
    store.observe("meta", (_before, after) => {
      if (after.id === "a") store.put("meta", meta("other", "kept"));
    });
    store.put("meta", meta("a", "1"));
  } finally {
    console.error = error;
  }
  assert.equal(store.get("meta", "a")?.value, "1");
  assert.equal(store.get("meta", "half-done"), undefined);
  assert.equal(store.get("meta", "other")?.value, "kept");
  assert.ok(logged.some((m) => m.includes("observer broke")));
});

test("observers that keep changing each other stop after the pass limit without failing the change", () => {
  const store = new Store();
  const logged: string[] = [];
  const error = console.error;
  console.error = (m: string) => logged.push(m);
  let calls = 0;
  try {
    store.observe("meta", (_before, after) => {
      calls++;
      store.put("meta", meta("loop", String(Number(after.value) + 1)));
    });
    store.put("meta", meta("loop", "0"));
  } finally {
    console.error = error;
  }
  assert.equal(calls, observePasses);
  assert.equal(store.get("meta", "loop")?.value, String(observePasses));
  assert.ok(logged.some((m) => m.includes("meta") && m.includes("passes")));
});

test("a savepoint keeps the transaction open after a failure", () => {
  const store = new Store();
  store.transaction(() => {
    store.put("meta", meta("kept", "1"));
    assert.throws(() =>
      store.savepoint(() => {
        store.put("meta", meta("dropped", "1"));
        throw new Error("no");
      }),
    );
    store.put("meta", meta("after", "1"));
  });
  assert.ok(store.get("meta", "kept"));
  assert.ok(store.get("meta", "after"));
  assert.equal(store.get("meta", "dropped"), undefined);
});

/** The query plan of the SQL each read really prepares, and what it returned. */
function planned<T>(store: Store, read: () => T) {
  const prepare = store.db.prepare.bind(store.db);
  let plan = "";
  store.db.prepare = ((sql: string) => {
    plan += prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...sql.match(/\?/g)!.map(() => 1))
      .map((r) => String(r.detail))
      .join(" | ");
    return prepare(sql);
  }) as typeof store.db.prepare;
  try {
    return { result: read(), plan };
  } finally {
    store.db.prepare = prepare;
  }
}
const day = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
/** Stores minimal records in the given order, whatever their creation times. */
function seed(store: Store, kind: keyof Tables, records: object[]) {
  for (const r of records) store.put(kind, r as Tables[typeof kind]);
}
const ids = (records: { id: string }[]) => records.map((r) => r.id);

test("lookups by automation use its index beyond kind and keep their order", () => {
  const store = new Store();
  const run = (
    id: string,
    automationId: string,
    status: string,
    n: number,
  ) => ({
    id,
    automationId,
    status,
    createdAt: day(n),
    signal: { dedupeKey: `key-${n}` },
  });
  // Creation times run against insertion order, which decides the results'.
  seed(store, "runs", [
    run("r1", "a", "started", 5),
    run("r2", "b", "started", 4),
    run("r3", "a", "skipped", 3),
    run("r4", "a", "pending", 2),
    run("r5", "a", "succeeded", 1),
  ]);
  const byAutomation = /INDEX automation_runs \(kind=\? AND <expr>=\?/;
  const byStatus =
    /INDEX automation_runs \(kind=\? AND <expr>=\? AND <expr>=\?/;
  const active = planned(store, () =>
    store.all("runs", { automationId: "a", status: ["pending", "started"] }),
  );
  assert.deepEqual(ids(active.result), ["r1", "r4"]);
  assert.match(active.plan, byStatus);
  const today = planned(store, () =>
    store.all("runs", {
      automationId: "a",
      status: ["pending", "started", "succeeded"],
      createdSince: day(2),
    }),
  );
  assert.deepEqual(ids(today.result), ["r1", "r4"]);
  assert.match(
    today.plan,
    /INDEX automation_runs \(kind=\? AND <expr>=\? AND <expr>=\? AND <expr>>\?\)/,
  );
  const signalled = planned(store, () =>
    store.all("runs", {
      automationId: "a",
      where: { "signal.dedupeKey": "key-3" },
      newest: true,
    }),
  );
  assert.deepEqual(ids(signalled.result), ["r3"]);
  assert.match(signalled.plan, byAutomation);
  const newest = planned(store, () =>
    store.list("runs", { automationId: "a", newest: true, limit: 2 }),
  );
  assert.deepEqual(ids(newest.result), ["r5", "r4"]);
  assert.match(newest.plan, byAutomation);
  const newestStarted = planned(store, () =>
    store.list("runs", {
      automationId: "a",
      status: ["started"],
      newest: true,
      limit: 1,
    }),
  );
  assert.deepEqual(ids(newestStarted.result), ["r1"]);
  assert.match(newestStarted.plan, byStatus);
});

test("lookups by execution and by delivery use an index beyond kind and keep their order", () => {
  const store = new Store();
  for (const kind of ["actions", "proposals", "artifacts"] as const) {
    seed(store, kind, [
      { id: "1", executionId: "e", createdAt: day(3) },
      { id: "2", executionId: "other", createdAt: day(2) },
      { id: "3", executionId: "e", createdAt: day(1) },
      { id: "4", createdAt: day(1) },
    ]);
    for (const newest of [false, true]) {
      const { result, plan } = planned(store, () =>
        store.list(kind, { executionId: "e", newest, limit: 20 }),
      );
      assert.deepEqual(ids(result), newest ? ["3", "1"] : ["1", "3"]);
      assert.match(plan, /INDEX execution_records \(kind=\? AND <expr>=\?\)/);
    }
  }
  seed(store, "executions", [
    { id: "1", deliveryId: "d", status: "queued", createdAt: day(3) },
    { id: "2", deliveryId: "d", status: "succeeded", createdAt: day(1) },
    { id: "3", status: "queued", createdAt: day(1) },
  ]);
  const last = planned(store, () =>
    store.list("executions", { deliveryId: "d", newest: true, limit: 1 }),
  );
  assert.deepEqual(ids(last.result), ["2"]);
  assert.match(last.plan, /INDEX delivery_steps \(kind=\? AND <expr>=\?\)/);
  const queued = planned(store, () =>
    store.list("executions", { deliveryId: "d", status: "queued", limit: 1 }),
  );
  assert.deepEqual(ids(queued.result), ["1"]);
  assert.match(queued.plan, /INDEX \w+ \(kind=\? AND <expr>=\?\)/);
});

test("lookups by delivery flag read only the flagged records", () => {
  const store = new Store();
  for (const [flag, index] of [
    ["ciWatching", "delivery_ci"],
    ["descriptionUpdateRequested", "delivery_descriptions"],
  ]) {
    seed(store, "deliveries", [
      { id: `${flag}-2`, [flag]: true },
      { id: `${flag}-off`, [flag]: false },
      { id: `${flag}-1`, [flag]: true },
      { id: `${flag}-unset` },
    ]);
    const { result, plan } = planned(store, () =>
      store.all("deliveries", { flag }),
    );
    assert.deepEqual(ids(result), [`${flag}-2`, `${flag}-1`]);
    // A partial index: holding only flagged records is what narrows it.
    assert.match(plan, new RegExp(`INDEX ${index} `));
    store.put("deliveries", { ...result[0], [flag]: false });
    assert.deepEqual(ids(store.all("deliveries", { flag })), [`${flag}-1`]);
  }
});

test("claimArtifacts uses artifact_metadata covering index, omits binary content, tails text, and keeps reviews intact", () => {
  const store = new Store();
  const longText = "HEAD-" + "x".repeat(25_000) + "-TAIL";
  const longReview = JSON.stringify({
    passed: true,
    findings: [],
    items: [],
    summary: "r".repeat(25_000),
  });
  const base64Image = "aW1hZ2UtYnl0ZXM=".repeat(500);
  seed(store, "artifacts", [
    {
      id: "doc-1",
      artifactId: "doc",
      projectId: "p1",
      sessionId: "s1",
      kind: "document",
      name: "Doc",
      version: 1,
      mime: "text/markdown",
      content: "old",
      createdAt: day(1),
    },
    {
      id: "doc-2",
      artifactId: "doc",
      projectId: "p1",
      sessionId: "s1",
      kind: "document",
      name: "Doc",
      version: 2,
      mime: "text/markdown",
      content: longText,
      createdAt: day(2),
    },
    {
      id: "shot-1",
      artifactId: "shot",
      projectId: "p1",
      sessionId: "s1",
      kind: "screenshot",
      name: "Shot",
      version: 1,
      mime: "image/png",
      content: base64Image,
      createdAt: day(3),
    },
    {
      id: "review-1",
      artifactId: "review",
      projectId: "p1",
      sessionId: "s1",
      kind: "review",
      name: "Review",
      version: 1,
      mime: "application/json",
      content: longReview,
      createdAt: day(4),
    },
    {
      id: "summary-1",
      artifactId: "summary",
      projectId: "p1",
      sessionId: "s1",
      kind: "summary",
      name: "Summary",
      version: 1,
      mime: "text/markdown",
      content: "ignored",
      createdAt: day(5),
    },
  ]);
  const { result, plan } = planned(store, () =>
    store.claimArtifacts("s1", 100, 20_000, "p1"),
  );
  assert.match(plan, /COVERING INDEX artifact_metadata/);
  assert.doesNotMatch(plan, /SCAN records/);
  assert.deepEqual(ids(result), ["doc-2", "shot-1", "review-1"]);
  assert.equal(result[0].content.length, 20_000);
  assert.equal(result[0].content, longText.slice(-20_000));
  assert.equal(result[0].contentLength, longText.length);
  assert.equal(result[1].content, "");
  assert.equal(result[1].contentLength, base64Image.length);
  assert.equal(result[1].projectId, "p1");
  assert.equal(result[2].content, longReview);
  assert.equal(result[2].contentLength, longReview.length);
});

test("diagnosticEvidence filters and tails in SQLite using partial indexes without temp B-trees", () => {
  const store = new Store();
  const artifacts: object[] = [];
  for (let i = 0; i < 15; i++) {
    artifacts.push({
      id: `log-${i}`,
      projectId: "p1",
      sessionId: i < 10 ? "s1" : "s2",
      kind: "log",
      content: `start-${i}-${"y".repeat(4500)}-end-${i}`,
      createdAt: day(1),
    });
  }
  artifacts.push(
    {
      id: "plan-ignored",
      projectId: "p1",
      sessionId: "s1",
      kind: "plan",
      content: "ignored",
      createdAt: day(1),
    },
    {
      id: "shot-empty",
      projectId: "p1",
      sessionId: "s1",
      kind: "screenshot",
      content: "QUJDREVGRw==",
      createdAt: day(1),
    },
    {
      id: "other-project",
      projectId: "p2",
      sessionId: "s3",
      kind: "test",
      content: "other",
      createdAt: day(1),
    },
  );
  seed(store, "artifacts", artifacts);

  const byProject = planned(store, () =>
    store.diagnosticEvidence({ projectId: "p1" }, 12, 3000),
  );
  assert.match(byProject.plan, /INDEX project_evidence/);
  assert.doesNotMatch(byProject.plan, /TEMP B-TREE/);
  assert.doesNotMatch(byProject.plan, /SCAN records/);
  assert.equal(byProject.result.length, 12);
  assert.equal(byProject.result[0].id, "log-4");
  assert.equal(byProject.result.at(-1)!.id, "shot-empty");
  assert.equal(byProject.result.at(-1)!.content, "");
  assert.equal(byProject.result[0].content.length, 3000);
  assert.ok(byProject.result[0].content.endsWith("-end-4"));

  const bySession = planned(store, () =>
    store.diagnosticEvidence({ sessionId: "s1" }, 12, 3000),
  );
  assert.match(bySession.plan, /INDEX session_evidence/);
  assert.doesNotMatch(bySession.plan, /TEMP B-TREE/);
  assert.doesNotMatch(bySession.plan, /SCAN records/);
  assert.equal(bySession.result.length, 11);
  assert.equal(bySession.result[0].id, "log-0");
  assert.equal(bySession.result.at(-1)!.id, "shot-empty");
});

test("claimArtifacts preserves exact UTF-16 lengths and tails with emojis and embedded NULs", () => {
  const store = new Store();
  const emojiDoc = "🚀".repeat(21_000);
  const nulLongDoc = "prefix\0" + "a".repeat(21_000) + "-TAIL";
  const nulShortDoc = "prefix\0suffix";
  const reviewContent = JSON.stringify({
    passed: true,
    findings: [],
    items: [],
    summary: "ok 🚀 \0 end",
  });
  seed(store, "artifacts", [
    {
      id: "emoji-1",
      artifactId: "emoji",
      projectId: "p1",
      sessionId: "s1",
      kind: "document",
      name: "Emoji",
      version: 1,
      mime: "text/plain",
      content: emojiDoc,
      createdAt: day(1),
    },
    {
      id: "nul-long-1",
      artifactId: "nul-long",
      projectId: "p1",
      sessionId: "s1",
      kind: "document",
      name: "NulLong",
      version: 1,
      mime: "text/plain",
      content: nulLongDoc,
      createdAt: day(2),
    },
    {
      id: "nul-short-1",
      artifactId: "nul-short",
      projectId: "p1",
      sessionId: "s1",
      kind: "document",
      name: "NulShort",
      version: 1,
      mime: "text/plain",
      content: nulShortDoc,
      createdAt: day(3),
    },
    {
      id: "review-unicode-1",
      artifactId: "review-unicode",
      projectId: "p1",
      sessionId: "s1",
      kind: "review",
      name: "Review",
      version: 1,
      mime: "application/json",
      content: reviewContent,
      createdAt: day(4),
    },
  ]);

  const { result, plan } = planned(store, () =>
    store.claimArtifacts("s1", 100, 20_000, "p1"),
  );
  assert.match(plan, /COVERING INDEX artifact_metadata/);
  assert.doesNotMatch(plan, /SCAN records/);
  assert.deepEqual(ids(result), [
    "emoji-1",
    "nul-long-1",
    "nul-short-1",
    "review-unicode-1",
  ]);
  assert.equal(result[0].contentLength, 42_000);
  assert.equal(result[0].content.length, 20_000);
  assert.equal(result[0].content, emojiDoc.slice(-20_000));
  assert.equal(result[1].contentLength, 21_012);
  assert.equal(result[1].content.length, 20_000);
  assert.equal(result[1].content, nulLongDoc.slice(-20_000));
  assert.ok(result[1].content.endsWith("-TAIL"));
  assert.equal(result[2].contentLength, 13);
  assert.equal(result[2].content, nulShortDoc);
  assert.equal(result[3].contentLength, reviewContent.length);
  assert.equal(result[3].content, reviewContent);
});

test("diagnosticEvidence handles embedded NULs, emojis, and 4-byte boundary cuts in UTF-16", () => {
  const store = new Store();
  const nulLongLog = "prefix\0" + "a".repeat(5000) + "-TAIL";
  const nulShortLog = "prefix\0suffix";
  const emojiLog = "🚀".repeat(5000);
  const boundaryLog = "a".repeat(100) + "🚀" + "日".repeat(3000);
  seed(store, "artifacts", [
    {
      id: "nul-long",
      projectId: "p1",
      sessionId: "s1",
      kind: "log",
      content: nulLongLog,
      createdAt: day(1),
    },
    {
      id: "nul-short",
      projectId: "p1",
      sessionId: "s1",
      kind: "log",
      content: nulShortLog,
      createdAt: day(2),
    },
    {
      id: "emoji",
      projectId: "p1",
      sessionId: "s1",
      kind: "log",
      content: emojiLog,
      createdAt: day(3),
    },
    {
      id: "boundary",
      projectId: "p1",
      sessionId: "s1",
      kind: "log",
      content: boundaryLog,
      createdAt: day(4),
    },
  ]);

  const byProject = planned(store, () =>
    store.diagnosticEvidence({ projectId: "p1" }, 12, 3000),
  );
  assert.match(byProject.plan, /INDEX project_evidence/);
  assert.doesNotMatch(byProject.plan, /TEMP B-TREE/);
  assert.doesNotMatch(byProject.plan, /SCAN records/);
  const byId = new Map(byProject.result.map((r) => [r.id, r.content]));
  assert.equal(byId.get("nul-long"), nulLongLog.slice(-3000));
  assert.equal(byId.get("nul-long")!.length, 3000);
  assert.ok(byId.get("nul-long")!.endsWith("-TAIL"));
  assert.equal(byId.get("nul-short"), nulShortLog);
  assert.equal(byId.get("emoji"), "🚀".repeat(1500));
  assert.equal(byId.get("emoji")!.length, 3000);
  assert.equal(byId.get("boundary"), "日".repeat(3000));
  assert.equal(byId.get("boundary")!.length, 3000);

  const bySession = planned(store, () =>
    store.diagnosticEvidence({ sessionId: "s1" }, 12, 3000),
  );
  assert.match(bySession.plan, /INDEX session_evidence/);
  assert.doesNotMatch(bySession.plan, /TEMP B-TREE/);
  assert.doesNotMatch(bySession.plan, /SCAN records/);
  assert.equal(bySession.result.length, 4);
});
