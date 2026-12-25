// Post-turn validation failures go back to the same agent conversation
// before the turn ends.
import test from "node:test";
import assert from "node:assert/strict";
import { turn } from "./turn-fixture.ts";

test(
  "a failing post-turn test resumes the agent's conversation, which fixes it within the turn",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(1);
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.equal(r.completed.question, false);
    assert.equal(r.runs.length, 2);
    // The fix round continues the same native conversation with the failure.
    const fix = r.runs[1].join(" ");
    assert.match(fix, /exec resume native-fixture/);
    assert.match(fix, /fix round 1 of 2/);
    assert.match(fix, /permission denied/);
    assert.ok(!r.runs[0].includes("resume"));
    // Both replies reach the owner; each validation leaves its evidence.
    assert.match(r.completed.output, /Saved edit\.[\s\S]*Fix attempt 1\./);
    assert.deepEqual(
      r.tests.map((t) => t.content.split("\n")[0]),
      ["Exit code: 1", "Exit code: 0"],
    );
    assert.ok(
      r.activity.some((a) =>
        /Validation failed \(Test command\); fixing, round 1 of 2/.test(
          a.title,
        ),
      ),
    );
    // The fix is checkpointed before it is validated, and is the turn's result.
    assert.equal(r.checkpoints.at(-1)!.revision, r.completed.revision);
    assert.notEqual(r.checkpoints.at(-2)!.revision, r.completed.revision);
  },
);

test(
  "a test the agent cannot fix in two rounds ends the turn asking the owner",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(Infinity);
    assert.equal(r.runs.length, 3);
    assert.equal(r.completed.status, "failed");
    assert.equal(r.completed.question, true);
    assert.match(
      r.completed.error,
      /Validation still fails after 2 fix rounds: Test command\./,
    );
    assert.match(r.completed.output, /Fix attempt 2\./);
    assert.equal(r.tests.length, 3);
  },
);

test(
  "a preview rebuild that fails after the turn goes back to the agent, and its fix is rebuilt and checked",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(1, [], true, { refresh: "build-preview" });
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.equal(r.runs.length, 2);
    const fix = r.runs[1].join(" ");
    assert.match(fix, /## Preview/);
    assert.match(fix, /compile error in main\.go/);
    assert.ok(
      r.activity.some((a) =>
        /Validation failed \(Test command, Preview\); fixing, round 1 of 2/.test(
          a.title,
        ),
      ),
    );
    // One round got both failures: the tests run first, then the rebuild.
    assert.match(fix, /## Test command/);
    assert.deepEqual(
      r.tests.map((t) => t.content.split("\n")[0]),
      ["Exit code: 1", "Exit code: 0"],
    );
  },
);

test(
  "a changed turn checks its preview after the tests",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(1, [], true, { start: "serve", ports: [5173] });
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    const steps = r.steps.filter((s, i, all) => s !== all[i - 1]);
    // Also when the tests failed. It then stays up until the turn ends.
    assert.deepEqual(steps, ["stopped", "test", "starting", "ready", "test"]);
  },
);

test(
  "an owner Build reports whether its files differ from main, whatever the project's merge setting at claim",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    // The project doesn't merge automatically when the turn is claimed; the
    // owner may turn it on before it completes (Domain.mergeAutomatically).
    const r = await turn(0);
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.equal(r.completed.differs, true);
  },
);

test(
  "a Stop that arrives during the final tree lookup pauses the turn",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await turn(0, [], true, {}, { stopDuringLookup: true });
    assert.equal(r.lookedUp, true);
    assert.equal(r.completed.status, "paused", JSON.stringify(r.completed));
  },
);

test(
  "binary attachments omitted from claim are fetched once on demand and fallback commit message survives payload release",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const bytes = Buffer.from("fake-png-content-12345");
    const r = await turn(
      1,
      [],
      true,
      {},
      {
        attachments: { "shot-1": bytes },
        job: {
          execution: {
            id: "fix-execution",
            kind: "turn",
            harness: "codex",
            model: "fixture",
            effort: "low",
            editable: true,
            leaseToken: "fixture-lease",
            messageId: "msg-1",
            createdAt: new Date().toISOString(),
            attempt: 1,
          },
          messages: [
            {
              id: "msg-1",
              role: "user",
              content: "Implement attachment handling",
              attachments: ["shot-1"],
            },
          ],
          artifacts: [
            {
              id: "shot-1",
              artifactId: "shot",
              kind: "screenshot",
              name: "Mockup",
              mime: "image/png",
              version: 1,
              content: "",
              contentLength: bytes.toString("base64").length,
              createdAt: new Date().toISOString(),
            },
          ],
        },
      },
    );
    assert.equal(r.completed.status, "succeeded", JSON.stringify(r.completed));
    assert.deepEqual(r.attachmentFetches, ["shot-1"]);
    assert.deepEqual(Buffer.from(r.attachments["shot-1"], "base64"), bytes);
    assert.equal(r.context.artifacts[0].path, "/context/attachments/shot-1");
    assert.equal(r.context.artifacts[0].content, undefined);
    assert.ok(
      r.checkpoints.some((c) => c.label === "Implement attachment handling"),
      "fallback commit message survived payload release",
    );
  },
);
