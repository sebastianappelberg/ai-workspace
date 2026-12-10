import { useEffect, useRef, useState } from "react";
import {
  harnessIds,
  harnessInfo,
  type HarnessId,
} from "../shared/harnesses.ts";
import {
  quotaRemaining,
  quotaResetIn,
  quotaStale,
  quotaUpdateDelay,
  quotaWindowLabel,
} from "../shared/quotas.ts";
import type { ProviderQuota } from "../shared/types.ts";
import { Modal } from "./Primitives.tsx";

/**
 * The time quotas are shown as of. Idle apps read no new snapshot, so it
 * renders again on its own when a window resets, a countdown changes or a
 * snapshot goes out of date, and on showing the app.
 */
export function useQuotaClock(quotas: ProviderQuota[] | undefined) {
  const [tick, setTick] = useState(0),
    // What shows is as of this render; the update is scheduled from the
    // same moment, so a change due between the two is not skipped.
    now = Date.now(),
    shownAt = useRef(now);
  shownAt.current = now;
  useEffect(() => {
    const delay = quotaUpdateDelay(quotas, shownAt.current);
    const shown = () => {
      if (!document.hidden) setTick((t) => t + 1);
    };
    document.addEventListener("visibilitychange", shown);
    const timer =
      delay === undefined
        ? undefined
        : setTimeout(() => setTick((t) => t + 1), delay);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [quotas, tick]);
  return now;
}

export function QuotaSummaryButton({
  provider,
  quotas,
  now,
  onOpen,
}: {
  provider: HarnessId;
  quotas?: ProviderQuota[];
  now: number;
  onOpen: () => void;
}) {
  const quota = quotas?.find((q) => q.provider === provider);
  // A provider's own bucket, else its first, such as Antigravity's first model group.
  const quotaWindows =
    (quota?.buckets.find((b) => b.id === provider) ?? quota?.buckets[0])
      ?.windows || [];
  const quotaStatus =
    !quota?.checkedAt || !quotaWindows.length
      ? "Not reported yet"
      : quotaStale(quota, now)
        ? "Snapshot out of date"
        : undefined;
  // One aligned row per window: label, remaining, time to reset.
  const quotaRows = quotaStatus
    ? []
    : quotaWindows.map((w) => {
        const remaining = quotaRemaining(w, now);
        const resetIn = quotaResetIn(w, now);
        return [
          w.windowMinutes === 300
            ? "5h"
            : w.windowMinutes === 10080
              ? "Week"
              : quotaWindowLabel(w),
          remaining === undefined ? "updating" : `${remaining}% left`,
          resetIn ? `resets ${resetIn}` : "",
        ];
      });
  return (
    <button
      className="quota-launch"
      aria-label="View subscription quota"
      title="Account-wide subscription quota"
      onClick={onOpen}
    >
      <span className="sidebar-text">
        {harnessInfo[provider].name} quota
        <small className="quota-summary">
          {quotaStatus ? (
            <span className="quota-status">{quotaStatus}</span>
          ) : (
            quotaRows.flat().map((cell, i) => <span key={i}>{cell}</span>)
          )}
        </small>
      </span>
    </button>
  );
}

export function QuotaDialog({
  quotas,
  now,
  onClose,
}: {
  quotas: ProviderQuota[];
  now: number;
  onClose: () => void;
}) {
  return (
    <Modal title="Subscription quota" onClose={onClose}>
      <p className="hint">
        Remaining account-wide allowance, including usage outside this
        workbench. Refreshes about every five minutes; values come from the
        provider, not token-count estimates.
      </p>
      {harnessIds.map((provider) => {
        const quota = quotas.find((q) => q.provider === provider);
        const stale = quotaStale(quota, now);
        return (
          <section
            className="quota-card"
            key={provider}
            aria-label={`${harnessInfo[provider].name} quota`}
          >
            <h3>{harnessInfo[provider].name}</h3>
            {!quota?.buckets.length ? (
              <p className="hint">
                Quota is not available yet. The worker needs a connected{" "}
                {harnessInfo[provider].name} subscription.
              </p>
            ) : (
              quota.buckets.map((bucket) => (
                <div key={bucket.id}>
                  {(quota.buckets.length > 1 || bucket.name) && (
                    <h4>{bucket.name || bucket.id}</h4>
                  )}
                  {bucket.windows.map((window, i) => {
                    const remaining = quotaRemaining(window, now),
                      label = quotaWindowLabel(window),
                      resetIn = quotaResetIn(window, now);
                    return (
                      <div className="quota-window" key={i}>
                        <div className="quota-window-heading">
                          <span>{label}</span>
                          <strong>
                            {remaining === undefined
                              ? "Awaiting reset update"
                              : `${remaining}% ${stale ? "last reported remaining" : "remaining"}`}
                          </strong>
                        </div>
                        {remaining !== undefined && (
                          <div
                            className={`quota-track ${remaining <= 10 ? "low" : ""}`}
                            role="progressbar"
                            aria-label={`${provider} ${label} remaining quota`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={remaining}
                          >
                            <span style={{ width: `${remaining}%` }} />
                          </div>
                        )}
                        <p className="hint">
                          {window.resetsAt
                            ? `Resets ${resetIn ? `in ${resetIn} · ` : ""}${new Date(window.resetsAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
                            : "Reset time not reported"}
                        </p>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
            {quota?.checkedAt && (
              <p className="hint">
                {stale ? "Snapshot may be out of date. " : ""}Last checked{" "}
                {new Date(quota.checkedAt).toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
                .
              </p>
            )}
            {quota?.error && <p className="hint">{quota.error}</p>}
          </section>
        );
      })}
    </Modal>
  );
}
