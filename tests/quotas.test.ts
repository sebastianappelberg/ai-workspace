import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  parseClaudeQuota,
  parseCodexQuota,
  readClaudeQuota,
  readCodexQuota,
  quotaFailureMessage,
  publicQuotaFailure,
} from "../server/quotas.ts";
import {
  limitResetAt,
  mainQuotaBucket,
  quotaNextChange,
  quotaRemaining,
  quotaResetIn,
  quotaStale,
  quotaUpdateDelay,
  quotaWindowLabel,
  balancedModel,
  modelQuotaRemaining,
} from "../shared/quotas.ts";

test("quota normalization preserves actual window lengths, multiple buckets, and only public fields", () => {
  const value = parseCodexQuota({
    rateLimitsByLimitId: {
      codex: {
        primary: {
          usedPercent: 36,
          windowDurationMins: 300,
          resetsAt: 1900000000,
          token: "private",
        },
        secondary: { usedPercent: 38, windowDurationMins: 10080 },
        accountId: "private",
      },
      other: {
        limitName: "Extra model",
        primary: { usedPercent: 0, windowDurationMins: 15 },
      },
    },
    credentials: "private",
  });
  assert.equal(value.length, 2);
  assert.equal(quotaWindowLabel(value[0].windows[0]), "5-hour");
  assert.equal(quotaWindowLabel(value[0].windows[1]), "Weekly");
  assert.equal(quotaWindowLabel(value[1].windows[0]), "15-minute");
  assert.equal(quotaRemaining(value[0].windows[0], 1800000000000), 64);
  assert.ok(!JSON.stringify(value).includes("private"));
});

test("quota reset countdown is compact and absent once the window has reset", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const at = (ms: number) => ({
    usedPercent: 10,
    windowMinutes: 300,
    resetsAt: new Date(now + ms).toISOString(),
  });
  assert.equal(quotaResetIn(at(30_000), now), "1m");
  assert.equal(quotaResetIn(at(45 * 60_000), now), "45m");
  assert.equal(quotaResetIn(at(2 * 3600_000), now), "2h");
  assert.equal(quotaResetIn(at(2 * 3600_000 + 15 * 60_000), now), "2h 15m");
  assert.equal(quotaResetIn(at(3 * 86400_000 + 4 * 3600_000), now), "3d 4h");
  assert.equal(quotaResetIn(at(86400_000), now), "1d");
  assert.equal(quotaResetIn(at(-1000), now), undefined);
  assert.equal(
    quotaResetIn({ usedPercent: 10, windowMinutes: 300 }, now),
    undefined,
  );
});
test("missing or invalid quotas never become fabricated remaining allowance or reset times", () => {
  assert.deepEqual(
    parseCodexQuota({
      rateLimits: {
        primary: { usedPercent: null, windowDurationMins: 300 },
        secondary: { usedPercent: 120, windowDurationMins: 10080 },
      },
    }),
    [],
  );
  assert.deepEqual(parseCodexQuota(null), []);
  const window = {
    usedPercent: 40,
    windowMinutes: 300,
    resetsAt: "2030-01-01T00:00:00.000Z",
  };
  assert.equal(quotaRemaining(window, Date.parse(window.resetsAt)), undefined);
  assert.equal(
    quotaRemaining(
      { ...window, usedPercent: 100 },
      Date.parse(window.resetsAt) - 1,
    ),
    0,
  );
  assert.equal(
    parseCodexQuota({
      rateLimitsByLimitId: {},
      rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } },
    })[0].windows[0].usedPercent,
    10,
  );
});
test("quota probe uses an isolated provider home and a read-only account RPC with no inference or infrastructure secrets", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "quota-probe-"));
  const login = resolve(root, "subscription.json");
  writeFileSync(
    login,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "fixture-provider-only" },
      last_refresh: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  try {
    const { quota } = await readCodexQuota(
      {
        root,
        repositoryRoot: root,
        image: "installed-image",
        codexAuthFile: login,
        deliveryToken: "fixture-delivery",
      },
      async (bin, args) => {
        assert.equal(bin, "docker");
        assert.ok(args.includes("--read-only"));
        assert.ok(args.some((arg) => arg.includes("/repo,readonly")));
        assert.ok(args.includes("--cap-drop=ALL"));
        assert.ok(!args.join(" ").includes("fixture-delivery"));
        assert.ok(!args.join(" ").includes("fixture-provider-only"));
        const script = args.at(-1)!;
        assert.ok(script.includes("account/rateLimits/read"));
        assert.ok(!script.includes("turn/start"));
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            rateLimits: {
              primary: { usedPercent: 20, windowDurationMins: 300 },
            },
          }),
        };
      },
    );
    assert.equal(quota.provider, "codex");
    assert.equal(quota.buckets[0].windows[0].usedPercent, 20);
    assert.ok(quota.checkedAt);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("Claude quota reads subscription usage without refreshing the login and keeps only public windows", async () => {
  const parsed = parseClaudeQuota({
    five_hour: {
      utilization: 10,
      resets_at: "2026-10-07T23:40:00.262237+00:00",
      used_dollars: null,
    },
    seven_day: { utilization: 14, resets_at: null },
    seven_day_opus: { utilization: 3, resets_at: null },
    seven_day_sonnet: null,
    extra_usage: { is_enabled: false },
  });
  // Reports reach the application as JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), [
    {
      id: "claude",
      windows: [
        {
          usedPercent: 10,
          windowMinutes: 300,
          resetsAt: "2026-10-07T23:40:00.262Z",
        },
        { usedPercent: 14, windowMinutes: 10080 },
      ],
    },
    {
      id: "claude_opus",
      name: "Opus",
      windows: [{ usedPercent: 3, windowMinutes: 10080 }],
    },
  ]);
  assert.deepEqual(parseClaudeQuota({ five_hour: { utilization: 140 } }), []);
  const root = mkdtempSync(resolve(tmpdir(), "quota-claude-"));
  const login = resolve(root, "credentials.json");
  const config = {
    root,
    repositoryRoot: root,
    image: "installed-image",
    claudeCredentialsFile: login,
  };
  const write = (expiresAt: number) =>
    writeFileSync(
      login,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fixture-access",
          refreshToken: "fixture-refresh",
          expiresAt,
        },
      }),
    );
  try {
    write(Date.now() + 3600_000);
    const requests: [string, RequestInit][] = [];
    const quota = await readClaudeQuota(config, async (url, init) => {
      requests.push([String(url), init!]);
      return Response.json({ five_hour: { utilization: 25 } });
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0][0], "https://api.anthropic.com/api/oauth/usage");
    assert.ok(!requests[0][1].method || requests[0][1].method === "GET");
    assert.equal(
      (requests[0][1].headers as Record<string, string>).authorization,
      "Bearer fixture-access",
    );
    assert.ok(!JSON.stringify(requests).includes("fixture-refresh"));
    assert.equal(quota.provider, "claude");
    assert.equal(quota.buckets[0].windows[0].usedPercent, 25);
    write(Date.now() - 1000);
    await assert.rejects(
      readClaudeQuota(config, async () => {
        throw new Error("An expired login must not be used");
      }),
      /next Claude run/,
    );
    write(Date.now() + 3600_000);
    await assert.rejects(
      readClaudeQuota(config, async () => new Response("", { status: 401 })),
      /rejected.*401/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude quota errors preserve safe categories and discard raw provider details", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "quota-errors-"));
  const file = resolve(root, "login.json");
  const config = {
    root,
    repositoryRoot: root,
    image: "fixture",
    claudeCredentialsFile: file,
  };
  try {
    const failure = async (fetcher: typeof fetch) => {
      try {
        await readClaudeQuota(config, fetcher);
        assert.fail("expected quota failure");
      } catch (e) {
        return quotaFailureMessage(e);
      }
    };
    assert.match(
      await failure(async () => {
        throw new Error("unused");
      }),
      /missing/,
    );
    writeFileSync(file, '{"opaque-secret":');
    assert.match(
      await failure(async () => {
        throw new Error("unused");
      }),
      /invalid/,
    );
    writeFileSync(
      file,
      JSON.stringify({
        claudeAiOauth: { accessToken: {}, expiresAt: Date.now() + 3600000 },
      }),
    );
    let called = false;
    assert.match(
      await failure(async () => {
        called = true;
        return Response.json({});
      }),
      /invalid/,
    );
    assert.equal(called, false);
    writeFileSync(
      file,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "fixture-secret",
          expiresAt: Date.now() + 3600000,
        },
      }),
    );
    const errors = [
      await failure(async () => new Response("opaque-secret", { status: 401 })),
      await failure(async () => new Response("opaque-secret", { status: 403 })),
      await failure(async () => {
        throw new TypeError("opaque-secret");
      }),
      await failure(async () => {
        throw new DOMException("opaque-secret", "TimeoutError");
      }),
      await failure(async () => new Response("opaque-secret", { status: 503 })),
      await failure(async () => new Response("opaque-secret", { status: 200 })),
    ];
    for (const pattern of [
      /401/,
      /403/,
      /Cannot reach/,
      /timed out/,
      /failed.*503/,
      /invalid quota/,
    ])
      assert.match(errors.shift()!, pattern);
    const safe = await failure(
      async () => new Response("opaque-secret", { status: 401 }),
    );
    assert.equal(publicQuotaFailure(safe), safe);
    assert.doesNotMatch(publicQuotaFailure("opaque-secret"), /opaque-secret/);
    assert.equal(
      quotaFailureMessage(new Error("opaque-secret")),
      "Quota refresh failed",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("a limited model waits for the latest exhausted window that applies to it", () => {
  const now = Date.parse("2026-10-14T19:23:00Z");
  const quota = {
    id: "claude",
    createdAt: "",
    updatedAt: "",
    provider: "claude" as const,
    buckets: parseClaudeQuota({
      five_hour: { utilization: 100, resets_at: "2026-10-14T22:29:00Z" },
      seven_day: { utilization: 60, resets_at: "2026-10-18T10:00:00Z" },
      seven_day_opus: { utilization: 100, resets_at: "2026-10-16T08:00:00Z" },
      seven_day_sonnet: { utilization: 100, resets_at: "2026-10-19T08:00:00Z" },
    }),
  };
  assert.equal(
    limitResetAt(quota, { harness: "claude", model: "opus" }, now),
    "2026-10-16T08:00:00.000Z",
  );
  assert.equal(
    limitResetAt(quota, { harness: "claude", model: "claude-haiku-5-5" }, now),
    "2026-10-14T22:29:00.000Z",
  );
  assert.equal(
    limitResetAt(quota, { harness: "codex", model: "opus" }, now),
    undefined,
  );
  assert.equal(
    limitResetAt(
      quota,
      { harness: "claude", model: "claude-haiku-5-5" },
      Date.parse("2026-10-15T00:00:00Z"),
    ),
    undefined,
  );
});

test("quotas say when they next change on their own: countdown minutes, reset and staleness", () => {
  const now = Date.parse("2026-01-01T00:00:00Z"),
    quota = {
      id: "codex",
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      provider: "codex" as const,
      checkedAt: new Date(now - 4 * 60_000).toISOString(),
      buckets: [
        {
          id: "codex",
          windows: [
            {
              usedPercent: 90,
              windowMinutes: 300,
              resetsAt: new Date(now + 90_500).toISOString(),
            },
          ],
        },
      ],
    };
  // 1.5 minutes left shows "2m" until 1 minute is left.
  assert.equal(quotaNextChange([quota], now), now + 30_500);
  const minuteLeft = now + 30_500;
  assert.equal(quotaResetIn(quota.buckets[0].windows[0], minuteLeft), "1m");
  // Then the snapshot goes out of date, and the window resets after it.
  assert.equal(quotaNextChange([quota], minuteLeft), now + 60_000 + 1);
  assert.equal(quotaStale(quota, now + 60_000), false);
  assert.equal(quotaStale(quota, now + 60_000 + 1), true);
  assert.equal(quotaNextChange([quota], now + 60_000 + 1), now + 90_500);
  assert.equal(
    quotaRemaining(quota.buckets[0].windows[0], now + 90_500),
    undefined,
  );
  assert.equal(quotaNextChange([quota], now + 90_500), undefined);
  assert.equal(quotaNextChange(undefined, now), undefined);
  // "3d 4h" turns "3d 3h" once 3d 3h 59m remain, not every minute.
  const weekly = {
    ...quota,
    checkedAt: undefined,
    buckets: [
      {
        id: "codex",
        windows: [
          {
            usedPercent: 10,
            windowMinutes: 10080,
            resetsAt: new Date(
              now + 3 * 86_400_000 + 4.5 * 3_600_000,
            ).toISOString(),
          },
        ],
      },
    ],
  };
  assert.equal(quotaNextChange([weekly], now), now + 31 * 60_000);
  assert.equal(quotaStale({ ...quota, error: "Failed" }, now), true);
});

test("a quota change due between rendering and scheduling updates at once", () => {
  const now = Date.parse("2026-01-01T00:00:00Z"),
    quota = {
      id: "codex",
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      provider: "codex" as const,
      // Goes out of date 1 ms after it was rendered.
      checkedAt: new Date(now - 5 * 60_000).toISOString(),
      buckets: [{ id: "codex", windows: [] }],
    };
  assert.equal(quotaStale(quota, now), false);
  // Scheduled 5 ms later, from the moment it was shown: due now.
  assert.equal(quotaUpdateDelay([quota], now, now + 5), 0);
  // Sampled again instead, nothing would be left to schedule.
  assert.equal(quotaUpdateDelay([quota], now + 5, now + 5), undefined);
  assert.equal(quotaUpdateDelay([quota], now - 999, now - 999), 1_000);
});

test("a provider's main quota is its own, else the one its harness names, else its first", () => {
  const main = (
    provider: "codex" | "claude" | "antigravity",
    ...buckets: { id: string; name?: string }[]
  ) =>
    mainQuotaBucket({
      id: provider,
      createdAt: "",
      updatedAt: "",
      provider,
      buckets: buckets.map((b) => ({ ...b, windows: [] })),
    })?.id;
  const opus = { id: "claude_opus", name: "Opus" };
  const mixed = { id: "claude-and-gpt-models", name: "Claude and GPT models" };
  const gemini = { id: "gemini-models", name: "Gemini Models" };
  assert.equal(main("claude", opus, { id: "claude" }), "claude");
  assert.equal(main("antigravity", mixed, gemini), "gemini-models");
  assert.equal(main("antigravity", mixed), "claude-and-gpt-models");
  assert.equal(main("codex"), undefined);
  assert.equal(mainQuotaBucket(undefined), undefined);
});

test("a model's remaining quota is its tightest applicable limit", () => {
  const now = Date.now();
  const quota = (
    provider: "codex" | "claude" | "antigravity",
    buckets: [id: string, name: string | undefined, ...used: number[]][],
  ) => ({
    id: provider,
    createdAt: "",
    updatedAt: "",
    provider,
    buckets: buckets.map(([id, name, ...used]) => ({
      id,
      name,
      windows: used.map((usedPercent) => ({
        usedPercent,
        windowMinutes: 300,
      })),
    })),
  });
  const left = (q: ReturnType<typeof quota>, model: string) =>
    modelQuotaRemaining(q, { harness: q.provider, model }, now);
  const claude = quota("claude", [
    ["claude", undefined, 10, 30],
    ["claude_opus", "Opus", 80],
  ]);
  assert.equal(left(claude, "opus"), 20);
  assert.equal(left(claude, "sonnet"), 70);
  const agy = quota("antigravity", [
    ["claude-and-gpt-models", "Claude and GPT models", 5],
    ["gemini-models", "Gemini Models", 60],
  ]);
  Object.assign(agy.buckets[0], { models: ["claude", "gpt"] });
  Object.assign(agy.buckets[1], { models: ["gemini"] });
  assert.equal(left(agy, "gemini-4-hydrogen"), 40);
  assert.equal(left(agy, "claude-sonnet"), 95);
  assert.equal(left(agy, "unlisted"), 40);
  const codex = quota("codex", [
    ["codex", undefined, 25],
    ["codex_spark", "GPT-Codex-Spark", 100],
  ]);
  assert.equal(left(codex, "gpt-codex"), 75);
  assert.equal(left(quota("codex", []), "gpt"), undefined);
  // A window that reset since the report counts as unused.
  codex.buckets[0].windows = [
    {
      usedPercent: 100,
      windowMinutes: 300,
      resetsAt: new Date(now - 1000).toISOString(),
    } as (typeof codex.buckets)[0]["windows"][0],
  ];
  assert.equal(left(codex, "gpt-codex"), 100);
});

test("a review weighs half a coding turn, and tests nothing", () => {
  const quota = (provider: "codex" | "claude", usedPercent: number) => ({
    id: provider,
    createdAt: "",
    updatedAt: "",
    provider,
    buckets: [{ id: provider, windows: [{ usedPercent, windowMinutes: 300 }] }],
  });
  const pick = (kind: "turn" | "review" | "test") =>
    balancedModel(
      [
        { harness: "codex", model: "a" },
        { harness: "claude", model: "b" },
      ],
      [quota("codex", 0), quota("claude", 47)],
      [{ harness: "codex", kind }],
    )?.harness;
  // 100% over one turn is 50, over one review 67, against 53.
  assert.equal(pick("turn"), "claude");
  assert.equal(pick("review"), "codex");
  assert.equal(pick("test"), "codex");
});
