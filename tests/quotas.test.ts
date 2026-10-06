import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parseCodexQuota, readCodexQuota } from "../server/quotas.ts";
import { quotaRemaining, quotaWindowLabel } from "../shared/quotas.ts";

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
    const quota = await readCodexQuota(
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
