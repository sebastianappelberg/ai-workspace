// Session files no later run reads are released: finished reviews' copies and
// homes, finished executions' folders after five days (at once when
// archived), and native conversations no later turn resumes.
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import {
  executionFolders,
  executionRetentionMs,
  releaseSessionFiles,
} from "../server/retention.ts";
import { conversationMissing } from "../server/turn-harness.ts";
import type { SessionRetention } from "../server/protocol.ts";
import { freshStartLine } from "../shared/usage.ts";
import type { Job } from "../shared/types.ts";
import { configured, model } from "./fixtures.ts";
import { turn as workerTurn } from "./turn-fixture.ts";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = Date.parse("2026-12-09T12:00:00.000Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const day = 24 * 60 * 60_000;

function sessionFolder() {
  const directory = mkdtempSync(resolve(tmpdir(), "retention-"));
  const file = (path: string, content = "x") => {
    mkdirSync(dirname(resolve(directory, path)), { recursive: true });
    writeFileSync(resolve(directory, path), content);
  };
  const exists = (path: string) => existsSync(resolve(directory, path));
  return { directory, file, exists };
}

const execution = (
  id: string,
  kind: SessionRetention["executions"][number]["kind"],
  status: SessionRetention["executions"][number]["status"],
  changedAt: string,
) => ({ id, kind, status, changedAt });

test("finished reviews lose their copy and home, and old executions their folder", async (t) => {
  const f = sessionFolder();
  t.after(() => rmSync(f.directory, { recursive: true, force: true }));
  const [review, running, old, recent, unknown, receipted] = [
    1, 2, 3, 4, 5, 6,
  ].map(uuid);
  for (const id of [review, running, receipted]) {
    f.file(`executions/${id}/context/context.json`);
    f.file(`executions/${id}/review-repo/file.ts`);
    f.file(`executions/${id}/review-git/HEAD`);
    f.file(`agent-homes/${id}/.codex/auth.json`);
  }
  f.file(`executions/${old}/provider.log`);
  f.file(`executions/${recent}/provider.log`);
  f.file(`executions/${unknown}/provider.log`);
  f.file("agent-homes/claude/.claude/.credentials.json");
  assert.deepEqual(
    executionFolders(f.directory).sort(),
    [review, running, old, recent, unknown, receipted].sort(),
  );
  const removed = await releaseSessionFiles({
    directory: f.directory,
    archived: false,
    facts: {
      executions: [
        execution(review, "review", "succeeded", ago(day)),
        execution(running, "review", "running", ago(10 * day)),
        execution(receipted, "review", "failed", ago(day)),
        execution(old, "turn", "succeeded", ago(executionRetentionMs)),
        execution(recent, "turn", "failed", ago(executionRetentionMs - 60_000)),
      ],
      conversations: [],
    },
    busy: () => false,
    pendingCredentials: (home) => home.endsWith(receipted),
    now,
  });
  // A finished review keeps its context and log for the retention period.
  assert.ok(f.exists(`executions/${review}/context/context.json`));
  assert.ok(!f.exists(`executions/${review}/review-repo`));
  assert.ok(!f.exists(`executions/${review}/review-git`));
  assert.ok(!f.exists(`agent-homes/${review}`));
  // A running review keeps everything, however old its record.
  assert.ok(f.exists(`executions/${running}/review-repo/file.ts`));
  assert.ok(f.exists(`agent-homes/${running}/.codex/auth.json`));
  // A home a credential receipt still names waits for the login's return.
  assert.ok(f.exists(`agent-homes/${receipted}/.codex/auth.json`));
  assert.ok(!f.exists(`executions/${receipted}/review-repo`));
  assert.ok(!f.exists(`executions/${old}`));
  assert.ok(f.exists(`executions/${recent}/provider.log`));
  // Folders the application doesn't know stay.
  assert.ok(f.exists(`executions/${unknown}/provider.log`));
  assert.ok(f.exists("agent-homes/claude/.claude/.credentials.json"));
  assert.ok(removed.includes(`executions/${old}`));
  // Nothing is left behind from the renamed copies.
  assert.deepEqual(
    readdirSync(resolve(f.directory, "executions")).filter((n) =>
      n.includes(".released-"),
    ),
    [],
  );
});

test("only the conversations a later turn may resume are kept", async (t) => {
  const f = sessionFolder();
  t.after(() => rmSync(f.directory, { recursive: true, force: true }));
  const claude = "agent-homes/claude/.claude/projects/-repo";
  const codex = "agent-homes/codex/.codex/sessions/2026/12/08";
  f.file(`${claude}/${uuid(1)}.jsonl`);
  f.file(`${claude}/${uuid(1)}/subagents/a.jsonl`);
  f.file(`${claude}/${uuid(2)}.jsonl`);
  f.file(`${claude}/${uuid(2)}/tool-results/b.txt`);
  f.file(`${claude}/memory/MEMORY.md`);
  f.file("agent-homes/claude/.claude/.credentials.json");
  f.file(`${codex}/rollout-2026-12-08T10-00-00-${uuid(3)}.jsonl`);
  f.file(`${codex}/rollout-2026-12-08T11-00-00-${uuid(4)}.jsonl`);
  f.file("agent-homes/codex/.codex/auth.json");
  const facts: SessionRetention = {
    archived: false,
    executions: [],
    conversations: [
      { harness: "claude", id: uuid(2) },
      { harness: "codex", id: uuid(4) },
    ],
  };
  // Work that started since the facts were read keeps everything.
  assert.deepEqual(
    await releaseSessionFiles({
      directory: f.directory,
      archived: false,
      facts,
      busy: () => true,
      pendingCredentials: () => false,
      now,
    }),
    [],
  );
  assert.ok(f.exists(`${claude}/${uuid(1)}.jsonl`));
  await releaseSessionFiles({
    directory: f.directory,
    archived: false,
    facts,
    busy: () => false,
    pendingCredentials: () => false,
    now,
  });
  assert.ok(!f.exists(`${claude}/${uuid(1)}.jsonl`));
  assert.ok(!f.exists(`${claude}/${uuid(1)}`));
  assert.ok(f.exists(`${claude}/${uuid(2)}.jsonl`));
  assert.ok(f.exists(`${claude}/${uuid(2)}/tool-results/b.txt`));
  assert.ok(f.exists(`${claude}/memory/MEMORY.md`));
  assert.ok(f.exists("agent-homes/claude/.claude/.credentials.json"));
  assert.ok(!f.exists(`${codex}/rollout-2026-12-08T10-00-00-${uuid(3)}.jsonl`));
  assert.ok(f.exists(`${codex}/rollout-2026-12-08T11-00-00-${uuid(4)}.jsonl`));
  assert.ok(f.exists("agent-homes/codex/.codex/auth.json"));
  // The kept conversation is still there to continue; a removed one is not.
  const home = (harness: string) =>
    resolve(f.directory, "agent-homes", harness);
  assert.equal(conversationMissing(home("claude"), "claude", uuid(2)), false);
  assert.equal(conversationMissing(home("claude"), "claude", uuid(1)), true);
  assert.equal(conversationMissing(home("codex"), "codex", uuid(4)), false);
  assert.equal(conversationMissing(home("codex"), "codex", uuid(3)), true);
  // Antigravity's conversations aren't removed, so they're never reported gone.
  assert.equal(
    conversationMissing(home("antigravity"), "antigravity", "x"),
    false,
  );
});

test(
  "a link in an agent home never leads retention out of it",
  { skip: process.platform === "win32" },
  async (t) => {
    // <root>/sessions/<A>, beside another session and the root's own files.
    const root = mkdtempSync(resolve(tmpdir(), "retention-root-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = (path: string) => {
      mkdirSync(dirname(resolve(root, path)), { recursive: true });
      writeFileSync(resolve(root, path), "x");
    };
    const exists = (path: string) => existsSync(resolve(root, path));
    const [a, b] = [uuid(1), uuid(2)];
    const outside = [
      `sessions/${b}/repo/work.ts`,
      `sessions/${a}/repo/work.ts`,
      `sessions/${a}/executions/${uuid(3)}/provider.log`,
      `projects/-repo/${uuid(4)}.jsonl`,
      `sessions/2026/12/08/rollout-2026-12-08T10-00-00-${uuid(5)}.jsonl`,
    ];
    for (const path of outside) file(path);
    const home = (harness: string) => `sessions/${a}/agent-homes/${harness}`;
    const pass = () =>
      releaseSessionFiles({
        directory: resolve(root, "sessions", a),
        archived: false,
        facts: { executions: [], conversations: [] },
        busy: () => false,
        pendingCredentials: () => false,
        now,
      });
    // ~/.claude/projects -> the worker's root; ~/.codex/sessions -> <root>.
    mkdirSync(resolve(root, home("claude"), ".claude"), { recursive: true });
    symlinkSync(
      "../../../../..",
      resolve(root, home("claude"), ".claude", "projects"),
    );
    mkdirSync(resolve(root, home("codex"), ".codex"), { recursive: true });
    symlinkSync(
      "../../../../..",
      resolve(root, home("codex"), ".codex", "sessions"),
    );
    assert.deepEqual(await pass(), []);
    for (const path of outside) assert.ok(exists(path), path);
    // ~/.claude itself -> <root>, so .claude/projects is <root>/projects.
    rmSync(resolve(root, home("claude"), ".claude"), { recursive: true });
    symlinkSync("../../../..", resolve(root, home("claude"), ".claude"));
    assert.deepEqual(await pass(), []);
    for (const path of outside) assert.ok(exists(path), path);
    // A disposable folder -> <root>, in an archived session, which removes
    // every entry of such folders whatever its age.
    rmSync(resolve(root, home("claude"), ".claude"));
    mkdirSync(resolve(root, home("claude"), ".claude"), { recursive: true });
    symlinkSync(
      "../../../../..",
      resolve(root, home("claude"), ".claude", "debug"),
    );
    mkdirSync(resolve(root, home("codex"), ".codex", "log"), {
      recursive: true,
    });
    symlinkSync(
      "../../../../../..",
      resolve(root, home("codex"), ".codex", "log", "codex-tui.log"),
    );
    assert.deepEqual(
      await releaseSessionFiles({
        directory: resolve(root, "sessions", a),
        archived: true,
        facts: { executions: [], conversations: [] },
        busy: () => false,
        pendingCredentials: () => false,
        now,
      }),
      [],
    );
    for (const path of outside) assert.ok(exists(path), path);
  },
);

test("disposable harness folders lose entries unchanged for the retention period", async (t) => {
  const f = sessionFolder();
  t.after(() => rmSync(f.directory, { recursive: true, force: true }));
  const age = (path: string, ms: number) => {
    const at = new Date(now - ms);
    utimesSync(resolve(f.directory, path), at, at);
  };
  const claude = "agent-homes/claude/.claude";
  const codex = "agent-homes/codex/.codex";
  f.file(`${claude}/debug/old.txt`);
  f.file(`${claude}/debug/recent.txt`);
  f.file(`${claude}/file-history/${uuid(1)}/a@v1`);
  f.file(`${claude}/shell-snapshots/snapshot-bash.sh`);
  f.file(`${claude}/.credentials.json`);
  f.file(`${claude}/settings.json`);
  f.file(`${codex}/shell_snapshots/${uuid(2)}.sh`);
  f.file(`${codex}/log/codex-tui.log`);
  f.file(`${codex}/auth.json`);
  f.file(`agent-homes/antigravity/.gemini/debug/kept.txt`);
  for (const path of [
    `${claude}/debug/old.txt`,
    `${claude}/file-history/${uuid(1)}`,
    `${codex}/shell_snapshots/${uuid(2)}.sh`,
    `${claude}/.credentials.json`,
    `${claude}/settings.json`,
    `${codex}/auth.json`,
  ])
    age(path, executionRetentionMs);
  for (const path of [
    `${claude}/debug/recent.txt`,
    `${claude}/shell-snapshots/snapshot-bash.sh`,
    `${codex}/log/codex-tui.log`,
  ])
    age(path, executionRetentionMs - 60_000);
  const pass = (archived: boolean) =>
    releaseSessionFiles({
      directory: f.directory,
      archived,
      facts: { executions: [], conversations: [] },
      busy: () => false,
      pendingCredentials: () => false,
      now,
    });
  assert.deepEqual((await pass(false)).sort(), [
    `${claude}/debug/old.txt`,
    `${claude}/file-history/${uuid(1)}`,
    `${codex}/shell_snapshots/${uuid(2)}.sh`,
  ]);
  for (const path of [
    `${claude}/debug/recent.txt`,
    `${claude}/shell-snapshots/snapshot-bash.sh`,
    `${codex}/log/codex-tui.log`,
  ])
    assert.ok(f.exists(path), path);
  // Archived: every entry of a disposable folder goes, logins and settings stay.
  assert.deepEqual((await pass(true)).sort(), [
    `${claude}/debug/recent.txt`,
    `${claude}/shell-snapshots/snapshot-bash.sh`,
    `${codex}/log/codex-tui.log`,
  ]);
  for (const path of [
    `${claude}/.credentials.json`,
    `${claude}/settings.json`,
    `${codex}/auth.json`,
    `agent-homes/antigravity/.gemini/debug/kept.txt`,
  ])
    assert.ok(f.exists(path), path);
});

test("a pass removes what an interrupted pass left in the trash, at any depth", async (t) => {
  const f = sessionFolder();
  t.after(() => rmSync(f.directory, { recursive: true, force: true }));
  const review = uuid(1);
  // Left by a pass that stopped while deleting a nested review copy.
  f.file(`.released/${uuid(9)}/objects/pack/big.pack`);
  // Left by a version that renamed beside the original.
  f.file(`executions/${uuid(2)}.released-${uuid(8)}/provider.log`);
  f.file(`executions/${review}/review-git/HEAD`);
  f.file(`executions/${review}/context/context.json`);
  const removed = await releaseSessionFiles({
    directory: f.directory,
    archived: false,
    facts: {
      executions: [execution(review, "review", "succeeded", ago(day))],
      conversations: [],
    },
    busy: () => false,
    pendingCredentials: () => false,
    now,
  });
  assert.deepEqual(removed, [`executions/${review}/review-git`]);
  assert.deepEqual(readdirSync(resolve(f.directory, ".released")), []);
  assert.deepEqual(readdirSync(resolve(f.directory, "executions")), [review]);
  assert.deepEqual(readdirSync(resolve(f.directory, "executions", review)), [
    "context",
  ]);
});

test("an archived session keeps only unfinished executions and resumable conversations", async (t) => {
  const f = sessionFolder();
  t.after(() => rmSync(f.directory, { recursive: true, force: true }));
  const [done, queued] = [1, 2].map(uuid);
  f.file(`executions/${done}/provider.log`);
  f.file(`executions/${queued}/context/context.json`);
  f.file(`agent-homes/claude/.claude/projects/-repo/${uuid(3)}.jsonl`);
  f.file("repo/README.md");
  f.file("git/HEAD");
  await releaseSessionFiles({
    directory: f.directory,
    archived: true,
    facts: {
      executions: [
        execution(done, "turn", "succeeded", ago(60_000)),
        execution(queued, "turn", "queued", ago(10 * day)),
      ],
      conversations: [{ harness: "claude", id: uuid(3) }],
    },
    busy: () => false,
    pendingCredentials: () => false,
    now,
  });
  assert.ok(!f.exists(`executions/${done}`));
  assert.ok(f.exists(`executions/${queued}/context/context.json`));
  assert.ok(
    f.exists(`agent-homes/claude/.claude/projects/-repo/${uuid(3)}.jsonl`),
  );
  assert.ok(f.exists("repo/README.md"));
  assert.ok(f.exists("git/HEAD"));
});

test("the application keeps each provider's latest conversation and those that may run again", () => {
  const domain = new Domain(new Store()),
    store = domain.store;
  configured(store);
  const project = domain.createProject("owner", "Project");
  const session = domain.createSession("owner", {
    projectId: project.id,
    prompt: "Start",
    requestId: "start",
    model: model("claude"),
    mode: "build",
  });
  const finish = (job: Job, native: string) => {
    domain.saveTurn(job.execution.id, job.execution.leaseToken!, {
      native: { harness: job.execution.harness, id: native },
    });
    domain.complete(job.execution.id, job.execution.leaseToken!, {
      status: "succeeded",
      output: `Reply in ${native}`,
    });
    return job.execution.id;
  };
  const next = (content: string) => {
    domain.message(session.id, "owner", {
      content,
      attachments: [],
      requestId: content,
      mode: "build",
    });
    return domain.claim()!;
  };
  const setHarness = (harness: "codex" | "claude") =>
    store.put("sessions", {
      ...store.require("sessions", session.id),
      model: model(harness),
    });
  const first = finish(domain.claim()!, "claude-one");
  setHarness("codex");
  finish(next("Codex"), "codex-one");
  setHarness("claude");
  finish(next("Claude again"), "claude-two");
  const kept = (ids: string[] = []) => {
    const r = domain.retention(session.id, ids);
    return {
      executions: r.executions,
      conversations: r.conversations.map((c) => `${c.harness}:${c.id}`).sort(),
    };
  };
  assert.deepEqual(kept().conversations, [
    "claude:claude-two",
    "codex:codex-one",
  ]);
  // A running turn's conversation stays, beside the provider's latest.
  const running = next("Keep going");
  domain.saveTurn(running.execution.id, running.execution.leaseToken!, {
    native: { harness: "claude", id: "claude-three" },
  });
  assert.deepEqual(kept().conversations, [
    "claude:claude-three",
    "codex:codex-one",
  ]);
  // Executions are reported only for this session, as they stand.
  const r = kept([first, running.execution.id, "elsewhere", first]);
  assert.deepEqual(
    r.executions.map((e) => [e.id, e.kind, e.status]),
    [
      [first, "turn", "succeeded"],
      [running.execution.id, "turn", "running"],
    ],
  );
});

test(
  "a turn whose conversation was removed starts fresh with the full context",
  { skip: process.platform === "win32", timeout: 60_000 },
  async () => {
    const r = await workerTurn(
      0,
      [],
      true,
      {},
      {
        job: {
          continuation: {
            nativeId: uuid(9),
            history: { messageIds: ["earlier"], artifactIds: [] },
          },
          messages: [
            {
              id: "earlier",
              role: "assistant",
              content: "MARKER-DECISION",
              attachments: [],
            },
            { id: "now", role: "user", content: "Go on", attachments: [] },
          ],
        },
      },
    );
    assert.equal(r.runs[0].includes("resume"), false);
    assert.equal(r.runs[0].includes(uuid(9)), false);
    assert.equal(r.context.freshStart.reason, "missing");
    assert.match(r.context.messages[0].content, /MARKER-DECISION/);
    assert.match(r.runs[0].at(-1)!, /no memory of earlier turns/);
    assert.equal(r.completed.context.resumed, false);
    assert.equal(r.completed.context.freshStart, "missing");
    assert.ok(
      r.activity.some((a: any) => a.title === freshStartLine("missing")),
    );
  },
);
