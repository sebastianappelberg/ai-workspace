import type { Model, ProviderQuota, QuotaWindow } from "./types.ts";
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
/**
 * When a limited model can run again: the latest reset of the exhausted
 * windows that apply to it. A bucket applies to every model of its provider
 * (id equal to the provider) or to the models its name mentions, such as
 * Claude's weekly Opus window. Undefined when no exhausted window reports one.
 */
export function limitResetAt(
  quota: ProviderQuota | undefined,
  model: Pick<Model, "harness" | "model">,
  now = Date.now(),
): string | undefined {
  if (quota?.provider !== model.harness) return undefined;
  const id = model.model.toLowerCase();
  let latest = now;
  for (const bucket of quota.buckets) {
    if (
      bucket.id !== model.harness &&
      !(bucket.name && id.includes(bucket.name.toLowerCase()))
    )
      continue;
    for (const window of bucket.windows) {
      const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      if (window.usedPercent >= 100 && resetsAt > latest) latest = resetsAt;
    }
  }
  return latest > now ? new Date(latest).toISOString() : undefined;
}
