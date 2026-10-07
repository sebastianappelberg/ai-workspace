import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  command,
  credentials,
  returnCredentials,
  isolationArgs,
  type WorkerConfig,
} from "./execution.ts";

const quotaWindowSchema = z.object({
  usedPercent: z.number().min(0).max(100),
  windowMinutes: z.number().int().positive().max(525600),
  resetsAt: z.string().datetime().optional(),
});
export const quotaReportSchema = z.object({
  provider: z.enum(["codex", "claude"]),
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

export async function readCodexQuota(
  config: WorkerConfig,
  runner = command,
): Promise<QuotaReport> {
  const root = resolve(config.root, "quota-probes", "codex"),
    home = resolve(root, "home"),
    empty = resolve(root, "empty");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(empty, { recursive: true, mode: 0o700 });
  credentials(config, "codex", home);
  try {
    const result = await runner(
      "docker",
      [
        "run",
        "--rm",
        ...isolationArgs(config, empty, home, empty, false),
        config.image,
        "python3",
        "-c",
        quotaProbe,
      ],
      { timeout: 30_000 },
    );
    if (result.code) throw new Error("Codex quota is unavailable");
    const buckets = parseCodexQuota(JSON.parse(result.stdout));
    if (!buckets.length) throw new Error("Codex did not report quota windows");
    return { provider: "codex", buckets, checkedAt: new Date().toISOString() };
  } finally {
    returnCredentials(config, "codex", home);
  }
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
  if (!config.claudeCredentialsFile)
    throw new Error("Claude subscription is not configured");
  const login = JSON.parse(
    readFileSync(config.claudeCredentialsFile, "utf8"),
  )?.claudeAiOauth;
  if (!login?.accessToken)
    throw new Error("Claude subscription is not signed in");
  if (Number(login.expiresAt) <= Date.now())
    throw new Error("Claude login refreshes on the next Claude run");
  const response = await fetcher("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      authorization: `Bearer ${login.accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Claude quota is unavailable");
  const buckets = parseClaudeQuota(await response.json());
  if (!buckets.length) throw new Error("Claude did not report quota windows");
  return { provider: "claude", buckets, checkedAt: new Date().toISOString() };
}
