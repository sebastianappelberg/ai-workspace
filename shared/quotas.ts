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
