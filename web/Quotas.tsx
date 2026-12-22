import { useEffect, useRef, useState } from "react";
import {
  harnessIds,
  harnessInfo,
  type HarnessId,
} from "../shared/harnesses.ts";
import {
  mainQuotaBucket,
  quotaLowAt,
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

/** Every connected provider's main quota: a row each, a column per window,
 * shortest first. */
export function QuotaSummaryButton({
  provider,
  subscriptions,
  quotas,
  now,
  onOpen,
}: {
  /** The provider in use, which stands out. */
  provider: HarnessId;
  subscriptions?: Partial<Record<HarnessId, boolean>>;
  quotas?: ProviderQuota[];
  now: number;
  onOpen: () => void;
}) {
  const reported = (id: HarnessId) => quotas?.find((q) => q.provider === id);
  const connected = harnessIds.filter(
    (id) => subscriptions?.[id] || reported(id)?.buckets.length,
  );
  const rows = (connected.length ? connected : [provider]).map((id) => {
    const quota = reported(id),
      windows = mainQuotaBucket(quota)?.windows ?? [];
    return {
      id,
      windows,
      reported: !!quota?.checkedAt && windows.length > 0,
      // Its windows keep their columns, without values; the dialog says why.
      stale: quotaStale(quota, now),
    };
  });
  const columns = [
    ...new Set(rows.flatMap((r) => r.windows.map((w) => w.windowMinutes))),
  ].sort((a, b) => a - b);
  return (
    <button
      className="quota-launch"
      aria-label="View subscription quota"
      title="Account-wide subscription quota"
      onClick={onOpen}
    >
      <span
        // Reset times fit beside two windows at most.
        className={`sidebar-text quota-summary ${columns.length > 2 ? "brief" : ""}`}
        // Each window's column follows a gap that narrows when space is short.
        style={{
          gridTemplateColumns: `auto repeat(${Math.max(1, columns.length)}, minmax(5px, 12px) auto)`,
        }}
      >
        {rows.map((row) => (
          <span
            className={`quota-row ${row.id === provider ? "current" : ""}`}
            data-provider={row.id}
            key={row.id}
          >
            <span className="quota-name">{harnessInfo[row.id].name}</span>
            {!row.reported ? (
              <span className="quota-status">Not reported yet</span>
            ) : (
              columns.map((windowMinutes, i) => {
                const style = { gridColumn: 2 * i + 3 };
                const window = row.windows.find(
                  (w) => w.windowMinutes === windowMinutes,
                );
                if (!window || row.stale)
                  return (
                    <span key={windowMinutes} style={style}>
                      –
                    </span>
                  );
                const remaining = quotaRemaining(window, now);
                if (remaining === undefined)
                  return (
                    <span key={windowMinutes} style={style}>
                      updating
                    </span>
                  );
                const resetIn = quotaResetIn(window, now);
                return (
                  <span
                    key={windowMinutes}
                    style={style}
                    className={remaining <= quotaLowAt ? "low" : undefined}
                  >
                    {remaining}%
                    {resetIn && <span className="quota-reset"> {resetIn}</span>}
                  </span>
                );
              })
            )}
          </span>
        ))}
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
                            className={`quota-track ${remaining <= quotaLowAt ? "low" : ""}`}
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
