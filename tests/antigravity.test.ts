// The Antigravity CLI adapter, against output captured from agy 1.5.26 with a
// Google AI Pro login (tests/fixtures/antigravity, anonymized).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  activityReader,
  parseJsonLine,
  parseProvider,
  preInferenceAuthFailure,
  progressFromEvent,
  reviewVerdict,
} from "../server/providers.ts";
import {
  agyLogin,
  agyRelease,
  harnesses,
  parseAgyModels,
  type RunSpec,
} from "../server/harness/index.ts";
import { harnessArgs } from "../server/execution.ts";
import { harnessCatalogs } from "../server/harnesses.ts";
import { loginPrompt } from "../server/logins.ts";
import { parseAgyQuota } from "../server/quotas.ts";
import { limitResetAt } from "../shared/quotas.ts";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { baseline, migrate, migrations } from "../server/migrations.ts";

const fixture = (name: string) =>
  readFileSync(resolve("tests/fixtures/antigravity", name), "utf8");
const agy = harnesses.antigravity;

test("a run's reply, conversation and usage come from its own steps, not the conversation's totals", () => {
  const fresh = parseProvider("antigravity", fixture("fresh2.raw.jsonl"));
  assert.equal(fresh.failed, false);
  assert.equal(fresh.limited, false);
  assert.equal(fresh.nativeId, "00000000-0000-4000-8000-000000000004");
  assert.equal(fresh.actualModel, "gemini-4-hydrogen-medium");
  assert.match(fresh.output, /^Appended `"there"` to \[hello.txt\]/);
  // Two requests: the one that ran the command and the one that answered.
  assert.equal(fresh.usage?.calls, 2);
  assert.equal(fresh.usage?.input, 9871 + 2298);
  assert.equal(fresh.usage?.cacheRead, 7822);
  assert.equal(fresh.usage?.output, 213 + 113);
  assert.equal(fresh.usage?.reasoning, 158 + 74);

  // A continued conversation's result reports the conversation so far
  // (20267 input tokens); the run itself made one request.
  const resumed = parseProvider("antigravity", fixture("resume.raw.jsonl"));
  assert.equal(resumed.failed, false);
  assert.equal(resumed.nativeId, "00000000-0000-4000-8000-000000000002");
  assert.equal(resumed.usage?.calls, 1);
  assert.equal(resumed.usage?.input, 10402);
  assert.equal(resumed.usage?.output, 125);

  // The base model with an effort, as sessions store it.
  const base = parseProvider(
    "antigravity",
    fixture("base-model-effort.raw.jsonl"),
  );
  assert.equal(base.output, "ok PINEAPPLE\n");
  assert.equal(base.actualModel, "gemini-4-hydrogen");
});

test("a review's verdict is read from the reply that ends the run, after interim replies", () => {
  const conversation_id = "00000000-0000-4000-8000-000000000009";
  const reply = (step_index: number, text: string) => [
    {
      event: "step_update",
      step_update: {
        conversation_id,
        step_index,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: text,
      },
    },
    {
      event: "step_update",
      step_update: {
        conversation_id,
        step_index,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "\n",
      },
    },
  ];
  const run = (last: string) =>
    parseProvider(
      "antigravity",
      [
        ...reply(1, "I'll wait for the type check to finish."),
        ...reply(4, last),
        {
          event: "result",
          result: {
            conversation_id,
            status: "SUCCESS",
            // As agy reports it: every reply of the run, joined.
            response: `I'll wait for the type check to finish.\n${last}\n`,
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
  const verdict = JSON.stringify({
    items: [
      { id: "F1", severity: "P1", introduced: true, text: "a.ts:1: bug" },
    ],
  });
  const parsed = run(verdict);
  assert.equal(parsed.failed, false);
  assert.match(parsed.output, /^I'll wait for the type check to finish\.\n\{/);
  assert.deepEqual(reviewVerdict(parsed.output), reviewVerdict(verdict));
  assert.equal(reviewVerdict(parsed.output)?.passed, false);
  // A run that ends in prose has no verdict, whatever came before.
  assert.equal(
    reviewVerdict(run(`${verdict}\nStill checking.`).output),
    undefined,
  );
});

test("the streamed reply, progress and activity follow agy's steps", () => {
  const lines = fixture("fresh2.raw.jsonl").trim().split("\n");
  let reply = "";
  let nativeId: string | undefined;
  const progress: string[] = [];
  const read = activityReader("antigravity");
  const activity = lines.flatMap((line) => {
    const parsed = parseJsonLine(line);
    const p =
      parsed.ok && parsed.event
        ? progressFromEvent("antigravity", parsed.event)
        : {};
    nativeId ??= p.nativeId;
    if (p.reply !== undefined)
      reply = reply ? reply + p.reply : p.reply.trimStart();
    if (p.progress) progress.push(p.progress);
    return read(line);
  });
  assert.equal(agy.stream.reply, "append");
  assert.equal(nativeId, "00000000-0000-4000-8000-000000000004");
  assert.equal(
    reply.trim(),
    parseProvider("antigravity", lines.join("\n")).output.trim(),
  );
  assert.deepEqual(progress, [
    'run_command · echo "there" >> hello.txt && cat hello.txt',
  ]);
  const kinds = activity.map((a) => a.kind);
  // Started, the command and its output, agy's retried model requests (not
  // failures), the reply assembled once, and the result.
  assert.deepEqual(kinds, [
    "event",
    "tool",
    "output",
    "event",
    "event",
    "event",
    "message",
    "event",
  ]);
  assert.deepEqual(
    activity.slice(3, 6).map((a) => a.title),
    Array(3).fill("A model request failed; Antigravity retries it"),
  );
  const message = activity.find((a) => a.kind === "message")!;
  assert.match(message.detail!, /^Appended[\s\S]*PINEAPPLE$/);
  assert.equal(activity[2].title, "Command exited with code 0.");
});

test("provider failures: capacity is a failed run, a usage limit is limited", () => {
  const capacity = parseProvider(
    "antigravity",
    fixture("capacity-error.raw.jsonl"),
    fixture("capacity-error.stderr.txt"),
  );
  assert.equal(capacity.failed, true);
  assert.equal(capacity.limited, false);
  assert.match(capacity.error!, /high traffic.*code 503/);

  const unknown = parseProvider(
    "antigravity",
    fixture("unknown-model.raw.jsonl"),
    fixture("unknown-model.stderr.txt"),
  );
  assert.equal(unknown.failed, true);
  assert.equal(unknown.limited, false);
  assert.match(unknown.error!, /^invalid model selection/);

  const exhausted = parseProvider(
    "antigravity",
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "c",
        status: "ERROR",
        response: "",
        error:
          "You have reached your limit. (RESOURCE_EXHAUSTED (code 429): Quota exceeded)",
      },
    }),
  );
  assert.equal(exhausted.failed, true);
  assert.equal(exhausted.limited, true);

  const stopped = parseProvider(
    "antigravity",
    fixture("fresh2.raw.jsonl").trim().split("\n").slice(0, -1).join("\n"),
  );
  assert.equal(stopped.failed, true);
  assert.match(stopped.error!, /stopped before completing/);
});

test("a signed-out run is recognised before any inference and asks for a new sign-in", () => {
  const log = fixture("unauthenticated.stdout.jsonl");
  const stderr = fixture("unauthenticated.stderr.txt");
  assert.equal(preInferenceAuthFailure("antigravity", log, stderr), true);
  // agy's own message is needed, and any work disqualifies it.
  assert.equal(preInferenceAuthFailure("antigravity", log, ""), false);
  for (const other of [
    "unknown-model.raw.jsonl",
    "capacity-error.raw.jsonl",
    "fresh2.raw.jsonl",
  ])
    assert.equal(
      preInferenceAuthFailure("antigravity", fixture(other), stderr),
      false,
      other,
    );
  const result = parseProvider("antigravity", log, stderr);
  assert.equal(result.failed, true);
  assert.match(result.error!, /Antigravity sign-in could not be refreshed/);
});

test("the catalog offers each base model once, with the efforts agy lists", () => {
  assert.deepEqual(parseAgyModels(fixture("models.txt")), [
    {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      efforts: ["low", "medium", "high", "xhigh"],
    },
  ]);
  assert.deepEqual(
    parseAgyModels(
      [
        "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
        "gemini-pro-orchestrator\tOrchestrator (Carbon)",
        "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
      ].join("\n"),
    ),
    [
      {
        id: "gemini-pro-orchestrator-neon",
        name: "Orchestrator (Neon)",
        efforts: [],
      },
      {
        id: "gemini-pro-orchestrator",
        name: "Orchestrator (Carbon)",
        efforts: [],
      },
      {
        id: "gemini-pro-orchestrator-argon",
        name: "Orchestrator (Argon)",
        efforts: [],
      },
    ],
  );
  assert.throws(
    () => parseAgyModels("Fetching available models...\n"),
    /no selectable models/,
  );
});

test("a run passes the model, effort and conversation, with the prompt last", () => {
  const argv = harnessArgs(
    {
      harness: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "high",
      sessionId: "c-1",
    },
    "do it",
  );
  assert.deepEqual(argv, [
    "/usr/local/bin/agy",
    "--output-format",
    "stream-json",
    "--model",
    "gemini-4-hydrogen",
    "--effort",
    "high",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--conversation",
    "c-1",
    "-p",
    "do it",
  ]);
  assert.ok(
    !harnessArgs(
      { harness: "antigravity", model: "m", effort: "low" },
      "x",
    ).includes("--conversation"),
  );
  const noEffort = harnessArgs(
    { harness: "antigravity", model: "gemini-pro-orchestrator-neon" },
    "do it",
  );
  assert.ok(!noEffort.includes("--effort"));
  assert.deepEqual(noEffort, [
    "/usr/local/bin/agy",
    "--output-format",
    "stream-json",
    "--model",
    "gemini-pro-orchestrator-neon",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "-p",
    "do it",
  ]);
});

test("the image check accepts agy's flags and names one it lost", async () => {
  const help = fixture("help.txt");
  const argv = (run: RunSpec, prompt: string) =>
    harnessArgs({ ...run, harness: "antigravity" }, prompt);
  // agy prints its help on stderr.
  await agy.verify(async (...args) => {
    assert.deepEqual(args, ["sh", "-c", "agy --help 2>&1"]);
    return help;
  }, argv);
  await assert.rejects(
    agy.verify(async () => help.replace("--disable-slash-commands", ""), argv),
    /no longer provides --disable-slash-commands/,
  );
});

test("the image installs the release Google's manifest names, from Google's host only", async () => {
  const manifest = (body: unknown, status = 200) =>
    (async (url: string) => {
      assert.match(url, /\/manifests\/linux_(amd64|arm64)\.json$/);
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  const good = {
    version: "1.5.26",
    url: "https://storage.googleapis.com/antigravity-public/cli/agy.tar.gz",
    sha512: "0".repeat(128),
  };
  assert.deepEqual(await agyRelease(manifest(good), "x64"), {
    version: "1.5.26",
    args: { AGY_URL: good.url, AGY_SHA512: good.sha512 },
  });
  for (const [body, error] of [
    [{ ...good, url: "https://example.com/agy.tar.gz" }, /download/],
    [{ ...good, url: "http://storage.googleapis.com/a.tar.gz" }, /download/],
    [{ ...good, sha512: "abc" }, /checksum/],
    [{ ...good, version: "latest" }, /version/],
  ] as const)
    await assert.rejects(agyRelease(manifest(body), "x64"), error);
  await assert.rejects(agyRelease(manifest(good, 503), "x64"), /503/);
  await assert.rejects(agyRelease(manifest(good), "ia32"), /No Antigravity/);
});

test("only a Google account's own sign-in is accepted, and refreshes keep its account", () => {
  const rule = agy.credentials;
  const expiry = new Date(Date.now() + 3600_000).toISOString();
  const login = {
    token: {
      access_token: "ya29.fixture",
      token_type: "Bearer",
      refresh_token: "1//fixture",
      expiry,
      expires_in: 3599,
    },
    auth_method: "consumer",
    id_token_email: "owner@example.com",
  };
  assert.ok(rule.valid(login));
  assert.ok(!rule.valid({ ...login, auth_method: "gcp" }));
  assert.ok(!rule.valid({ ...login, token: { access_token: "a" } }));
  assert.deepEqual(rule.forHome({ ...login, extra: 1 }), login);
  assert.equal(rule.expiresAt(login), Date.parse(expiry));
  assert.ok(Math.abs(rule.refreshedAt(login) - Date.now()) < 5000);
  assert.ok(rule.sameAccount(login, { ...login }));
  assert.ok(
    !rule.sameAccount(login, { ...login, id_token_email: "other@example.com" }),
  );
  assert.ok(rule.plausible!(login, Date.now()));
  assert.ok(!rule.plausible!({ ...login, token: {} }, Date.now()));
});

test("only a complete Google sign-in page is relayed, and the owner pastes its code", () => {
  const url =
    "https://accounts.google.com/o/oauth2/auth?client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
  assert.deepEqual(
    loginPrompt("antigravity", `Open this page to sign in: ${url}\n`),
    { url, needsCode: true },
  );
  // Output cut off mid-address waits for the rest.
  assert.equal(
    loginPrompt("antigravity", `Open this page to sign in: ${url}`),
    undefined,
  );
  assert.equal(
    loginPrompt(
      "antigravity",
      "Open this page to sign in: https://accounts.example.com/x\n",
    ),
    undefined,
  );
});

// The agent image driver runs Python with a Unix pseudo-terminal.
const driverTest = process.platform === "win32" ? test.skip : test;
driverTest(
  "the sign-in driver picks Google OAuth, relays the whole page once drawn, passes the code and ends once agy saved a login",
  async () => {
    using dir = mkdtempDisposableSync(
      resolve(tmpdir(), "workbench-agy-login-"),
    );
    const bin = resolve(dir.path, "bin"),
      home = resolve(dir.path, "home");
    mkdirSync(bin);
    mkdirSync(home);
    // Like agy: a menu, then the page, drawn in pieces (part of the address,
    // then the line redrawn whole), and a prompt; it never exits by itself.
    const page =
      "https://accounts.google.com/o/oauth2/auth?client_id=fixture&code_challenge=c&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&scope=a+b&state=s";
    writeFileSync(
      resolve(bin, "agy"),
      `#!/usr/bin/env python3
import json, os, sys, time
print("\\x1b[1mHow would you like to sign in?\\x1b[0m\\n 1. Google OAuth\\n 2. Use a Google Cloud project", flush=True)
sys.stdin.readline()
page = "${page}"
print("Open: " + page[:120], end="", flush=True)
time.sleep(0.3)
print("\\rOpen: " + page, flush=True)
print("Or, paste the authorization code here: ", end="", flush=True)
code = sys.stdin.readline().strip()
path = os.path.expanduser("~/.gemini/antigravity-cli")
os.makedirs(path, exist_ok=True)
with open(os.path.join(path, "antigravity-oauth-token"), "w") as f:
  json.dump({"token": {"access_token": "a-" + code, "refresh_token": "r"}, "auth_method": "consumer"}, f)
time.sleep(60)
`,
    );
    chmodSync(resolve(bin, "agy"), 0o755);
    const child = spawn("python3", ["-c", agyLogin], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    const exited = new Promise<number | null>((done) =>
      child.on("close", (code) => done(code)),
    );
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(output)), 15_000);
      // The prompt stays in the output, so later chunks match it again.
      let sent = false;
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (sent) return;
        const prompt = loginPrompt("antigravity", output);
        if (prompt) {
          sent = true;
          clearTimeout(timer);
          assert.equal(prompt.url, page);
          assert.equal(prompt.needsCode, true);
          child.stdin.write("fixture-code\n");
          done();
        }
      });
    });
    assert.equal(await exited, 0);
    assert.match(output, /Signed in\.\n$/);
    // agy's screen is not relayed, only the driver's own lines, and the page once.
    assert.doesNotMatch(output, /How would you like|\x1b/);
    assert.equal(output.split("https://").length, 2);
    const saved = JSON.parse(
      readFileSync(
        resolve(home, ".gemini/antigravity-cli/antigravity-oauth-token"),
        "utf8",
      ),
    );
    assert.equal(saved.token.access_token, "a-fixture-code");
  },
);

driverTest(
  "the sign-in driver also handles Continue with Google and long OAuth URLs (>400 chars)",
  async () => {
    using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-agy-long-"));
    const bin = resolve(dir.path, "bin"),
      home = resolve(dir.path, "home");
    mkdirSync(bin);
    mkdirSync(home);
    const longState = "s".repeat(180);
    const page = `https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=884354919052-fixture.apps.googleusercontent.com&code_challenge=c&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fflexible-api&state=${longState}`;
    assert.ok(page.length > 400);
    writeFileSync(
      resolve(bin, "agy"),
      `#!/usr/bin/env python3
import json, os, shutil, sys, time
cols = shutil.get_terminal_size((80, 24)).columns
print("Select login method:\\n > 1. Continue with Google\\n2. Use enterprise SSO", flush=True)
sys.stdin.readline()
page = "${page}"
# Wrap at terminal width just like a real PTY when columns are too narrow.
for i in range(0, len(page), cols):
  print(page[i:i + cols], flush=True)
code = sys.stdin.readline().strip()
path = os.path.expanduser("~/.gemini/antigravity-cli")
os.makedirs(path, exist_ok=True)
with open(os.path.join(path, "antigravity-oauth-token"), "w") as f:
  json.dump({"token": {"access_token": "a-" + code, "refresh_token": "r"}, "auth_method": "consumer"}, f)
time.sleep(60)
`,
    );
    chmodSync(resolve(bin, "agy"), 0o755);
    const child = spawn("python3", ["-c", agyLogin], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    const exited = new Promise<number | null>((done) =>
      child.on("close", (code) => done(code)),
    );
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(output)), 15_000);
      // The prompt stays in the output, so later chunks match it again.
      let sent = false;
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (sent) return;
        const prompt = loginPrompt("antigravity", output);
        if (prompt) {
          sent = true;
          clearTimeout(timer);
          assert.equal(prompt.url, page);
          assert.equal(prompt.needsCode, true);
          child.stdin.write("fixture-code\n");
          done();
        }
      });
    });
    assert.equal(await exited, 0);
  },
);

test("quota comes from agy usage: one bucket per model group with its 5-hour and weekly windows", () => {
  const skipped: string[] = [];
  const parse = (value: unknown) =>
    parseAgyQuota(value, (bucket, window) =>
      skipped.push(`${bucket}:${window}`),
    );
  assert.deepEqual(parse(JSON.parse(fixture("usage.raw.json"))), [
    {
      id: "gemini-models",
      name: "Gemini Models",
      models: ["gemini"],
      windows: [
        {
          usedPercent: 84.4,
          windowMinutes: 300,
          resetsAt: "2026-12-10T00:33:30.000Z",
        },
        {
          usedPercent: 34.1,
          windowMinutes: 10080,
          resetsAt: "2026-12-16T10:31:37.000Z",
        },
      ],
    },
    {
      id: "claude-and-gpt-models",
      name: "Claude and GPT models",
      models: ["claude", "gpt"],
      // An unused group reports no reset time.
      windows: [
        { usedPercent: 0, windowMinutes: 300 },
        { usedPercent: 0, windowMinutes: 10080 },
      ],
    },
  ]);
  assert.deepEqual(skipped, []);
  const partly = JSON.parse(fixture("usage.raw.json"));
  partly.command.data.groups[0].buckets[0].remaining_fraction = 0.25;
  assert.equal(parse(partly)[0].windows[1].usedPercent, 75);
  // Windows given as a length or by name; one it cannot read is reported,
  // by id and window only, and the group keeps the rest.
  const windows = JSON.parse(fixture("usage.raw.json"));
  windows.command.data.groups[0].buckets = [
    { id: "a", window: "30m", remaining_fraction: 1 },
    { id: "b", window: "daily", remaining_fraction: 1 },
    { id: "c", window: "2w", remaining_fraction: 1 },
    { id: "d", window: "fortnightly", remaining_fraction: 1 },
    { id: "e", window: "5h" },
  ];
  assert.deepEqual(
    parse(windows)[0].windows.map((w) => w.windowMinutes),
    [30, 1440, 20160],
  );
  assert.deepEqual(skipped, ["d:fortnightly", "e:5h"]);
  // Groups that share a name stay apart.
  const same = JSON.parse(fixture("usage.raw.json"));
  same.command.data.groups[1].name = "Gemini Models";
  assert.deepEqual(
    parse(same).map((b) => b.id),
    ["gemini-models", "group-2"],
  );
  assert.deepEqual(parseAgyQuota({}), []);
});

test("a limited model waits for its own group's exhausted window", () => {
  const usage = JSON.parse(fixture("usage.raw.json"));
  const [gemini, others] = usage.command.data.groups;
  gemini.buckets[1].remaining_fraction = 0;
  others.buckets[1].remaining_fraction = 0;
  others.buckets[1].reset_time = "2026-12-10T03:00:00Z";
  const buckets = parseAgyQuota(usage);
  const reset = (model: string, reported = buckets) =>
    limitResetAt(
      { ...entity("antigravity"), provider: "antigravity", buckets: reported },
      { harness: "antigravity", model },
      Date.parse("2026-12-10T00:20:00Z"),
    );
  assert.equal(reset("gemini-4-hydrogen"), "2026-12-10T00:33:30.000Z");
  assert.equal(
    reset("gemini-pro-orchestrator-neon"),
    "2026-12-10T00:33:30.000Z",
  );
  assert.equal(reset("claude-opus-5-5"), "2026-12-10T03:00:00.000Z");
  assert.equal(reset("gpt-oss-120b"), "2026-12-10T03:00:00.000Z");
  // A group missing from the report leaves its models to no other's limit.
  assert.equal(reset("gemini-4-hydrogen", [buckets[1]]), undefined);
});

test("one harness's failing catalog keeps the others' models", async () => {
  using dir = mkdtempDisposableSync(resolve(tmpdir(), "workbench-catalog-"));
  const failed: string[] = [];
  const catalogs = await harnessCatalogs(
    { root: dir.path, repositoryRoot: dir.path, image: "test-image" },
    async (_executable, args) => {
      if (args[0] === "image")
        return {
          code: 0,
          stdout: JSON.stringify({
            "workspace.codex-version": "1",
            "workspace.claude-version": "2",
            "workspace.antigravity-version": "3",
          }),
          stderr: "",
        };
      if (args.includes("agy"))
        return { code: 1, stdout: "", stderr: "authentication required" };
      const stdout = args.includes("python3")
        ? JSON.stringify([{ value: "opus", displayName: "Opus 4.6" }])
        : args.includes("--help")
          ? ""
          : JSON.stringify({
              models: [{ slug: "codex-test", visibility: "list" }],
            });
      return { code: 0, stdout, stderr: "" };
    },
    (harness) => failed.push(harness),
  );
  assert.deepEqual(
    catalogs.map((c) => c.harness),
    ["codex", "claude"],
  );
  assert.deepEqual(failed, ["antigravity"]);
});

test("migration 19 gives stored settings an Antigravity default that the catalog fills in", () => {
  using dir = mkdtempDisposableSync(
    resolve(tmpdir(), "workbench-agy-migrate-"),
  );
  const path = resolve(dir.path, "workbench.sqlite");
  const store = new Store(path);
  migrate(store, path, migrations.slice(0, 2), baseline);
  new Domain(store);
  // Settings as version 18 stored them, with Codex and Claude only.
  const settings = store.require("settings", "settings");
  const { antigravity: _, ...older } = settings.providers;
  store.put("settings", { ...settings, providers: older as any });
  migrate(store, path);
  const migrated = store.require("settings", "settings");
  assert.deepEqual(migrated.providers.antigravity, {
    harness: "antigravity",
    model: "",
    effort: "high",
  });
  assert.deepEqual(migrated.providers.codex, settings.providers.codex);
  const domain = new Domain(store);
  store.put("harnesses", {
    id: "antigravity",
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    harness: "antigravity",
    version: "1.5.26",
    models: parseAgyModels(fixture("models.txt")),
    checkedAt: "2026-12-08T00:00:00.000Z",
  });
  domain.applyCatalogDefaults();
  assert.equal(
    store.require("settings", "settings").providers.antigravity.model,
    "gemini-4-hydrogen",
  );
  store.close();
});
