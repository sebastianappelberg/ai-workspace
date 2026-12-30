// Banked quota resets. Nothing here reaches a provider: every redeem is faked.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createApp } from "../server/app.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import { WorkerGateway, type Gateway } from "../server/gateway.ts";
import {
  parseClaudeResets,
  parseCodexResets,
  readClaudeQuota,
  readClaudeResets,
  readCodexQuota,
  useClaudeReset,
  useCodexReset,
} from "../server/quotas.ts";
import { Store } from "../server/store.ts";
import {
  quotaNextChange,
  quotaResets,
  quotaStale,
  resetRetryable,
  resetUsable,
} from "../shared/quotas.ts";
import type { BankedResets } from "../shared/quotas.ts";
import type { QuotaResetOutcome } from "../shared/types.ts";
import { finish, setup } from "./domain-fixture.ts";

const now = Date.parse("2027-01-01T00:00:00Z");
const day = 86_400;
const requestId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";

const minute = 60_000;
/** Until when a parsed reading offers its reset, by the shared check: it is
 * current throughout, so only a known time limit ends the offer. */
function offered(resets: BankedResets | undefined, at: number) {
  const checkedAt = new Date(at).toISOString();
  return resetUsable(
    {
      id: "codex",
      createdAt: "",
      updatedAt: "",
      provider: "codex",
      buckets: [],
      checkedAt,
      resets: resets && { ...resets, checkedAt, offer: "shown" },
    },
    at,
  );
}

test("Codex resets: count, next expiry and use, with anything unexpected unknown", () => {
  const credit = (id: string, days: number | null, more = {}) => ({
    id,
    status: "available",
    resetType: "codexRateLimits",
    grantedAt: now / 1000 - 30 * day,
    expiresAt: days === null ? null : now / 1000 + days * day,
    title: "private",
    description: null,
    // Not in the schema: ignored.
    addedLater: 1,
    ...more,
  });
  const parse = (rateLimitResetCredits: unknown) =>
    parseCodexResets({ rateLimitResetCredits }, now);
  assert.deepEqual(
    parse({
      availableCount: 2,
      credits: [credit("late", 20), credit("soon", 11)],
    }),
    {
      available: 2,
      expiresAt: "2027-01-12T00:00:00.000Z",
      usable: true,
      useBy: "2027-01-12T00:00:00.000Z",
      ref: "soon",
    },
  );
  // Fewer listed than counted: the next expiry is not known, only the one of
  // the reset to use.
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(parse({ availableCount: 3, credits: [credit("a", 11)] })),
    ),
    { available: 3, usable: true, useBy: "2027-01-12T00:00:00.000Z", ref: "a" },
  );
  assert.equal(parse({ availableCount: 1, credits: null })?.usable, true);
  assert.equal(
    parse({ availableCount: 1, credits: [credit("a", null)] })?.expiresAt,
    undefined,
  );
  // Rows of other kinds are left out of what can be used.
  assert.deepEqual(
    parse({
      availableCount: 2,
      credits: [
        credit("used", 1, { status: "redeemed" }),
        credit("other", 2, { resetType: "unknown" }),
        credit("a", 11),
      ],
    }),
    {
      available: 2,
      expiresAt: undefined,
      usable: true,
      useBy: "2027-01-12T00:00:00.000Z",
      ref: "a",
    },
  );
  // Each field as the installed Codex's schema has it: required or not, and
  // values it can't have.
  for (const [field, required, wrong] of [
    ["id", true, [7, ""]],
    ["status", true, ["new", 1]],
    ["resetType", true, ["new", 1]],
    ["grantedAt", true, ["1", 1.5, true]],
    ["expiresAt", false, ["1", 1.5, true]],
    ["title", false, [42, {}, false]],
    ["description", false, [42, {}, false]],
  ] as const) {
    const known = (value: unknown) =>
      !!parse({
        availableCount: 1,
        credits: [credit("a", 11, { [field]: value })],
      });
    for (const absent of [undefined, null])
      assert.equal(known(absent), !required, `${field} ${absent}`);
    for (const value of wrong) assert.equal(known(value), false, field);
  }
  for (const [field, required, wrong] of [
    ["availableCount", true, ["1", 1.5, true, -1]],
    ["credits", false, ["bad", {}, 1, false]],
  ] as const) {
    const known = (value: unknown) =>
      !!parse({
        availableCount: 1,
        credits: [credit("a", 11)],
        addedLater: 1,
        [field]: value,
      });
    for (const absent of [undefined, null])
      assert.equal(known(absent), !required, `${field} ${absent}`);
    for (const value of wrong) assert.equal(known(value), false, field);
  }
  // Until when the reset to use is offered, however much is listed.
  const at = (ms: number) => (now + ms) / 1000;
  for (const [availableCount, credits, until] of [
    [1, [credit("a", 0, { expiresAt: at(minute) })], minute],
    [2, [credit("a", 0, { expiresAt: at(minute) })], minute],
    [3, [credit("b", 9), credit("a", 0, { expiresAt: at(minute) })], minute],
    [2, [credit("a", null)], Infinity],
    [1, null, Infinity],
  ] as const) {
    const resets = parse({ availableCount, credits });
    assert.equal(offered(resets, now + minute - 1), true);
    assert.equal(offered(resets, now + minute), until > minute);
  }
  // A clock a little ahead contradicts nothing.
  const granted = (ms: number) =>
    parse({
      availableCount: 1,
      credits: [credit("a", 11, { grantedAt: at(ms) })],
    });
  assert.equal(granted(5 * minute)?.usable, true);
  assert.equal(granted(5 * minute + 1000), undefined);
  assert.equal(parse({ availableCount: 0, credits: [] })?.available, 0);
  for (const bad of [
    undefined,
    null,
    "1",
    {},
    { availableCount: null },
    { availableCount: "1" },
    { availableCount: -1 },
    { availableCount: 1.5 },
    { availableCount: { toString: 0 } },
    // A list that makes no sense isn't a list left out.
    { availableCount: 1, credits: "bad" },
    { availableCount: 1, credits: {} },
    { availableCount: 1, credits: [null] },
    { availableCount: 1, credits: [credit("a", 11, { id: 7 })] },
    { availableCount: 1, credits: [credit("a", 11, { status: null })] },
    { availableCount: 1, credits: [credit("a", 11, { expiresAt: "soon" })] },
    { availableCount: 1, credits: [credit("", 11)] },
    { availableCount: 1, credits: [credit("a", 11, { status: "new" })] },
    { availableCount: 1, credits: [credit("a", 11, { resetType: "new" })] },
    { availableCount: 1, credits: [credit("a", 11, { grantedAt: "x" })] },
    { availableCount: 1, credits: [credit("a", 11, { expiresAt: 0 })] },
    // Values that contradict each other.
    { availableCount: 0, credits: [credit("a", 11)] },
    { availableCount: 0, credits: [credit("a", 11, { resetType: "unknown" })] },
    { availableCount: 1, credits: [credit("a", 11), credit("b", 11)] },
    { availableCount: 2, credits: [credit("a", 11), credit("a", 11)] },
    { availableCount: 1, credits: [] },
    { availableCount: 1, credits: [credit("a", 11, { status: "redeeming" })] },
    { availableCount: 1, credits: [credit("a", 11, { resetType: "unknown" })] },
    { availableCount: 1, credits: [credit("a", -1)] },
    {
      availableCount: 1,
      credits: [credit("a", 11, { grantedAt: now / 1000 + 12 * day })],
    },
  ])
    assert.equal(parse(bad), undefined);
  assert.equal(parseCodexResets(null), undefined);
});

const grant = (more = {}) => ({
  id: "launch-1",
  resets_left: 1,
  resets_total: 1,
  starts_at: "2026-12-01T00:00:00Z",
  ends_at: "2027-01-12T00:00:00Z",
  paused: false,
  usable_now: true,
  use_requires_limit: true,
  ...more,
});
const block = (more = {}) => ({
  cedar_ember: {
    eligible: true,
    ineligible_reason: null,
    at_limit: true,
    next_grant_id: "launch-1",
    grants: [grant()],
    ...more,
  },
});
test("Claude resets: only an eligible, well-formed answer is known, and only a usable grant is offered", () => {
  const parse = (more?: object) => parseClaudeResets(block(more), now);
  assert.deepEqual(parse(), {
    available: 1,
    expiresAt: "2027-01-12T00:00:00.000Z",
    usable: true,
    useBy: "2027-01-12T00:00:00.000Z",
    ref: "launch-1",
  });
  // Every field that is known: whether an answer without it still is, and
  // whether its reset is then offered.
  for (const [field, known, usable] of [
    ["id", false, false],
    ["resets_left", false, false],
    ["resets_total", true, true],
    ["starts_at", true, true],
    ["ends_at", true, true],
    ["paused", true, true],
    ["usable_now", true, false],
    ["use_requires_limit", true, true],
  ] as const)
    for (const absent of [undefined, null]) {
      const resets = parse({ grants: [grant({ [field]: absent })] });
      assert.equal(!!resets, known, field);
      assert.equal(resets?.usable ?? false, usable, field);
    }
  // Until when the next grant is offered.
  const at = (ms: number) => new Date(now + ms).toISOString();
  for (const [ends_at, until] of [
    [at(minute), minute],
    [null, Infinity],
  ] as const) {
    const resets = parse({ grants: [grant({ ends_at })] });
    assert.equal(resets?.useBy, ends_at ?? undefined);
    assert.equal(offered(resets, now + minute - 1), true);
    assert.equal(offered(resets, now + minute), until > minute);
  }
  assert.equal(parse({ grants: [], next_grant_id: null })?.available, 0);
  for (const unusable of [
    { at_limit: false },
    { next_grant_id: null },
    { grants: [grant({ usable_now: false })] },
    { grants: [grant({ usable_now: undefined })] },
    { at_limit: undefined },
    { grants: [grant({ paused: true, usable_now: false })] },
    {
      next_grant_id: null,
      grants: [grant({ resets_left: 0, usable_now: false })],
    },
    {
      grants: [grant({ ends_at: "2026-12-31T00:00:00Z", usable_now: false })],
    },
  ])
    assert.equal(parse(unusable)?.usable, false, JSON.stringify(unusable));
  assert.equal(
    parse({ at_limit: false, grants: [grant({ use_requires_limit: false })] })
      ?.usable,
    true,
  );
  // Optional fields left out contradict nothing.
  assert.equal(
    parse({
      ineligible_reason: undefined,
      grants: [
        {
          id: "launch-1",
          resets_left: 2,
          resets_total: null,
          usable_now: true,
        },
      ],
    })?.usable,
    true,
  );
  for (const unknown of [
    // Values that contradict each other.
    { ineligible_reason: "surface" },
    { next_grant_id: "launch-2" },
    { grants: [] },
    { grants: [grant(), grant()] },
    { grants: [grant({ resets_left: 2, resets_total: 1 })] },
    { grants: [grant({ resets_left: 2, resets_total: 0 })] },
    { grants: [grant({ starts_at: "2027-01-13T00:00:00Z" })] },
    { grants: [grant({ starts_at: "2027-01-02T00:00:00Z" })] },
    { grants: [grant({ ends_at: "2026-12-31T00:00:00Z" })] },
    { grants: [grant({ paused: true })] },
    { grants: [grant({ resets_left: 0 })] },
    { grants: [grant({ resets_left: 0, usable_now: false })] },
    // Wrong types and values.
    { grants: [grant({ resets_total: "1" })] },
    { grants: [grant({ resets_left: 0.5 })] },
    { grants: [grant({ starts_at: 1 })] },
    { grants: [grant({ ends_at: "2027-01-12T00:00:00+99:99" })] },
    { eligible: false, ineligible_reason: "surface", grants: [] },
    { eligible: undefined },
    { grants: undefined },
    { grants: [grant(), null] },
    { grants: [grant({ resets_left: "1" })] },
    { grants: [grant({ ends_at: "soon" })] },
    { grants: [grant({ ends_at: "1" })] },
    { grants: [grant({ paused: "false" })] },
    { grants: [grant({ usable_now: "true" })] },
    { grants: [grant({ use_requires_limit: 0 })] },
    { at_limit: "true" },
    { next_grant_id: 1 },
    { grants: [grant({ id: "../x" })] },
  ])
    assert.equal(parse(unknown), undefined, JSON.stringify(unknown));
  for (const value of [null, {}, { cedar_ember: null }, { cedar_ember: [] }])
    assert.equal(parseClaudeResets(value, now), undefined);
});

const account = "44444444-4444-4444-8444-444444444444";
const organization = "33333333-3333-4333-8333-333333333333";
const claudeProfile = (user = account) =>
  Response.json({
    account: { uuid: user, email: "private@example.com" },
    organization: { uuid: organization },
  });
const codexAuth = (user = "user-1", workspace = "workspace-1") =>
  JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: `h.${Buffer.from(JSON.stringify({ sub: user })).toString("base64url")}.s`,
      account_id: workspace,
    },
    last_refresh: new Date().toISOString(),
  });
function workerConfig(t: TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), "quota-resets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = {
    root,
    repositoryRoot: root,
    image: "installed-image",
    codexAuthFile: resolve(root, "codex.json"),
    claudeCredentialsFile: resolve(root, "claude.json"),
  };
  writeFileSync(config.codexAuthFile, codexAuth());
  writeFileSync(
    config.claudeCredentialsFile,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "fixture-claude",
        expiresAt: Date.now() + 3_600_000,
      },
    }),
  );
  return config;
}

test("Claude resets are read apart from the quota, as the installed version, and any failure is unknown", async (t) => {
  const config = workerConfig(t);
  // The quota reading asks for nothing else, so nothing can hold it up.
  const urls: string[] = [];
  const quota = await readClaudeQuota(config, async (url) => {
    urls.push(String(url));
    return Response.json({ five_hour: { utilization: 25 } });
  });
  assert.equal(quota.buckets[0].windows[0].usedPercent, 25);
  assert.deepEqual(urls, ["https://api.anthropic.com/api/oauth/usage"]);

  const agents: unknown[] = [];
  const ends_at = new Date(Date.now() + 1e9).toISOString();
  const good = () =>
    Response.json(block({ grants: [grant({ ends_at, starts_at: null })] }));
  const read = (resets: () => Response, profile = () => claudeProfile()) =>
    readClaudeResets(config, "2.1.358", async (url, init) => {
      agents.push((init!.headers as Record<string, string>)["user-agent"]);
      return String(url).endsWith("/oauth/profile") ? profile() : resets();
    });
  const lost = () => {
    throw new TypeError("network");
  };
  for (const failed of [
    await read(() => new Response("no", { status: 500 })),
    await read(() => new Response("not json")),
    await read(lost),
    // Without knowing whose resets they are, none can be offered.
    await read(good, lost),
    await read(good, () => Response.json({})),
    await readClaudeResets(config, undefined, lost),
  ]) {
    assert.equal(failed.resets, undefined);
    assert.ok(failed.checkedAt);
  }
  const { resets } = await read(good);
  assert.equal(resets?.available, 1);
  assert.match(resets.login, /^[0-9a-f]{64}$/);
  assert.equal((await read(good)).resets?.login, resets.login);
  assert.notEqual(
    (await read(good, () => claudeProfile(otherId))).resets?.login,
    resets.login,
  );
  assert.ok(agents.every((a) => a === "claude-cli/2.1.358 (external, cli)"));
});

/** Runs the container's own command here, with a fake `codex` on the path. */
function fakeCodex(root: string, answers: string) {
  writeFileSync(
    resolve(root, "codex"),
    `#!/usr/bin/env python3
import json, sys
for line in sys.stdin:
 m = json.loads(line)
 if m.get("id") == 1: print(json.dumps({"id":1,"result":{}}), flush=True)
 if m.get("id") == 2:
  open(${JSON.stringify(resolve(root, "calls"))}, "a").write(line)
${answers}
`,
    { mode: 0o755 },
  );
  return async (_bin: string, args: string[]) => {
    if (args[0] !== "run") return { code: 0, stdout: "", stderr: "" };
    const at = args.indexOf("python3");
    const run = spawnSync("python3", args.slice(at + 1), {
      encoding: "utf8",
      env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
    });
    return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
  };
}

test("the Codex probe reports resets without private fields, and redeems with the attempt's id", async (t) => {
  const config = workerConfig(t);
  const reply = (result: string) =>
    `  print(json.dumps({"id":2,"result":${result}}), flush=True)`;
  let runner = fakeCodex(
    config.root,
    reply(
      `{"accountId":"private","rateLimits":{"primary":{"usedPercent":20,"windowDurationMins":300}},"rateLimitResetCredits":{"availableCount":1,"credits":[{"id":"c1","status":"available","resetType":"codexRateLimits","grantedAt":1,"title":"private","description":"private"}]}}`,
    ),
  );
  const started = Date.now();
  const { quota, resets } = await readCodexQuota(config, async (bin, args) => {
    const result = await runner(bin, args);
    assert.ok(!result.stdout.includes("private"));
    await new Promise((r) => setTimeout(r, 20));
    return result;
  });
  assert.equal(resets.resets?.ref, "c1");
  // A reading counts from its start: a reset used while it ran may not show.
  assert.ok(Date.parse(resets.checkedAt) >= started);
  assert.ok(
    Date.parse(resets.checkedAt) + 20 <= Date.parse(quota.checkedAt!) + 1,
  );
  const { login } = resets.resets!;
  assert.match(login, /^[0-9a-f]{64}$/);
  // Resets that make no sense leave the reading as it was.
  for (const bad of [
    `[7]`,
    `{"availableCount":1,"credits":"bad"}`,
    `{"availableCount":{"toString":0}}`,
    ...["title", "description"].map(
      (field) =>
        `{"availableCount":1,"credits":[{"id":"c1","status":"available","resetType":"codexRateLimits","grantedAt":1,"${field}":42}]}`,
    ),
  ]) {
    runner = fakeCodex(
      config.root,
      reply(
        `{"rateLimits":{"primary":{"usedPercent":20,"windowDurationMins":300}},"rateLimitResetCredits":${bad}}`,
      ),
    );
    const plain = await readCodexQuota(config, runner);
    assert.equal(plain.resets.resets, undefined, bad);
    assert.equal(plain.quota.buckets.length, 1);
  }

  let sendBefore = Date.now() + 60_000;
  const redeem = (answers: string) =>
    useCodexReset(
      config,
      { requestId, ref: "c1", login, sendBefore },
      fakeCodex(config.root, answers),
    );
  for (const [outcome, expected] of [
    ["reset", "used"],
    ["alreadyRedeemed", "used"],
    ["nothingToReset", "not_needed"],
    ["noCredit", "unavailable"],
    ["surprise", "unclear"],
  ])
    assert.equal(await redeem(reply(`{"outcome":"${outcome}"}`)), expected);
  assert.deepEqual(
    JSON.parse(
      readFileSync(resolve(config.root, "calls"), "utf8")
        .trim()
        .split("\n")
        .at(-1)!,
    ),
    {
      id: 2,
      method: "account/rateLimitResetCredit/consume",
      params: { idempotencyKey: requestId, creditId: "c1" },
    },
  );
  // Asked without an answer is unclear; never asked is not.
  assert.equal(await redeem("  sys.exit(1)"), "unclear");
  assert.equal(
    await useCodexReset(
      config,
      { requestId, login, sendBefore },
      async (_bin, args) => {
        if (args[0] === "run") throw new Error("lost");
        return { code: 0, stdout: "", stderr: "" };
      },
    ),
    "unclear",
  );
  // Signed in as anyone else since, nobody is asked.
  const calls = () => readFileSync(resolve(config.root, "calls"), "utf8");
  const asked = calls();
  // Its time runs out while the container starts: the probe sends nothing.
  sendBefore = Date.now() + 200;
  const late = fakeCodex(config.root, reply(`{"outcome":"reset"}`));
  assert.equal(
    await useCodexReset(
      config,
      { requestId, ref: "c1", login, sendBefore },
      async (bin, args) => {
        if (args[0] === "run") {
          assert.ok(Date.now() < sendBefore);
          await new Promise((r) => setTimeout(r, 250));
        }
        return late(bin, args);
      },
    ),
    "not_sent",
  );
  assert.equal(calls(), asked);
  sendBefore = Date.now() + 60_000;
  for (const other of [
    codexAuth("user-2"),
    codexAuth("user-1", "workspace-2"),
  ]) {
    writeFileSync(config.codexAuthFile, other);
    assert.equal(await redeem(reply(`{"outcome":"reset"}`)), "not_sent");
  }
  assert.equal(calls(), asked);
  rmSync(config.codexAuthFile);
  assert.equal(
    await useCodexReset(config, { requestId, login, sendBefore }, runner),
    "not_sent",
  );
});

test("a Claude reset is asked for once, and only a lost answer is unclear", async (t) => {
  const config = workerConfig(t);
  const { login } = (
    await readClaudeResets(config, "2.1.358", async (url) =>
      String(url).endsWith("/oauth/profile")
        ? claudeProfile()
        : Response.json(block({ grants: [], next_grant_id: null })),
    )
  ).resets!;
  const posts: [string, any][] = [];
  const use = (
    answer: () => Response,
    profile: () => Response | Promise<Response> = () => claudeProfile(),
    ref: string | undefined = "launch-1",
    sendBefore = Date.now() + 60_000,
  ) =>
    useClaudeReset(
      config,
      { requestId, ref, login, sendBefore },
      "2.1.358",
      async (url, init) => {
        if (String(url).endsWith("/oauth/profile")) return profile();
        posts.push([String(url), JSON.parse(String(init!.body))]);
        return answer();
      },
    );
  for (const [result, expected] of [
    ["reset", "used"],
    ["already_used", "already_used"],
    ["not_limited", "not_needed"],
    ["cooldown", "unavailable"],
    ["ineligible", "unavailable"],
    ["unavailable", "unavailable"],
    ["surprise", "unclear"],
  ])
    assert.equal(await use(() => Response.json({ result })), expected);
  assert.deepEqual(posts[0], [
    `https://api.anthropic.com/api/organizations/${organization}/reset_rate_limits`,
    { program: "cedar_ember", grant_id: "launch-1", request_id: requestId },
  ]);
  assert.equal(
    await use(() => new Response("", { status: 429 })),
    "unavailable",
  );
  assert.equal(await use(() => new Response("", { status: 502 })), "unclear");
  assert.equal(
    await use(() => {
      throw new DOMException("late", "TimeoutError");
    }),
    "unclear",
  );
  const sent = posts.length;
  const unused = () => Response.json({ result: "reset" });
  assert.equal(
    await use(unused, () => new Response("", { status: 401 })),
    "not_sent",
  );
  assert.equal(
    await use(unused, () =>
      Response.json({ organization: { uuid: "../../x" } }),
    ),
    "not_sent",
  );
  // Signed in to another subscription since.
  assert.equal(await use(unused, () => claudeProfile(otherId)), "not_sent");
  assert.equal(
    await useClaudeReset(
      config,
      { requestId, login, sendBefore: Infinity },
      "2.1.358",
      async () => unused(),
    ),
    "not_sent",
  );
  // Its time runs out during the profile lookup.
  const slow = async () => {
    await new Promise((r) => setTimeout(r, 120));
    return claudeProfile();
  };
  assert.equal(
    await use(unused, slow, "launch-1", Date.now() + 100),
    "not_sent",
  );
  assert.equal(posts.length, sent);
});

const config = {
  origin: "http://localhost:3080",
  devAuth: true,
  workerToken: "worker-test-secret",
  dataDir: "/tmp/test",
};
const ownerHeaders = {
  cookie: `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken)}`,
  origin: config.origin,
  "content-type": "application/json",
};
function application(
  provider: "codex" | "claude" = "claude",
  store = new Store(),
) {
  const calls: Parameters<NonNullable<Gateway["useReset"]>>[0][] = [];
  let answer: () => Promise<QuotaResetOutcome> = async () => "used";
  const gateway: Gateway = {
    call: async () => ({}),
    useReset: (input) => {
      calls.push(input);
      return answer().then((outcome) => ({ outcome }));
    },
  };
  const app = createApp(store, config, gateway);
  const post = (path: string, body: object) =>
    app.request(`/api/worker/${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.workerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ provider, ...body }),
    });
  const report = async (
    resets?: object,
    checkedAt = new Date().toISOString(),
  ) => {
    await post("quotas", {
      buckets: [
        { id: provider, windows: [{ usedPercent: 100, windowMinutes: 300 }] },
      ],
      checkedAt: new Date().toISOString(),
    });
    assert.equal(
      (await post("quota-resets", { checkedAt, resets })).status,
      200,
    );
  };
  const state = async () =>
    (await (await app.request("/api/state", { headers: ownerHeaders })).json())
      .quotas[0];
  /** Confirms what `offer` stands for: what is shown now, unless given. */
  const use = async (
    id: string,
    headers: Record<string, string> = ownerHeaders,
    offer?: string,
  ) =>
    app.request(`/api/subscriptions/${provider}/quota-reset`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requestId: id,
        offer: offer ?? (await state())?.resets?.offer,
      }),
    });
  return {
    store,
    calls,
    report,
    use,
    state,
    answers: (fn: typeof answer) => (answer = fn),
  };
}
const login = "a".repeat(64);
const usable = { available: 2, usable: true, ref: "launch-1", login };
const soon = () => new Date(Date.now() + 1000).toISOString();

test("only the owner uses a reset, only while one is known to be usable, and one request once", async () => {
  const { calls, report, use, state } = application();
  assert.equal((await use(requestId)).status, 409);
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  await report(usable, ago(3_600_000));
  assert.equal((await use(requestId)).status, 409);
  await report(undefined, ago(3000));
  assert.equal((await use(requestId)).status, 409);
  await report({ ...usable, usable: false }, ago(2000));
  assert.equal((await use(requestId)).status, 409);
  await report(usable, ago(1000));
  const json = { "content-type": "application/json", origin: config.origin };
  assert.equal((await use(requestId, json)).status, 401);
  assert.equal(
    (
      await use(requestId, {
        ...json,
        authorization: `Bearer ${config.workerToken}`,
      })
    ).status,
    401,
  );
  assert.equal(
    (await use(requestId, { ...ownerHeaders, origin: "http://evil.example" }))
      .status,
    403,
  );
  assert.equal((await use("not-an-id")).status, 400);
  assert.equal(calls.length, 0);
  const replies = await Promise.all([use(requestId), use(requestId)]);
  assert.deepEqual(
    replies.map((r) => r.status),
    [200, 200],
  );
  assert.equal((await use(requestId)).status, 200);
  const shown = await state();
  assert.deepEqual(calls, [
    {
      provider: "claude",
      requestId,
      ref: "launch-1",
      login,
      sendBefore: Date.parse(shown.resetAttempt.at) + 9 * 60_000,
    },
  ]);
  assert.equal(shown.resetAttempt.status, "used");
  assert.ok(!JSON.stringify(shown).includes("launch-1"));
  assert.ok(!JSON.stringify(shown).includes(login));
  // Another needs a reading taken since.
  assert.equal((await use(otherId)).status, 409);
  await report({ ...usable, available: 1 }, soon());
  assert.equal((await use(otherId)).status, 200);
  assert.equal(calls.length, 2);
  // A reading without them makes resets unknown again, not the old count.
  await report(undefined, soon());
  assert.equal((await state()).resets, undefined);
});

test("an unclear attempt repeats only with its own id and reset, also after a restart", async () => {
  const first = application();
  await first.report(usable);
  first.answers(() => new Promise(() => {}));
  void first.use(requestId);
  while (!first.calls.length) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await first.state()).resetAttempt.status, "pending");
  assert.equal((await first.use(otherId)).status, 409);

  const { store, calls, report, use, state, answers } = application(
    "claude",
    first.store,
  );
  assert.equal((await state()).resetAttempt.status, "unclear");
  await report({ ...usable, ref: "launch-2" }, soon());
  assert.equal((await use(otherId)).status, 409);
  // A refusal now says nothing of the first try.
  answers(async () => "not_needed");
  assert.equal((await (await use(requestId)).json()).status, "unclear");
  answers(async () => "used");
  assert.equal((await (await use(requestId)).json()).status, "used");
  assert.deepEqual(
    calls.map((c) => [c.requestId, c.ref]),
    [
      [requestId, "launch-1"],
      [requestId, "launch-1"],
    ],
  );
  // Too old to repeat safely: a new reading may offer a new, separate use.
  const record = store.require("quotaResets", "claude");
  store.put("quotaResets", {
    ...record,
    attempts: [
      {
        ...record.attempts![0],
        status: "unclear",
        at: new Date(Date.now() - 3_600_000).toISOString(),
      },
    ],
  });
  assert.equal((await use(requestId)).status, 409);
  await report(usable, soon());
  assert.equal((await use(otherId)).status, 200);
  assert.equal(calls.at(-1)!.requestId, otherId);
});

test("an old request is never taken for a new use once others followed", async () => {
  const { store, calls, report, use, state } = application();
  const third = "55555555-5555-4555-8555-555555555555";
  await report({ ...usable, ref: "first" });
  await use(requestId);
  await report({ ...usable, ref: "second" }, soon());
  await use(otherId);
  await report({ ...usable, ref: "third" }, soon());
  assert.equal((await (await use(requestId)).json()).status, "used");
  // Unclear and too old to repeat, it is refused rather than sent anew.
  const record = store.require("quotaResets", "claude");
  store.put("quotaResets", {
    ...record,
    attempts: record.attempts!.map((a) => ({
      ...a,
      status: "unclear" as const,
      at: new Date(Date.now() - 3_600_000).toISOString(),
    })),
  });
  assert.equal((await use(requestId)).status, 409);
  assert.equal((await use(third)).status, 200);
  assert.deepEqual(
    calls.map((c) => [c.requestId, c.ref]),
    [
      [requestId, "first"],
      [otherId, "second"],
      [third, "third"],
    ],
  );
  assert.equal((await state()).resetAttempt.id, third);
});

test("a repeat names the subscription it was confirmed for, whoever is signed in now", async () => {
  const { calls, report, use, answers } = application();
  await report(usable);
  answers(async () => "unclear");
  await use(requestId);
  await report({ ...usable, login: "b".repeat(64) }, soon());
  assert.equal((await use(otherId)).status, 409);
  answers(async () => "not_sent");
  // The worker refused, which says nothing of the first try.
  assert.equal((await (await use(requestId)).json()).status, "unclear");
  assert.deepEqual(
    calls.map((c) => c.login),
    [login, login],
  );
});

test("a confirmation is only for the subscription and reset that were shown", async () => {
  const { calls, report, use, state } = application();
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const confirm = (offer: string) => use(requestId, ownerHeaders, offer);
  await report(usable, ago(5000));
  const { offer } = (await state()).resets;
  for (const [i, changed] of [
    { ...usable, login: "b".repeat(64) },
    { ...usable, ref: "launch-2" },
    { ...usable, ref: undefined },
    undefined,
  ].entries()) {
    await report(changed, ago(4000 - i));
    const refused = await confirm(offer);
    assert.equal(refused.status, 409);
    assert.match(
      (await refused.json()).error,
      /reset information changed.*Nothing was used/,
    );
  }
  assert.equal(calls.length, 0);
  assert.equal((await state()).resetAttempt, undefined);
  // Newer readings of the same one refuse nothing.
  await report({ ...usable, available: 1 }, ago(1000));
  assert.equal((await confirm("")).status, 409);
  assert.equal((await confirm(offer)).status, 200);
  assert.deepEqual(
    calls.map((c) => [c.login, c.ref]),
    [[login, "launch-1"]],
  );
});

test("a confirmation made during a refresh is taken, and one after refreshes stopped is not", async () => {
  const ago = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  for (const [minutes, status] of [
    [6.5, 200],
    [7.5, 409],
  ]) {
    const { store, calls, report, use } = application();
    await report(usable, ago(minutes));
    // The quota was last read with them.
    store.put("quotas", {
      ...store.require("quotas", "claude"),
      checkedAt: ago(minutes),
    });
    assert.equal((await use(requestId)).status, status);
    assert.equal(calls.length, status === 200 ? 1 : 0);
  }
});

test("a reset past its own expiry is refused, and never sent after it", async () => {
  const { calls, report, use, answers } = application();
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  await report({ ...usable, useBy: at(-1) }, at(-minute));
  assert.equal((await use(requestId)).status, 409);
  assert.equal(calls.length, 0);
  const useBy = at(minute);
  await report({ ...usable, useBy });
  answers(async () => "unclear");
  await use(requestId);
  assert.equal(calls[0].sendBefore, Date.parse(useBy));
});

test("Check again works until the reset's known expiry, and sends nothing after it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const provider of ["codex", "claude"] as const)
    for (const [useBy, until] of [
      [minute, minute],
      // The repeat window ends sooner, or is all there is.
      [60 * minute, 9 * minute],
      [undefined, 9 * minute],
    ] as const) {
      t.mock.timers.setTime(now);
      const { calls, report, use, answers, state } = application(provider);
      await report({
        ...usable,
        ...(useBy && { useBy: new Date(now + useBy).toISOString() }),
      });
      answers(async () => "unclear");
      assert.equal((await use(requestId)).status, 200);
      t.mock.timers.setTime(now + until - 1);
      assert.equal(resetRetryable((await state()).resetAttempt), true);
      assert.equal((await use(requestId)).status, 200);
      assert.deepEqual(
        calls.map((c) => [c.provider, c.requestId, c.sendBefore]),
        [1, 2].map(() => [provider, requestId, now + until]),
      );
      const quota = await state();
      assert.equal(quotaNextChange([quota]), now + until);
      t.mock.timers.setTime(now + until);
      assert.equal(resetRetryable(quota.resetAttempt), false);
      assert.equal((await use(requestId)).status, 409);
      assert.equal(calls.length, 2);
      assert.equal((await state()).resetAttempt.status, "unclear");
    }
});

test("a repeat keeps the first try's deadline, and one the worker found too late stays unclear", async () => {
  const { store, calls, report, use, answers } = application();
  await report(usable);
  answers(async () => "unclear");
  await use(requestId);
  const record = store.require("quotaResets", "claude"),
    at = Date.now() - 9 * 60_000 + 5_000;
  store.put("quotaResets", {
    ...record,
    attempts: [{ ...record.attempts![0], at: new Date(at).toISOString() }],
  });
  answers(async () => "not_sent");
  assert.equal((await (await use(requestId)).json()).status, "unclear");
  assert.equal(calls[1].sendBefore, at + 9 * 60_000);
});

test("a reading begun before a reset ended never offers another, however late it arrives", async () => {
  const { report, use, state } = application();
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  await report(usable, at(-2000));
  const old = at(-1000);
  assert.equal((await use(requestId)).status, 200);
  await report(usable, old);
  assert.equal(resetUsable(await state()), false);
  assert.equal((await use(otherId)).status, 409);
  // Nor does it replace a newer one that arrived first.
  await report({ ...usable, available: 1 }, soon());
  await report(usable, old);
  assert.equal((await state()).resets.available, 1);
  assert.equal(resetUsable(await state()), true);
});

test("a used reset makes the provider's waiting runs due, and no others", async (t) => {
  const { domain, store, session } = setup(t);
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const job = domain.claim()!;
  finish(domain, job, { status: "paused", retryAt: later });
  const run = () => store.require("executions", job.execution.id);
  assert.equal(run().harness, "codex");
  domain.limitReset("claude");
  assert.equal(run().retryAt, later);
  domain.limitReset("codex");
  assert.equal(domain.claim()!.execution.id, job.execution.id);
  assert.equal(store.require("sessions", session.id).status, "working");
});

test("resets expire on screen by themselves, and a worker that is down was never asked", async () => {
  const quota = {
    id: "codex",
    createdAt: "",
    updatedAt: "",
    provider: "codex" as const,
    buckets: [],
    checkedAt: new Date(now).toISOString(),
    resets: {
      available: 1,
      usable: true,
      expiresAt: new Date(now + 60_000).toISOString(),
      checkedAt: new Date(now).toISOString(),
      offer: "shown",
    },
  };
  // Resets last through the five-minute refresh and the time it takes, also
  // while the quota read with them is out of date.
  const { expiresAt: _, ...lasting } = quota.resets;
  const last = { ...quota, resets: lasting };
  const late = now + 6.5 * 60_000;
  assert.equal(quotaStale(last, late), true);
  assert.equal(quotaResets(last, late)?.available, 1);
  assert.equal(resetUsable(last, late), true);
  // Not refreshed any more, they go, however current the quota is.
  const end = now + 7 * 60_000;
  const old = { ...last, checkedAt: new Date(end).toISOString() };
  assert.equal(resetUsable(old, end), true);
  assert.equal(quotaNextChange([old], end), end + 1);
  assert.equal(quotaResets(old, end + 1), undefined);
  assert.equal(resetUsable(old, end + 1), false);
  assert.equal(resetUsable(quota, now), true);
  assert.equal(quotaNextChange([quota], now), now + 60_000);
  assert.equal(quotaResets(quota, now + 60_000), undefined);
  assert.equal(resetUsable(quota, now + 60_000), false);
  // So does the reset to use, when the next expiry of them all is unknown.
  const partial = {
    ...quota,
    resets: { ...lasting, available: 2, useBy: quota.resets.expiresAt },
  };
  assert.equal(quotaNextChange([partial], now), now + 60_000);
  assert.equal(quotaResets(partial, now + 60_000), undefined);
  const server = createServer((socket) => socket.destroy()).listen(0);
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as { port: number };
  const gateway = new WorkerGateway(`http://127.0.0.1:${port}`, "t");
  const request = {
    provider: "codex" as const,
    requestId,
    login,
    sendBefore: Infinity,
  };
  assert.equal((await gateway.useReset(request)).outcome, "unclear");
  await new Promise((r) => server.close(r));
  assert.equal((await gateway.useReset(request)).outcome, "not_sent");
});
