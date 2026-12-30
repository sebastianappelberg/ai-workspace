import { useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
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
  quotaResets,
  quotaStale,
  quotaUpdateDelay,
  quotaWindowLabel,
  resetRetryable,
  resetUsable,
} from "../shared/quotas.ts";
import type { ProviderQuota } from "../shared/types.ts";
import { api } from "./api.ts";
import { uuid } from "./app-types.ts";
import { Modal } from "./Primitives.tsx";
import { Icon } from "./ui.tsx";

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

const resetCount = (available: number) =>
  `${available || "No"} ${available === 1 ? "reset" : "resets"} available`;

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
      // Their reading lasts longer than the quota's, past its next refresh.
      resets: quota?.error ? 0 : (quotaResets(quota, now)?.available ?? 0),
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
            <span className="quota-name">
              {harnessInfo[row.id].name}
              {row.resets > 0 && (
                <span
                  className="quota-banked"
                  role="img"
                  aria-label={resetCount(row.resets)}
                  title={resetCount(row.resets)}
                >
                  <Icon icon={RotateCcw} />
                </span>
              )}
            </span>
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

/** Where a provider shows usage itself, for those whose resets are read. */
const usagePages: Partial<Record<HarnessId, string>> = {
  codex: "https://chatgpt.com/settings/usage",
  claude: "https://claude.ai/settings/usage",
};

function attemptMessage(
  attempt: NonNullable<ProviderQuota["resetAttempt"]>,
  name: string,
  now: number,
) {
  switch (attempt.status) {
    case "pending":
      return `Asking ${name} to use a reset…`;
    case "used":
      return `Reset used. ${name} refilled your limits; the new values show after the next reading.`;
    case "already_used":
      return `${name} says this reset was already used.`;
    case "not_needed":
      return "No limit needs a reset right now. Nothing was used.";
    case "unavailable":
      return `${name} didn't accept a reset right now. Nothing was used.`;
    case "not_sent":
      return `${name} couldn't be asked. Nothing was used. Check the worker and the ${name} sign-in, then try again.`;
    case "unclear":
      return `It's unclear whether the reset was used: ${name} gave no clear answer. ${
        resetRetryable(attempt, now)
          ? "Checking again repeats the same request, so it can't use a second reset."
          : "It can't be checked again safely: too much time has passed, or the reset has expired. Nothing more is sent."
      }`;
  }
}

/** The provider's banked resets, a button to use one, and how that went. */
function QuotaResetPanel({
  quota,
  now,
}: {
  quota: ProviderQuota;
  now: number;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<string>();
  const { name } = harnessInfo[quota.provider],
    resets = quotaResets(quota, now),
    attempt = quota.resetAttempt,
    retry = resetRetryable(attempt, now),
    usagePage = usagePages[quota.provider];
  const send = async (requestId: string, offer?: string) => {
    setBusy(true);
    setError(undefined);
    try {
      await api(`/subscriptions/${quota.provider}/quota-reset`, "POST", {
        requestId,
        offer,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // Outcomes are news for a day.
  const recent =
    attempt && now - Date.parse(attempt.doneAt ?? attempt.at) < 86_400_000;
  if (!resets && !recent && !error) return null;
  return (
    <div className="quota-resets">
      <div>
        {resets && (
          <p>
            {resetCount(resets.available)}
            {resets.available > 0 &&
              resets.expiresAt &&
              ` · expires ${new Date(resets.expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`}
          </p>
        )}
        <p className="hint" role="status">
          {recent && attemptMessage(attempt, name, now)}
          {recent && attempt.status === "unclear" && !retry && usagePage && (
            <>
              {" See "}
              <a href={usagePage} target="_blank" rel="noreferrer">
                {name}'s own usage page
              </a>
              {" before using another."}
            </>
          )}
        </p>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </div>
      {retry ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void send(attempt!.id)}
        >
          Check again
        </button>
      ) : (
        resetUsable(quota, now) && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (
                confirm(
                  `Use one ${name} reset now? It refills your ${name} limits early and can't be undone.`,
                )
              )
                void send(uuid(), resets!.offer);
            }}
          >
            Use a reset
          </button>
        )
      )}
    </div>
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
            {quota && <QuotaResetPanel quota={quota} now={now} />}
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
