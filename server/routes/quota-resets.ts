import { createHash } from "node:crypto";
import type { Domain } from "../domain.ts";
import { ensure } from "../domain.ts";
import type { Gateway, QuotaResetAnswer } from "../gateway.ts";
import { entity, now, type Store } from "../store.ts";
import {
  resetRetryable,
  resetSendBefore,
  resetUsable,
  type QuotaResetsReport,
} from "../../shared/quotas.ts";
import type {
  Provider,
  ProviderQuota,
  QuotaResetAttempt,
} from "../../shared/types.ts";

/** What a confirmation was for: one subscription's reset, in any reading. */
const offerOf = ({ login, ref }: { login: string; ref?: string }) =>
  createHash("sha256")
    .update(JSON.stringify([login, ref ?? null]))
    .digest("hex");

/**
 * The owner's use of banked quota resets, which can't be undone. An attempt is
 * saved before the worker is asked, so every try of it, after a timeout or a
 * restart too, carries the same id and names the same reset and subscription.
 */
export function createQuotaResets(
  store: Store,
  domain: Domain,
  gateway: Gateway,
) {
  const recordOf = (provider: Provider) =>
    store.get("quotaResets", provider) ?? { ...entity(provider), provider };
  const save = (provider: Provider, attempt: QuotaResetAttempt) => {
    const record = recordOf(provider),
      attempts = [...(record.attempts ?? [])],
      at = attempts.findIndex((a) => a.id === attempt.id);
    attempts.splice(at < 0 ? attempts.length : at, 1, attempt);
    store.put("quotaResets", { ...record, attempts });
    store.event("quota.updated", { provider });
    return attempt;
  };
  // The names of the reset and the subscription stay here.
  const shown = <T extends { ref?: string; login: string }>({
    ref: _ref,
    login: _login,
    ...rest
  }: T) => rest;
  const view = (quota: ProviderQuota): ProviderQuota => {
    const record = store.get("quotaResets", quota.provider),
      reading = record?.reading,
      attempt = record?.attempts?.at(-1);
    return {
      ...quota,
      resets: reading?.resets && {
        ...shown(reading.resets),
        checkedAt: reading.checkedAt,
        offer: offerOf(reading.resets),
      },
      resetAttempt: attempt && shown(attempt),
    };
  };
  // Attempts this application was waiting for when it stopped.
  store.transaction(() => {
    for (const { provider, attempts } of store.list("quotaResets"))
      for (const attempt of attempts ?? [])
        if (attempt.status === "pending")
          save(provider, { ...attempt, status: "unclear", doneAt: now() });
  });

  return {
    view,
    /** Keeps a reading, unless one begun later is already here. */
    reported({ provider, checkedAt, resets }: QuotaResetsReport) {
      store.transaction(() => {
        const record = recordOf(provider),
          held = record.reading?.checkedAt;
        if (held && Date.parse(held) > Date.parse(checkedAt)) return;
        store.put("quotaResets", {
          ...record,
          reading: { checkedAt, resets },
        });
        store.event("quota.updated", { provider });
      });
    },
    /** Uses the reset the owner was offered, or repeats the unclear attempt
     * with this id. */
    async use(provider: Provider, id: string, offer?: string) {
      const { attempt, send, again } = store.transaction(() => {
        const record = recordOf(provider),
          known = record.attempts?.find((a) => a.id === id);
        if (known && known.status !== "unclear")
          return { attempt: known, send: false, again: true };
        if (known) {
          ensure(
            resetRetryable(known),
            "This attempt can't be repeated safely any more. Nothing was sent.",
            409,
          );
          const attempt = save(provider, { ...known, status: "pending" });
          return { attempt, send: true, again: true };
        }
        const quota = store.get("quotas", provider),
          resets = record.reading?.resets;
        ensure(
          resets && offerOf(resets) === offer,
          "The reset information changed since it was shown. Nothing was used. Look at it again before using a reset.",
          409,
        );
        ensure(
          quota && resetUsable(view(quota)),
          "No reset is known to be usable right now. Nothing was used.",
          409,
        );
        const { ref, login, useBy } = resets;
        const attempt = save(provider, {
          id,
          ref,
          login,
          useBy,
          at: now(),
          status: "pending",
        });
        return { attempt, send: true, again: false };
      });
      if (!send) return shown(attempt);
      const { ref, login } = attempt;
      const { outcome, doneAt = now() }: QuotaResetAnswer = gateway.useReset
        ? await gateway
            .useReset({
              provider,
              requestId: id,
              ref,
              login,
              sendBefore: resetSendBefore(attempt),
            })
            .catch(() => ({ outcome: "unclear" }))
        : { outcome: "not_sent" };
      return store.transaction(() => {
        // Refusing a repeat says nothing of the first try, which may have
        // used the reset.
        const status =
          again && outcome !== "used" && outcome !== "already_used"
            ? "unclear"
            : outcome;
        if (status === "used") domain.limitReset(provider);
        return shown(save(provider, { ...attempt, status, doneAt }));
      });
    },
  };
}
export type QuotaResetUse = ReturnType<typeof createQuotaResets>;
