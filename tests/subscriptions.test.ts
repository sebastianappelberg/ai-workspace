import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  credentials,
  returnCredentials,
  recoverCredentials,
  runWithCredentials,
  type CredentialOutcome,
} from "../server/execution.ts";
import { preInferenceAuthFailure } from "../server/providers.ts";

function fixture(t: any) {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-subscriptions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = resolve(root, "login", "claude.json");
  mkdirSync(resolve(root, "login"));
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture",
    claudeCredentialsFile: source,
  };
  const home = resolve(root, "home");
  const target = resolve(home, ".claude", ".credentials.json");
  const auth = (name: string, expiresAt = Date.now() + 3600000) => ({
    claudeAiOauth: {
      accessToken: `fixture-access-${name}`,
      refreshToken: `fixture-refresh-${name}`,
      expiresAt,
    },
    ownerField: "preserve",
  });
  const write = (path: string, value: unknown) => {
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  };
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  write(source, auth("initial"));
  return { root, source, config, home, target, auth, write, read };
}

// Pure credential fixtures have no process; production invocations use the
// lifecycle wrapper to persist termination only after their container exits.
function supply(f: ReturnType<typeof fixture>) {
  return credentials(f.config, "claude", f.home, undefined, {
    terminated: true,
  });
}

test("a retained private login cannot override a fresh owner login with equal or shorter expiry", (t) => {
  const f = fixture(t);
  for (const shorter of [false, true]) {
    const old = f.auth("old", Date.now() + 7200000);
    const owner = f.auth(
      "owner",
      old.claudeAiOauth.expiresAt - (shorter ? 3600000 : 0),
    );
    f.write(f.target, old);
    f.write(f.source, owner);
    supply(f);
    assert.deepEqual(f.read(f.source), owner);
    assert.deepEqual(f.read(f.target), { claudeAiOauth: owner.claudeAiOauth });
    returnCredentials(f.config, "claude", f.home);
  }
});

test("a legitimate refresh can change tokens at equal expiry and preserves owner fields", (t) => {
  const f = fixture(t);
  const initial = f.read(f.source);
  supply(f);
  f.write(f.target, f.auth("refreshed", initial.claudeAiOauth.expiresAt));
  assert.equal(returnCredentials(f.config, "claude", f.home), "adopted");
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-refreshed",
  );
  assert.equal(f.read(f.source).ownerField, "preserve");
  assert.equal(returnCredentials(f.config, "claude", f.home), "no_receipt");
});

test("owner login replacement during an invocation prevents obsolete writeback", (t) => {
  const f = fixture(t);
  supply(f);
  f.write(f.target, f.auth("old-run-refreshed", Date.now() + 7200000));
  const owner = f.auth("new-owner", Date.now() + 3600000);
  f.write(f.source, owner);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "shared_login_changed",
  );
  assert.deepEqual(f.read(f.source), owner);
});

test("concurrent invocations still overlap and only write back against their supplied generation", async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const outcomes: CredentialOutcome[] = [];
  const first = runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      started.push("first");
      await gate;
      f.write(f.target, f.auth("first"));
      return "first";
    },
    { report: (outcome) => outcomes.push(outcome) },
  );
  const secondHome = resolve(f.root, "second");
  const second = runWithCredentials(
    f.config,
    "claude",
    secondHome,
    async () => {
      started.push("second");
      await gate;
      f.write(
        resolve(secondHome, ".claude", ".credentials.json"),
        f.auth("second"),
      );
      return "second";
    },
    { report: (outcome) => outcomes.push(outcome) },
  );
  assert.deepEqual(started, ["first", "second"]);
  release();
  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-first",
  );
  assert.ok(outcomes.includes("shared_login_changed"));
});

test("exceptions stop the provider before writeback and preserve the original error", async (t) => {
  const f = fixture(t);
  const original = new Error("fixture provider failed");
  let stopped = false;
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        f.write(f.target, f.auth("fresh"));
        throw original;
      },
      {
        stop: async () => {
          stopped = true;
        },
        report: (outcome) => {
          if (outcome === "adopted") assert.ok(stopped);
        },
      },
    ),
    (error) => error === original,
  );
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-fresh",
  );
});

test("failed-stop retries confirm the previous container before recovery or home reuse", async (t) => {
  const f = fixture(t);
  const original = new Error("fixture provider failed");
  const initial = f.read(f.source);
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        f.write(f.target, f.auth("pending"));
        throw original;
      },
      {
        container: "fixture-previous",
        stop: async () => {
          throw new Error("stop failed");
        },
      },
    ),
    (error) => error === original,
  );
  const pending = f.read(f.target);
  assert.deepEqual(f.read(f.source), initial);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "termination_unconfirmed",
  );
  assert.throws(
    () => credentials(f.config, "claude", f.home),
    /previous.*stopped/,
  );
  let calls = 0;
  const failedStop = async (name: string) => {
    assert.equal(name, "fixture-previous");
    assert.deepEqual(f.read(f.source), initial);
    assert.deepEqual(f.read(f.target), pending);
    throw new Error("still running");
  };
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        calls++;
      },
      { container: "fixture-next", stopContainer: failedStop },
    ),
    /Cannot recover/,
  );
  const outcomes: string[] = [];
  await recoverCredentials({ ...f.config }, (_, o) => outcomes.push(o), {
    stopContainer: failedStop,
  });
  assert.deepEqual(outcomes, ["termination_unconfirmed"]);
  assert.equal(calls, 0);
  assert.deepEqual(f.read(f.source), initial);
  assert.deepEqual(f.read(f.target), pending);
  let stopped = false;
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      calls++;
      assert.ok(stopped);
      assert.equal(
        f.read(f.source).claudeAiOauth.accessToken,
        "fixture-access-final-refresh",
      );
      assert.equal(
        f.read(f.target).claudeAiOauth.accessToken,
        "fixture-access-final-refresh",
      );
    },
    {
      container: "fixture-next",
      stopContainer: async (name) => {
        assert.equal(name, "fixture-previous");
        // A provider can update the home right until its stop completes.
        f.write(f.target, f.auth("final-refresh"));
        stopped = true;
      },
    },
  );
  assert.equal(calls, 1);
});

test("restart recovery stops the receipted container and legacy receipts require orphan cleanup", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        f.write(f.target, f.auth("pending"));
        throw new Error("disconnected");
      },
      { container: "fixture-orphan" },
    ),
    /disconnected/,
  );
  let stopped = false;
  await recoverCredentials(
    { ...f.config },
    (_, outcome) => {
      assert.ok(stopped);
      assert.equal(outcome, "adopted");
    },
    {
      stopContainer: async (name) => {
        assert.equal(name, "fixture-orphan");
        stopped = true;
      },
    },
  );
  supply(f);
  const file = resolve(
    f.root,
    "subscription-receipts",
    readdirSync(resolve(f.root, "subscription-receipts"))[0],
  );
  const legacy = f.read(file);
  legacy.version = 1;
  delete legacy.terminated;
  f.write(file, legacy);
  f.write(f.target, f.auth("legacy"));
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "termination_unconfirmed",
  );
  await recoverCredentials(f.config, (_, outcome) =>
    assert.equal(outcome, "termination_unconfirmed"),
  );
  await recoverCredentials(
    f.config,
    (_, outcome) => assert.equal(outcome, "adopted"),
    { legacyStopped: true },
  );
});

test("same-home invocation and recovery cannot stop or reseed an active invocation", async (t) => {
  const f = fixture(t);
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const first = runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      await gate;
    },
    { container: "fixture-active" },
  );
  const original = f.read(f.target);
  let calls = 0;
  const stopContainer = async () => {
    calls++;
  };
  await assert.rejects(
    runWithCredentials(
      f.config,
      "claude",
      f.home,
      async () => {
        calls++;
      },
      { container: "fixture-second", stopContainer },
    ),
    /already in use/,
  );
  await recoverCredentials(
    f.config,
    (_, outcome) => assert.equal(outcome, "termination_unconfirmed"),
    { stopContainer },
  );
  assert.equal(calls, 0);
  assert.deepEqual(f.read(f.target), original);
  release();
  await first;
});

test("recovery after worker replacement accepts only outstanding trusted receipts", async (t) => {
  const f = fixture(t);
  supply(f);
  f.write(f.target, f.auth("pending"));
  await recoverCredentials({ ...f.config }, () => {});
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-pending",
  );
  f.write(f.target, f.auth("unreceipted"));
  await recoverCredentials(f.config, () => {});
  supply(f);
  assert.equal(
    f.read(f.target).claudeAiOauth.accessToken,
    "fixture-access-pending",
  );
});

test("invalid refreshes, redirected paths, and unsupported receipt versions are refused", (t) => {
  const f = fixture(t);
  supply(f);
  const bad = f.auth("bad");
  delete (bad.claudeAiOauth as any).refreshToken;
  f.write(f.target, bad);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "invalid_refresh",
  );
  supply(f);
  rmSync(f.target);
  symlinkSync(f.source, f.target);
  assert.equal(
    returnCredentials(f.config, "claude", f.home),
    "writeback_failed",
  );
  rmSync(f.target);
  const receipt = resolve(
    f.root,
    "subscription-receipts",
    readdirSync(resolve(f.root, "subscription-receipts"))[0],
  );
  const future = { ...f.read(receipt), version: 3 };
  f.write(receipt, future);
  assert.throws(
    () => credentials(f.config, "claude", f.home),
    /writeback failed/,
  );
  assert.deepEqual(f.read(receipt), future);
});

test("failed persistence keeps the receipt without masking the provider error", async (t) => {
  const f = fixture(t);
  const original = new Error("fixture original");
  const outcomes: CredentialOutcome[] = [];
  const rename = fs.renameSync;
  const fault = t.mock.method(
    fs,
    "renameSync",
    (from: Parameters<typeof rename>[0], to: Parameters<typeof rename>[1]) => {
      if (to === f.source)
        throw Object.assign(new Error("Fixture writeback denied"), {
          code: "EACCES",
        });
      return rename(from, to);
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      runWithCredentials(
        f.config,
        "claude",
        f.home,
        async () => {
          f.write(f.target, f.auth("pending"));
          throw original;
        },
        { stop: async () => {}, report: (o) => outcomes.push(o) },
      ),
      (e) => e === original,
    );
    assert.ok(outcomes.includes("writeback_failed"));
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  await recoverCredentials(f.config, () => {});
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-pending",
  );
});

const failedAuth = () =>
  JSON.stringify({
    type: "result",
    is_error: true,
    result:
      "Failed to authenticate: OAuth session expired and could not be refreshed",
    duration_api_ms: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {},
  });

test("credential cleanup runs without a diagnostics callback", async (t) => {
  const f = fixture(t);
  await runWithCredentials(f.config, "claude", f.home, async () => {
    f.write(f.target, f.auth("refreshed"));
  });
  assert.equal(
    f.read(f.source).claudeAiOauth.accessToken,
    "fixture-access-refreshed",
  );
});

test("pre-inference authentication retries once only when the shared generation changes", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const outcomes: string[] = [];
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async (attempt) => {
      assert.equal(
        f.read(f.target).claudeAiOauth.accessToken,
        attempt ? "fixture-access-owner-1" : "fixture-access-initial",
      );
      f.write(f.source, f.auth(`owner-${++calls}`));
      return failedAuth();
    },
    {
      retry: (log) => preInferenceAuthFailure("claude", log),
      report: (o) => outcomes.push(o),
    },
  );
  assert.equal(calls, 2);
  assert.equal(outcomes.filter((o) => o === "supplied").length, 2);
  calls = 0;
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      calls++;
      return failedAuth();
    },
    { retry: (log) => preInferenceAuthFailure("claude", log) },
  );
  assert.equal(calls, 1);
});

test("authentication retry refuses missing metrics, inference, tool activity, and cancellation", async (t) => {
  const f = fixture(t);
  assert.ok(preInferenceAuthFailure("claude", failedAuth()));
  for (const malformed of ["null", "[]", '{"message":{"content":{}}}'])
    assert.equal(
      preInferenceAuthFailure("claude", malformed + "\n" + failedAuth()),
      false,
    );
  assert.equal(
    preInferenceAuthFailure(
      "claude",
      '{"message":{"content":[null]}}\n' + failedAuth(),
    ),
    false,
  );
  const base = JSON.parse(failedAuth());
  for (const patch of [
    { duration_api_ms: 1 },
    { usage: undefined },
    { usage: { ...base.usage, input_tokens: 1 } },
    { is_error: false },
  ])
    assert.equal(
      preInferenceAuthFailure("claude", JSON.stringify({ ...base, ...patch })),
      false,
    );
  const tool = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "Bash" }] },
  });
  assert.equal(
    preInferenceAuthFailure("claude", tool + "\n" + failedAuth()),
    false,
  );
  let calls = 0;
  let cancelled = false;
  await runWithCredentials(
    f.config,
    "claude",
    f.home,
    async () => {
      calls++;
      cancelled = true;
      f.write(f.source, f.auth("owner"));
      return failedAuth();
    },
    { retry: () => true, interrupted: () => cancelled },
  );
  assert.equal(calls, 1);
});
