import { z } from "zod";
import { harnessIds, harnessInfo } from "./harnesses.ts";
import type { Execution, Model, ProviderQuota, QuotaWindow } from "./types.ts";

export const quotaWindowSchema = z.object({
  usedPercent: z.number().min(0).max(100),
  windowMinutes: z.number().int().positive().max(525600),
  resetsAt: z.string().datetime().optional(),
});
export const quotaResetsSchema = z.object({
  available: z.number().int().min(0).max(1000),
  /** When the next of them expires, known only when all are. */
  expiresAt: z.string().datetime().optional(),
  usable: z.boolean(),
  /** When the reset `ref` names expires, when known. */
  useBy: z.string().datetime().optional(),
  /** Names the reset to use to its provider; the application keeps it. */
  ref: z
    .string()
    .regex(/^[\x21-\x7e]{1,200}$/)
    .optional(),
});
export type BankedResets = z.infer<typeof quotaResetsSchema>;
/** Names a subscription without telling whose it is (server/quotas.ts). */
export const quotaLoginSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** One reading of a provider's banked resets, which are absent when unknown. */
export const quotaResetsReportSchema = z.object({
  provider: z.enum(harnessIds),
  /** When the reading began. */
  checkedAt: z.string().datetime(),
  resets: quotaResetsSchema.extend({ login: quotaLoginSchema }).optional(),
});
export type QuotaResetsReport = z.infer<typeof quotaResetsReportSchema>;
export const quotaReportSchema = z.object({
  provider: z.enum(harnessIds),
  buckets: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        name: z.string().max(100).optional(),
        models: z.array(z.string().min(1).max(100)).max(20).optional(),
        windows: z.array(quotaWindowSchema).max(10),
      }),
    )
    .max(20),
  checkedAt: z.string().datetime().optional(),
  error: z.string().max(300).optional(),
});
export type QuotaReport = z.infer<typeof quotaReportSchema>;
export function quotaWindowLabel(window: QuotaWindow): string {
  if (window.windowMinutes === 300) return "5-hour";
  if (window.windowMinutes === 10080) return "Weekly";
  return window.windowMinutes % 60 === 0
    ? `${window.windowMinutes / 60}-hour`
    : `${window.windowMinutes}-minute`;
}
export function quotaRemaining(
  window: QuotaWindow,
  now = Date.now(),
): number | undefined {
  if (window.resetsAt && Date.parse(window.resetsAt) <= now) return undefined;
  return Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)));
}
/** Percent left at or below which a window is shown as running low. */
export const quotaLowAt = 10;
/**
 * The bucket that stands for a provider where only one fits: its own, else
 * the one its harness names, such as Antigravity's Gemini models, else its
 * first.
 */
export function mainQuotaBucket(quota: ProviderQuota | undefined) {
  if (!quota) return undefined;
  const named = harnessInfo[quota.provider].mainQuota;
  return (
    (quota.buckets.find((b) => b.id === quota.provider) ??
      (named &&
        quota.buckets.find((b) => b.name?.toLowerCase().includes(named)))) ||
    quota.buckets[0]
  );
}
/** How long a quota snapshot counts as current. */
export const quotaStaleAfter = 5 * 60_000;
/** Whether a provider's snapshot is no longer current: failed, missing or old. */
export function quotaStale(
  quota: ProviderQuota | undefined,
  now = Date.now(),
): boolean {
  return (
    !!quota?.error ||
    !quota?.checkedAt ||
    now - Date.parse(quota.checkedAt) > quotaStaleAfter
  );
}
/** How long a reading of banked resets counts, from when it began. They are
 * read about every five minutes (refreshQuota in server/worker.ts), so this
 * leaves the next reading time to run and arrive. */
const resetsStaleAfter = 7 * 60_000;
/** The provider's banked resets, unless unknown, read too long ago or changed
 * by an expiry. */
export function quotaResets(
  quota: ProviderQuota | undefined,
  now = Date.now(),
) {
  const resets = quota?.resets;
  return !resets ||
    now - Date.parse(resets.checkedAt) > resetsStaleAfter ||
    [resets.expiresAt, resets.useBy].some((at) => at && Date.parse(at) <= now)
    ? undefined
    : resets;
}
/** Providers are taken to recognize a repeated request id for ten minutes. An
 * attempt is last sent a minute sooner, for the request to arrive. */
const resetRetryFor = 9 * 60_000;
/** When an attempt must no longer be sent, the first time or again, in
 * milliseconds: its reset's known expiry may come sooner. */
export const resetSendBefore = (attempt: { at: string; useBy?: string }) =>
  Math.min(
    Date.parse(attempt.at) + resetRetryFor,
    attempt.useBy ? Date.parse(attempt.useBy) : Infinity,
  );
/** Whether an unclear attempt can be repeated without using a second reset. */
export function resetRetryable(
  attempt: ProviderQuota["resetAttempt"],
  now = Date.now(),
): boolean {
  return attempt?.status === "unclear" && now < resetSendBefore(attempt);
}
/** Whether a new reset may be used: a current reading, begun since the last
 * attempt ended, says so. */
export function resetUsable(
  quota: ProviderQuota | undefined,
  now = Date.now(),
): boolean {
  const resets = quotaResets(quota, now);
  if (!resets?.usable || quota!.error) return false;
  const last = quota!.resetAttempt;
  if (!last || last.status === "not_sent") return true;
  return (
    last.status !== "pending" &&
    !resetRetryable(last, now) &&
    Date.parse(resets.checkedAt) >= Date.parse(last.doneAt ?? last.at)
  );
}
/**
 * The next moment what the quotas show changes without a new snapshot: a
 * window resets, its countdown passes a minute, a banked reset expires, an
 * unclear use of one can't be repeated any more, or a snapshot goes out of
 * date. Undefined when nothing will change on its own.
 */
export function quotaNextChange(
  quotas: ProviderQuota[] | undefined,
  now = Date.now(),
): number | undefined {
  let next = Infinity;
  for (const quota of quotas ?? []) {
    const checked = quota.checkedAt ? Date.parse(quota.checkedAt) : NaN;
    if (!quota.error && checked + quotaStaleAfter >= now)
      next = Math.min(next, checked + quotaStaleAfter + 1);
    const resetsRead = Date.parse(quota.resets?.checkedAt ?? "");
    for (const at of [
      resetsRead + resetsStaleAfter + 1,
      Date.parse(quota.resets?.expiresAt ?? ""),
      Date.parse(quota.resets?.useBy ?? ""),
      resetRetryable(quota.resetAttempt, now)
        ? resetSendBefore(quota.resetAttempt!)
        : NaN,
    ])
      if (at > now) next = Math.min(next, at);
    for (const bucket of quota.buckets)
      for (const window of bucket.windows) {
        const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
        if (!(resetsAt > now)) continue;
        // The countdown rounds up to whole minutes, so it can change only
        // when a whole number of minutes remains; it ends at the reset. A
        // longer one, such as "3d 4h", changes at fewer of those minutes.
        const shown = quotaResetIn(window, now);
        let at = resetsAt - Math.floor((resetsAt - now - 1) / 60_000) * 60_000;
        while (at < resetsAt && at < next && quotaResetIn(window, at) === shown)
          at += 60_000;
        next = Math.min(next, at);
      }
  }
  return Number.isFinite(next) ? next : undefined;
}
/**
 * How long until the quotas, as shown at `shownAt`, must render again; 0
 * when a change after that moment is already due, such as a snapshot that
 * went out of date between rendering and scheduling. Undefined when nothing
 * will change on its own.
 */
export function quotaUpdateDelay(
  quotas: ProviderQuota[] | undefined,
  shownAt: number,
  now = Date.now(),
): number | undefined {
  const at = quotaNextChange(quotas, shownAt);
  return at === undefined
    ? undefined
    : Math.min(86_400_000, Math.max(0, at - now));
}
// Compact time until the window resets, e.g. "3d 4h", "2h 15m" or "45m".
export function quotaResetIn(
  window: QuotaWindow,
  now = Date.now(),
): string | undefined {
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (!Number.isFinite(resetsAt) || resetsAt <= now) return undefined;
  const minutes = Math.ceil((resetsAt - now) / 60_000),
    days = Math.floor(minutes / 1440),
    hours = Math.floor((minutes % 1440) / 60),
    rest = minutes % 60;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  if (hours) return rest ? `${hours}h ${rest}m` : `${hours}h`;
  return `${rest}m`;
}
type Bucket = ProviderQuota["buckets"][number];
/** Whether a bucket limits a model: its provider's own (id equal to the
 * provider), one whose name the model's id contains, or its model group's. */
const limits = (bucket: Bucket, model: Pick<Model, "harness" | "model">) => {
  const id = model.model.toLowerCase(),
    words = id.split(/[^a-z0-9]+/);
  return (
    bucket.id === model.harness ||
    (!!bucket.name && id.includes(bucket.name.toLowerCase())) ||
    !!bucket.models?.some((m) => words.includes(m))
  );
};

/**
 * Percent of its tightest limit a model has left, by the last report however
 * old; a window that has reset since counts as unused. Undefined when nothing
 * was reported. The main bucket stands in where none applies to the model.
 */
export function modelQuotaRemaining(
  quota: ProviderQuota | undefined,
  model: Pick<Model, "harness" | "model">,
  now = Date.now(),
): number | undefined {
  if (quota?.provider !== model.harness) return undefined;
  const main = mainQuotaBucket(quota);
  let buckets = quota.buckets.filter((b) => limits(b, model));
  if (!buckets.length && main) buckets = [main];
  const left = buckets.flatMap((b) =>
    b.windows.map((w) => quotaRemaining(w, now) ?? 100),
  );
  return left.length ? Math.min(...left) : undefined;
}

/** Roughly how much quota a run uses, next to a coding turn. Pre-merge tests
 * run no model. */
const runWeight = (kind: Execution["kind"]) =>
  kind === "test" ? 0 : kind === "review" ? 0.5 : 1;

/**
 * The model to start new work on so usage stays balanced: the one with the
 * most quota left for the runs already queued or running on its provider.
 * Quotas are read only every few minutes, so counting those runs is what
 * spreads work started in one burst. The first model wins a tie; undefined
 * when no model has a reported quota.
 */
export function balancedModel(
  models: Model[],
  quotas: ProviderQuota[],
  runs: Pick<Execution, "harness" | "kind">[],
  now = Date.now(),
): Model | undefined {
  let best: Model | undefined,
    most = -1;
  for (const model of models) {
    const quota = quotas.find((q) => q.provider === model.harness);
    const left = modelQuotaRemaining(quota, model, now);
    if (left === undefined) continue;
    const load = runs
      .filter((r) => r.harness === model.harness)
      .reduce((sum, r) => sum + runWeight(r.kind), 0);
    const share = left / (1 + load);
    if (share > most) [best, most] = [model, share];
  }
  return best;
}
/**
 * When a limited model can run again: the latest reset of the exhausted
 * windows that apply to it. A bucket applies to every model of its provider
 * (id equal to the provider), to the models its name mentions, such as
 * Claude's weekly Opus window, or to its group of models. Undefined when no
 * exhausted window reports one.
 */
export function limitResetAt(
  quota: ProviderQuota | undefined,
  model: Pick<Model, "harness" | "model">,
  now = Date.now(),
): string | undefined {
  if (quota?.provider !== model.harness) return undefined;
  let latest = now;
  for (const bucket of quota.buckets) {
    if (!limits(bucket, model)) continue;
    for (const window of bucket.windows) {
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      if (window.usedPercent >= 100 && resetsAt > latest) latest = resetsAt;
    }
  }
  return latest > now ? new Date(latest).toISOString() : undefined;
}
