import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  quotaResetsSchema,
  quotaWindowSchema,
  type BankedResets,
  type QuotaReport,
  type QuotaResetsReport,
} from "../shared/quotas.ts";
import type { QuotaResetOutcome, QuotaWindow } from "../shared/types.ts";
import {
  command,
  runWithCredentials,
  subscriptionContainer,
  stopSubscriptionContainer,
  isolationArgs,
  type WorkerConfig,
} from "./execution.ts";

const quotaFailures = {
  missing: "Claude subscription login is missing. Sign in to connect it.",
  invalid: "Claude subscription login is unreadable or invalid.",
  expired:
    "Claude access token has expired; the next Claude run can attempt renewal.",
  rejected: "Claude usage endpoint rejected the login (HTTP 401).",
  restricted: "Claude usage endpoint denied usage access (HTTP 403).",
  timeout: "Claude usage request timed out.",
  network: "Cannot reach the Claude usage endpoint.",
  provider: "Claude usage endpoint failed.",
  report: "Claude usage endpoint returned an invalid quota report.",
} as const;
class QuotaFailure extends Error {
  constructor(kind: keyof typeof quotaFailures, status?: number) {
    super(
      kind === "provider" && status && /^[1-5]\d{2}$/.test(String(status))
        ? `Claude usage endpoint failed (HTTP ${status}).`
        : quotaFailures[kind],
    );
  }
}
/** Only known public categories cross the provider boundary. Never forward
 * raw provider responses, fetch errors, credential parse errors, or headers. */
export function quotaFailureMessage(error: unknown) {
  return error instanceof QuotaFailure ? error.message : "Quota refresh failed";
}
export function publicQuotaFailure(message: string) {
  return Object.values(quotaFailures).some((v) => v === message) ||
    /^Claude usage endpoint failed \(HTTP [1-5]\d{2}\)\.$/.test(message)
    ? message
    : "Quota refresh failed. Last reported values may be out of date.";
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function parseCodexQuota(value: unknown): QuotaReport["buckets"] {
  const response = asRecord(value);
  const byLimitId = asRecord(response?.rateLimitsByLimitId);
  const reported: [string, unknown][] = byLimitId
    ? Object.entries(byLimitId)
    : [["codex", response?.rateLimits]];
  const entries = reported.length
    ? reported
    : ([["codex", response?.rateLimits]] as [string, unknown][]);
  return entries.slice(0, 20).flatMap(([key, raw]) => {
    const bucket = asRecord(raw);
    if (
      !bucket ||
      typeof key !== "string" ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(key)
    )
      return [];
    const windows = [bucket.primary, bucket.secondary].flatMap((entry) => {
      const win = asRecord(entry);
      const result = quotaWindowSchema.safeParse({
        usedPercent: win?.usedPercent,
        windowMinutes: win?.windowDurationMins,
        resetsAt:
          typeof win?.resetsAt === "number" &&
          win.resetsAt > 0 &&
          win.resetsAt < 253402300800
            ? new Date(win.resetsAt * 1000).toISOString()
            : undefined,
      });
      return result.success ? [result.data] : [];
    });
    if (!windows.length) return [];
    return [
      {
        id: key,
        name:
          typeof bucket.limitName === "string"
            ? bucket.limitName.slice(0, 100)
            : undefined,
        windows,
      },
    ];
  });
}

/** The earliest of some times in milliseconds, as a report gives it. */
const earliest = (times: number[]) =>
  times.length ? new Date(Math.min(...times)).toISOString() : undefined;
/** Which subscription a login belongs to, as an opaque name: a reset is used
 * only with the subscription its reading came from. Unknown without every id. */
const loginOf = (...ids: unknown[]) =>
  ids.every((id) => typeof id === "string" && id)
    ? createHash("sha256").update(JSON.stringify(ids)).digest("hex")
    : undefined;
/** Whether no two of these rows are the same one, counted twice. */
const distinct = (rows: { id: string }[]) =>
  new Set(rows.map((r) => r.id)).size === rows.length;
// Both schemas hold every field their parser relies on, and refuse values that
// contradict each other. Fields a provider may leave out are nullish: absent
// is not contradictory. Whatever fails makes the whole reading unknown.
const unixSeconds = z.number().int().positive().max(253402300799);
/** How far a provider's clock may run ahead of this one. */
const clockSkew = 5 * 60_000;
// What codex app-server's GetAccountRateLimitsResponse schema requires.
const codexResets = z.object({
  // Fields it doesn't have yet are ignored.
  availableCount: z.number().int().min(0),
  // Null when only the count is known, and maybe fewer than it counts.
  credits: z
    .array(
      z
        .object({
          id: quotaResetsSchema.shape.ref.unwrap(),
          status: z.enum(["available", "redeeming", "redeemed", "unknown"]),
          resetType: z.enum(["codexRateLimits", "unknown"]),
          grantedAt: unixSeconds,
          // A credit without an expiry never expires.
          expiresAt: unixSeconds.nullish(),
          // Only whether these are valid leaves the probe, not their text.
          title: z.string().nullish(),
          description: z.string().nullish(),
        })
        .refine((c) => (c.expiresAt ?? Infinity) > c.grantedAt),
    )
    .refine(distinct)
    .nullish(),
});
/** Earned resets. Anything unexpected is unknown, never none. */
export function parseCodexResets(
  value: unknown,
  now = Date.now(),
): BankedResets | undefined {
  const summary = codexResets.safeParse(asRecord(value)?.rateLimitResetCredits);
  if (!summary.success) return undefined;
  const { availableCount: available, credits: listed } = summary.data;
  const open = (listed ?? [])
    .filter((c) => c.status === "available")
    .map((c) => ({
      ...c,
      expires: c.expiresAt ? c.expiresAt * 1000 : Infinity,
    }));
  const credits = open
    .filter((c) => c.resetType === "codexRateLimits")
    .sort((a, b) => (a.expires < b.expires ? -1 : 1));
  // The list contradicts the count, or itself.
  if (
    open.length > available ||
    open.some(
      (c) => c.expires <= now || c.grantedAt * 1000 > now + clockSkew,
    ) ||
    (listed && available > 0 && !credits.length)
  )
    return undefined;
  // The first listed is the one to use.
  const useBy = earliest(credits.map((c) => c.expires).filter(Number.isFinite));
  const result = quotaResetsSchema.safeParse({
    available,
    expiresAt: credits.length === available ? useBy : undefined,
    usable: available > 0,
    useBy,
    ref: credits[0]?.id,
  });
  return result.success ? result.data : undefined;
}

// No inference is started. Keep provider authentication in a dedicated trusted probe home.
const codexProbe = (body: string, failed: string) => `
import json, subprocess, sys, signal, time
p = subprocess.Popen(["codex", "app-server", "--listen", "stdio://"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
def send(value):
 p.stdin.write(json.dumps(value) + "\\n"); p.stdin.flush()
def receive(identity):
 for line in p.stdout:
  try: event = json.loads(line)
  except ValueError: continue
  if event.get("id") == identity:
   if "error" in event: raise RuntimeError("Quota request unavailable")
   return event.get("result", {})
 raise RuntimeError("Quota probe ended")
sent = False
try:
 def timeout(_signal, _frame): raise TimeoutError("Quota deadline")
 signal.signal(signal.SIGALRM, timeout); signal.alarm(25)
 send({"id":1,"method":"initialize","params":{"clientInfo":{"name":"workbench_quota","version":"1.0"}}})
 receive(1)
 send({"method":"initialized"})
${body}
except Exception:
${failed}
finally:
 p.terminate()
 try: p.wait(timeout=2)
 except subprocess.TimeoutExpired: p.kill(); p.wait()
`;
const quotaProbe = codexProbe(
  ` send({"id":2,"method":"account/rateLimits/read"})
 result = receive(2)
 # Only quota buckets cross the probe boundary; account identities and credentials do not.
 def window(value):
  if not isinstance(value,dict): return None
  return {key:value.get(key) for key in ("usedPercent","windowDurationMins","resetsAt")}
 def bucket(value):
  if not isinstance(value, dict): return None
  return {"limitName":value.get("limitName"),"primary":window(value.get("primary")),"secondary":window(value.get("secondary"))}
 values = result.get("rateLimitsByLimitId")
 def credit(value):
  if not isinstance(value, dict): return None
  def text(value): return None if value is None else "" if isinstance(value,str) else False
  return {**{key:value.get(key) for key in ("id","status","resetType","grantedAt","expiresAt")},**{key:text(value.get(key)) for key in ("title","description")}}
 def resets(value):
  if not isinstance(value, dict): return None
  rows = value.get("credits")
  return {"availableCount":value.get("availableCount"),"credits":[credit(v) for v in rows] if isinstance(rows,list) else None if rows is None else "malformed"}
 print(json.dumps({"rateLimitResetCredits":resets(result.get("rateLimitResetCredits")),"rateLimits":bucket(result.get("rateLimits")),"rateLimitsByLimitId":{k:bucket(v) for k,v in values.items()} if isinstance(values,dict) else None}))`,
  ` sys.stderr.write("Codex quota request unavailable\\n"); sys.exit(1)`,
);
// Redeems one earned reset: argv holds the attempt's id, when it may last be
// sent, then the credit. Starting up may have taken long, so the time is
// checked here, right before the request.
const resetProbe = codexProbe(
  ` params = {"idempotencyKey":sys.argv[1]}
 if len(sys.argv) > 3: params["creditId"] = sys.argv[3]
 if time.time() * 1000 >= float(sys.argv[2]): raise TimeoutError("Too late to send")
 sent = True
 send({"id":2,"method":"account/rateLimitResetCredit/consume","params":params})
 print(json.dumps({"outcome":receive(2).get("outcome")}))`,
  ` print(json.dumps({"outcome":None if sent else "notSent"}))`,
);

/** Runs a probe in the image with a harness's shared login, in a trusted
 * probe home of its own. */
async function subscriptionProbe(
  config: WorkerConfig,
  harness: QuotaReport["provider"],
  args: string[],
  runner: typeof command,
  { directory = "quota-probes", ready = (_home: string) => {} } = {},
) {
  const root = resolve(config.root, directory, harness),
    home = resolve(root, "home"),
    empty = resolve(root, "empty");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  const container = subscriptionContainer(config, home);
  return runWithCredentials(
    config,
    harness,
    home,
    async () => {
      // The login is in place; throwing here starts nothing.
      ready(home);
      const result = await runner(
        "docker",
        [
          "run",
          "--rm",
          "--name",
          container.name,
          ...container.labels,
          ...isolationArgs(empty, home, empty, false),
          config.image,
          ...args,
        ],
        { timeout: 30_000 },
      );
      if (result.timedOut) throw new Error(`${harness} quota timed out`);
      return result;
    },
    {
      container: container.name,
      stopContainer: (name) => stopSubscriptionContainer(name, runner),
      stop: () => stopSubscriptionContainer(container.name, runner),
      report: (outcome) =>
        console.log(`Subscription quota · ${harness} · ${outcome}`),
    },
  );
}

/** The subscription of the login supplied to a probe home: its workspace and
 * the user in it, whom the access token names. */
function codexLogin(home: string) {
  try {
    const tokens = asRecord(
      asRecord(
        JSON.parse(readFileSync(resolve(home, ".codex/auth.json"), "utf8")),
      )?.tokens,
    );
    const claims = asRecord(
      JSON.parse(
        Buffer.from(
          String(tokens?.access_token).split(".")[1],
          "base64url",
        ).toString("utf8"),
      ),
    );
    return loginOf("codex", tokens?.account_id, claims?.sub);
  } catch {
    return undefined;
  }
}
/** What a reading found, as of when it began: a reset used while it ran may
 * not show in it. */
const resetsReport = (
  provider: QuotaResetsReport["provider"],
  checkedAt: string,
  login: string | undefined,
  resets: BankedResets | undefined,
): QuotaResetsReport => ({
  provider,
  checkedAt,
  ...(login && resets && { resets: { ...resets, login } }),
});

export async function readCodexQuota(
  config: WorkerConfig,
  runner = command,
): Promise<{ quota: QuotaReport; resets: QuotaResetsReport }> {
  const began = new Date().toISOString();
  let login: string | undefined;
  const result = await subscriptionProbe(
    config,
    "codex",
    ["python3", "-c", quotaProbe],
    runner,
    { ready: (home) => (login = codexLogin(home)) },
  );
  if (result.code) throw new Error("Codex quota is unavailable");
  const report: unknown = JSON.parse(result.stdout);
  const buckets = parseCodexQuota(report);
  if (!buckets.length) throw new Error("Codex did not report quota windows");
  return {
    quota: { provider: "codex", buckets, checkedAt: new Date().toISOString() },
    resets: resetsReport("codex", began, login, parseCodexResets(report)),
  };
}

/** One confirmed use of a reset; every try of it carries the same values. */
export interface ResetRequest {
  requestId: string;
  ref?: string;
  /** The subscription whose reading was confirmed; no other is asked. */
  login: string;
  /** Milliseconds since the epoch from when on it must not be sent: the
   * provider may no longer recognize it as a repeat, or the reset expired. */
  sendBefore: number;
}
const codexOutcomes: Record<string, QuotaResetOutcome> = {
  reset: "used",
  // This attempt's own id already completed.
  alreadyRedeemed: "used",
  nothingToReset: "not_needed",
  noCredit: "unavailable",
  notSent: "not_sent",
};
const outcomeOf = (
  outcomes: Record<string, QuotaResetOutcome>,
  value: unknown,
): QuotaResetOutcome =>
  typeof value === "string" && Object.hasOwn(outcomes, value)
    ? outcomes[value]
    : "unclear";
export async function useCodexReset(
  config: WorkerConfig,
  { requestId, ref, login, sendBefore }: ResetRequest,
  runner = command,
): Promise<QuotaResetOutcome> {
  let launched = false;
  try {
    const result = await subscriptionProbe(
      config,
      "codex",
      [
        "python3",
        "-c",
        resetProbe,
        requestId,
        String(sendBefore),
        ...(ref ? [ref] : []),
      ],
      (bin, args, options) => {
        launched ||= args[0] === "run";
        return runner(bin, args, options);
      },
      {
        // A home of its own: a quota reading may be running in the other.
        directory: "quota-resets",
        ready(home) {
          if (codexLogin(home) !== login)
            throw new Error("Codex is signed in to another subscription");
        },
      },
    );
    return outcomeOf(
      codexOutcomes,
      asRecord(JSON.parse(result.stdout))?.outcome,
    );
  } catch {
    return launched ? "unclear" : "not_sent";
  }
}

const agyWindows: Record<string, number> = {
  hourly: 60,
  daily: 1440,
  weekly: 10080,
  monthly: 43200,
};
const agyUnits: Record<string, number> = { m: 1, h: 60, d: 1440, w: 10080 };
/** A window agy names, such as `weekly`, or gives as a length, such as `5h`. */
function agyWindowMinutes(window: unknown): number | undefined {
  if (typeof window !== "string") return undefined;
  if (Object.hasOwn(agyWindows, window)) return agyWindows[window];
  const length = /^(\d{1,6})(m|h|d|w)$/.exec(window);
  return length ? Number(length[1]) * agyUnits[length[2]] : undefined;
}
/** `agy usage --json`: groups of models sharing limits, each with buckets
 * that report the fraction remaining in one window and when it resets. Each
 * group is one bucket with its windows, shortest first; `skipped` hears of
 * each agy bucket left out, by its id and window only. */
export function parseAgyQuota(
  value: unknown,
  skipped: (bucket: string, window: string) => void = () => {},
): QuotaReport["buckets"] {
  const groups = asRecord(asRecord(asRecord(value)?.command)?.data)?.groups;
  if (!Array.isArray(groups)) return [];
  const ids = new Set<string>();
  const label = (v: unknown) =>
    typeof v === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(v) ? v : "unknown";
  return groups.slice(0, 20).flatMap((rawGroup, index: number) => {
    const group = asRecord(rawGroup);
    const windows = (Array.isArray(group?.buckets) ? group.buckets : [])
      .slice(0, 10)
      .flatMap((rawBucket) => {
        const bucket = asRecord(rawBucket);
        const remaining = bucket?.remaining_fraction;
        const resetsAt =
          typeof bucket?.reset_time === "string"
            ? Date.parse(bucket.reset_time)
            : NaN;
        const window = quotaWindowSchema.safeParse({
          usedPercent:
            typeof remaining === "number"
              ? Math.round((1 - remaining) * 1000) / 10
              : undefined,
          windowMinutes: agyWindowMinutes(bucket?.window),
          // An unused group reports no reset time.
          ...(Number.isFinite(resetsAt) && {
            resetsAt: new Date(resetsAt).toISOString(),
          }),
        });
        if (window.success) return [window.data];
        skipped(label(bucket?.id), label(bucket?.window));
        return [];
      })
      .sort(
        (a: QuotaWindow, b: QuotaWindow) => a.windowMinutes - b.windowMinutes,
      );
    if (!windows.length) return [];
    const name =
      typeof group?.name === "string" && group.name.trim()
        ? group.name.trim().slice(0, 100)
        : undefined;
    const slug = name
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 100);
    // "Claude and GPT models" covers the ids with the word claude or gpt.
    const models = (name?.toLowerCase().match(/[a-z0-9]+/g) ?? [])
      .filter((word) => !/^(and|models?)$/.test(word))
      .slice(0, 20);
    // Two groups that share a name stay two buckets.
    const id = slug && !ids.has(slug) ? slug : `group-${index + 1}`;
    ids.add(id);
    return [
      {
        id,
        ...(name && { name }),
        ...(models.length && { models }),
        windows,
      },
    ];
  });
}

// `agy usage` starts no inference. A refresh it makes is adopted like a run's:
// agy's refresh token does not rotate.
export async function readAgyQuota(
  config: WorkerConfig,
  runner = command,
): Promise<QuotaReport> {
  const result = await subscriptionProbe(
    config,
    "antigravity",
    ["agy", "usage", "--json"],
    runner,
  );
  if (result.code) throw new Error("Antigravity quota is unavailable");
  let report: unknown;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    throw new Error("Antigravity returned an unreadable quota report");
  }
  const buckets = parseAgyQuota(report, (bucket, window) =>
    console.error(
      JSON.stringify({
        kind: "quota_skipped",
        provider: "antigravity",
        bucket,
        window,
      }),
    ),
  );
  if (!buckets.length)
    throw new Error("Antigravity did not report quota windows");
  return {
    provider: "antigravity",
    buckets,
    checkedAt: new Date().toISOString(),
  };
}

const claudeWindows = [
  ["five_hour", "claude", undefined, 300],
  ["seven_day", "claude", undefined, 10080],
  ["seven_day_opus", "claude_opus", "Opus", 10080],
  ["seven_day_sonnet", "claude_sonnet", "Sonnet", 10080],
] as const;
export function parseClaudeQuota(value: unknown): QuotaReport["buckets"] {
  const root = asRecord(value);
  const buckets = new Map<string, QuotaReport["buckets"][number]>();
  for (const [key, id, name, windowMinutes] of claudeWindows) {
    const raw = asRecord(root?.[key]);
    const resetsAt =
      typeof raw?.resets_at === "string" ? Date.parse(raw.resets_at) : NaN;
    const result = quotaWindowSchema.safeParse({
      usedPercent: raw?.utilization,
      windowMinutes,
      resetsAt: Number.isFinite(resetsAt)
        ? new Date(resetsAt).toISOString()
        : undefined,
    });
    if (!result.success) continue;
    const bucket = buckets.get(id) ?? { id, name, windows: [] };
    bucket.windows.push(result.data);
    buckets.set(id, bucket);
  }
  return [...buckets.values()];
}

const claudeApi = "https://api.anthropic.com/api";
const grantRef = /^[a-z0-9_-]{1,40}$/;
const claudeTime = z
  .string()
  .datetime({ offset: true })
  .transform((at) => Date.parse(at))
  .refine(Number.isFinite)
  .nullish();
const claudeResets = z.object({
  eligible: z.literal(true),
  // Only an ineligible account has one.
  ineligible_reason: z.null().optional(),
  at_limit: z.boolean().nullish(),
  next_grant_id: z.string().regex(grantRef).nullish(),
  grants: z
    .array(
      z
        .object({
          id: z.string().regex(grantRef),
          resets_left: z.number().int().min(0),
          resets_total: z.number().int().min(0).nullish(),
          starts_at: claudeTime,
          ends_at: claudeTime,
          paused: z.boolean().nullish(),
          usable_now: z.boolean().nullish(),
          use_requires_limit: z.boolean().nullish(),
        })
        .refine(
          (g) =>
            g.resets_left <= (g.resets_total ?? Infinity) &&
            (g.starts_at ?? -Infinity) < (g.ends_at ?? Infinity),
        ),
    )
    .refine(distinct),
});
/** Saved resets, as Claude Code's /limit-reset reads them. An ineligible
 * account or anything unexpected is unknown, never none. */
export function parseClaudeResets(
  value: unknown,
  now = Date.now(),
): BankedResets | undefined {
  const block = claudeResets.safeParse(asRecord(value)?.cedar_ember);
  if (!block.success) return undefined;
  const { grants, at_limit, next_grant_id } = block.data;
  const open = grants.filter(
    (g) =>
      g.resets_left > 0 &&
      !g.paused &&
      (g.starts_at ?? -Infinity) <= now &&
      (g.ends_at ?? Infinity) > now,
  );
  const named = grants.find((g) => g.id === next_grant_id),
    next = open.find((g) => g === named);
  // A grant called usable that can't be, or a next one that isn't there or has
  // nothing left.
  if (
    grants.some((g) => g.usable_now && !open.includes(g)) ||
    (next_grant_id && !named?.resets_left)
  )
    return undefined;
  const result = quotaResetsSchema.safeParse({
    available: open.reduce((sum, g) => sum + g.resets_left, 0),
    expiresAt: earliest(open.flatMap((g) => g.ends_at ?? [])),
    // Without a word that no limit is needed, one is.
    usable:
      next?.usable_now === true &&
      (next.use_requires_limit === false || at_limit === true),
    useBy: earliest(next?.ends_at ? [next.ends_at] : []),
    ref: next?.id,
  });
  return result.success ? result.data : undefined;
}
/** The shared login's access token, while it can still be used. */
function claudeToken(config: WorkerConfig) {
  if (!config.claudeCredentialsFile) throw new QuotaFailure("missing");
  let login: Record<string, unknown> | undefined;
  try {
    const parsed = asRecord(
      JSON.parse(readFileSync(config.claudeCredentialsFile, "utf8")),
    );
    login = asRecord(parsed?.claudeAiOauth);
  } catch (error) {
    throw new QuotaFailure(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "missing"
        : "invalid",
    );
  }
  if (typeof login?.accessToken !== "string" || !login.accessToken)
    throw new QuotaFailure("invalid");
  if (!Number.isFinite(Number(login.expiresAt)) || Number(login.expiresAt) <= 0)
    throw new QuotaFailure("invalid");
  if (Number(login.expiresAt) <= Date.now()) throw new QuotaFailure("expired");
  return login.accessToken;
}
/** Resets are offered only to a current Claude Code, so these calls name the
 * version installed in the agent image. */
const claudeHeaders = (token: string, version: string) => ({
  authorization: `Bearer ${token}`,
  "anthropic-beta": "oauth-2025-04-20",
  "user-agent": `claude-cli/${version} (external, cli)`,
});
/** Whose token it is: the organization to ask, and the subscription. */
async function claudeProfile(
  headers: Record<string, string>,
  fetcher: typeof fetch,
  timeout: number,
) {
  const response = await fetcher(`${claudeApi}/oauth/profile`, {
    headers,
    signal: AbortSignal.timeout(timeout),
  });
  const profile = response.ok ? asRecord(await response.json()) : undefined;
  const organization = asRecord(profile?.organization)?.uuid;
  return {
    organization,
    login: loginOf("claude", organization, asRecord(profile?.account)?.uuid),
  };
}
/** Read apart from the quota, which never waits for it or fails with it. */
export async function readClaudeResets(
  config: WorkerConfig,
  /** The installed Claude Code; without it, resets stay unknown. */
  version: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<QuotaResetsReport> {
  const began = new Date().toISOString();
  try {
    if (!version) return resetsReport("claude", began, undefined, undefined);
    const headers = claudeHeaders(claudeToken(config), version);
    const [response, { login }] = await Promise.all([
      fetcher(`${claudeApi}/oauth/usage?cedar_ember=1&skip_spend=1`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      }),
      claudeProfile(headers, fetcher, 5_000),
    ]);
    const resets = response.ok
      ? parseClaudeResets(await response.json())
      : undefined;
    return resetsReport("claude", began, login, resets);
  } catch {
    return resetsReport("claude", began, undefined, undefined);
  }
}
const claudeOutcomes: Record<string, QuotaResetOutcome> = {
  reset: "used",
  already_used: "already_used",
  not_limited: "not_needed",
  cooldown: "unavailable",
  ineligible: "unavailable",
  unavailable: "unavailable",
};
export async function useClaudeReset(
  config: WorkerConfig,
  { requestId, ref, login, sendBefore }: ResetRequest,
  version: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<QuotaResetOutcome> {
  let sent = false;
  try {
    if (!version || !ref || !grantRef.test(ref)) return "not_sent";
    const headers = claudeHeaders(claudeToken(config), version);
    const { organization, login: current } = await claudeProfile(
      headers,
      fetcher,
      10_000,
    );
    if (
      current !== login ||
      typeof organization !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(organization)
    )
      return "not_sent";
    // Right before the request: the login and profile may have taken long.
    if (Date.now() >= sendBefore) return "not_sent";
    sent = true;
    const response = await fetcher(
      `${claudeApi}/organizations/${organization}/reset_rate_limits`,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          program: "cedar_ember",
          grant_id: ref,
          request_id: requestId,
        }),
        signal: AbortSignal.timeout(25_000),
      },
    );
    // Refused before the reset was considered.
    if ([401, 403, 429].includes(response.status)) return "unavailable";
    if (!response.ok) return "unclear";
    return outcomeOf(claudeOutcomes, asRecord(await response.json())?.result);
  } catch {
    return sent ? "unclear" : "not_sent";
  }
}

// Reads the subscription usage that Claude Code's /usage shows. No inference is
// started, and the token is never refreshed here: refresh tokens rotate, so only
// harness runs refresh the login and return it to the worker.
export async function readClaudeQuota(
  config: WorkerConfig,
  fetcher: typeof fetch = fetch,
): Promise<QuotaReport> {
  const token = claudeToken(config);
  let response: Response;
  try {
    response = await fetcher(`${claudeApi}/oauth/usage`, {
      headers: {
        authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new QuotaFailure(
      ["TimeoutError", "AbortError"].includes((error as Error)?.name)
        ? "timeout"
        : "network",
    );
  }
  if (!response.ok)
    throw new QuotaFailure(
      response.status === 401
        ? "rejected"
        : response.status === 403
          ? "restricted"
          : "provider",
      response.status,
    );
  let buckets: QuotaReport["buckets"];
  try {
    buckets = parseClaudeQuota(await response.json());
  } catch {
    throw new QuotaFailure("report");
  }
  if (!buckets.length) throw new QuotaFailure("report");
  return { provider: "claude", buckets, checkedAt: new Date().toISOString() };
}
