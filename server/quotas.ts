import { mkdirSync, readFileSync } from "node:fs";
import { harnessIds } from "../shared/harnesses.ts";
import { resolve } from "node:path";
import { z } from "zod";
import {
  command,
  runWithCredentials,
  subscriptionContainer,
  stopSubscriptionContainer,
  isolationArgs,
  type WorkerConfig,
} from "./execution.ts";

const quotaWindowSchema = z.object({
  usedPercent: z.number().min(0).max(100),
  windowMinutes: z.number().int().positive().max(525600),
  resetsAt: z.string().datetime().optional(),
});
export const quotaReportSchema = z.object({
  provider: z.enum(harnessIds),
  buckets: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        name: z.string().max(100).optional(),
        windows: z.array(quotaWindowSchema).max(10),
      }),
    )
    .max(20),
  checkedAt: z.string().datetime().optional(),
  error: z.string().max(300).optional(),
});
export type QuotaReport = z.infer<typeof quotaReportSchema>;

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

export function parseCodexQuota(value: unknown): QuotaReport["buckets"] {
  const response = value as any;
  const reported =
    response?.rateLimitsByLimitId &&
    typeof response.rateLimitsByLimitId === "object"
      ? Object.entries(response.rateLimitsByLimitId)
      : [["codex", response?.rateLimits]];
  const entries = reported.length
    ? reported
    : [["codex", response?.rateLimits]];
  return entries.slice(0, 20).flatMap(([key, raw]) => {
    const bucket = raw as any;
    if (
      !bucket ||
      typeof key !== "string" ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(key)
    )
      return [];
    const windows = [bucket.primary, bucket.secondary].flatMap((raw) => {
      const result = quotaWindowSchema.safeParse({
        usedPercent: raw?.usedPercent,
        windowMinutes: raw?.windowDurationMins,
        resetsAt:
          typeof raw?.resetsAt === "number" &&
          raw.resetsAt > 0 &&
          raw.resetsAt < 253402300800
            ? new Date(raw.resetsAt * 1000).toISOString()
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

// No inference is started. Keep provider authentication in a dedicated trusted probe home.
const quotaProbe = `
import json, subprocess, sys, signal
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
try:
 def timeout(_signal, _frame): raise TimeoutError("Quota deadline")
 signal.signal(signal.SIGALRM, timeout); signal.alarm(25)
 send({"id":1,"method":"initialize","params":{"clientInfo":{"name":"workbench_quota","version":"1.0"}}})
 receive(1)
 send({"method":"initialized"})
 send({"id":2,"method":"account/rateLimits/read"})
 result = receive(2)
 # Only quota buckets cross the probe boundary; account identities and credentials do not.
 def window(value):
  if not isinstance(value,dict): return None
  return {key:value.get(key) for key in ("usedPercent","windowDurationMins","resetsAt")}
 def bucket(value):
  if not isinstance(value, dict): return None
  return {"limitName":value.get("limitName"),"primary":window(value.get("primary")),"secondary":window(value.get("secondary"))}
 values = result.get("rateLimitsByLimitId")
 print(json.dumps({"rateLimits":bucket(result.get("rateLimits")),"rateLimitsByLimitId":{k:bucket(v) for k,v in values.items()} if isinstance(values,dict) else None}))
except Exception:
 sys.stderr.write("Codex quota request unavailable\\n"); sys.exit(1)
finally:
 p.terminate()
 try: p.wait(timeout=2)
 except subprocess.TimeoutExpired: p.kill(); p.wait()
`;

/** Runs a probe in the image with a harness's shared login, in a trusted
 * probe home of its own. */
async function subscriptionProbe(
  config: WorkerConfig,
  harness: QuotaReport["provider"],
  args: string[],
  runner: typeof command,
) {
  const root = resolve(config.root, "quota-probes", harness),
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

export async function readCodexQuota(
  config: WorkerConfig,
  runner = command,
): Promise<QuotaReport> {
  const result = await subscriptionProbe(
    config,
    "codex",
    ["python3", "-c", quotaProbe],
    runner,
  );
  if (result.code) throw new Error("Codex quota is unavailable");
  const buckets = parseCodexQuota(JSON.parse(result.stdout));
  if (!buckets.length) throw new Error("Codex did not report quota windows");
  return { provider: "codex", buckets, checkedAt: new Date().toISOString() };
}

const agyWindows: Record<string, number> = {
  hourly: 60,
  daily: 1440,
  weekly: 10080,
  monthly: 43200,
};
/** `agy usage --json`: groups of models sharing limits, each with buckets
 * that report the fraction remaining and when it resets. */
export function parseAgyQuota(value: unknown): QuotaReport["buckets"] {
  const groups = (value as any)?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  return groups
    .flatMap((group: any) =>
      (Array.isArray(group?.buckets) ? group.buckets : []).map(
        (bucket: any) => ({ group, bucket }),
      ),
    )
    .slice(0, 20)
    .flatMap(({ group, bucket }) => {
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
        windowMinutes: agyWindows[bucket?.window],
        resetsAt: Number.isFinite(resetsAt)
          ? new Date(resetsAt).toISOString()
          : undefined,
      });
      if (
        !window.success ||
        typeof bucket.id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(bucket.id)
      )
        return [];
      const name = [group?.name, bucket?.name]
        .filter((part) => typeof part === "string" && part)
        .join(" · ");
      return [
        {
          id: bucket.id,
          ...(name && { name: name.slice(0, 100) }),
          windows: [window.data],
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
  const buckets = parseAgyQuota(report);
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
  const buckets = new Map<string, QuotaReport["buckets"][number]>();
  for (const [key, id, name, windowMinutes] of claudeWindows) {
    const raw = (value as any)?.[key];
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

// Reads the subscription usage that Claude Code's /usage shows. No inference is
// started, and the token is never refreshed here: refresh tokens rotate, so only
// harness runs refresh the login and return it to the worker.
export async function readClaudeQuota(
  config: WorkerConfig,
  fetcher: typeof fetch = fetch,
): Promise<QuotaReport> {
  if (!config.claudeCredentialsFile) throw new QuotaFailure("missing");
  let login: any;
  try {
    login = JSON.parse(
      readFileSync(config.claudeCredentialsFile, "utf8"),
    )?.claudeAiOauth;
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
  let response: Response;
  try {
    response = await fetcher("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        authorization: `Bearer ${login.accessToken}`,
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
