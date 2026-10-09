import type { QuotaWindow } from "./types.ts";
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
