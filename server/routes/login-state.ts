import { now, type Store } from "../store.ts";
import { redact } from "../domain.ts";
import type { HarnessLoginState } from "../../shared/types.ts";
import type { LoginState } from "./context.ts";

/**
 * In-memory subscription sign-in states reported by the worker. Prompts hold
 * one-time codes, so they stay in memory and out of stored events.
 */
export function createLoginState(store: Store): LoginState {
  const logins = new Map<string, HarnessLoginState>();
  // Sign-ins whose latest change no event announced yet: one whose write
  // failed is announced by the next worker report or stream heartbeat, so
  // Settings never waits on a prompt it was not told about.
  const unannounced = new Set<string>();
  const announceLogins = () => {
    for (const harness of unannounced) {
      const state = logins.get(harness);
      if (state)
        store.event("subscription.login.updated", {
          harness: state.harness,
          status: state.status,
        });
      unannounced.delete(harness);
    }
  };
  const noteLogin = (state: HarnessLoginState) => {
    logins.set(state.harness, state);
    unannounced.add(state.harness);
  };
  /**
   * Takes a sign-in state the worker sent unless a newer one is already held:
   * replies and reports can arrive out of order, such as a prompt reported
   * before the start call that began it returns. Returns whether it changed.
   */
  const reconcileLogin = (state: HarnessLoginState) => {
    const held = logins.get(state.harness);
    if (
      held?.version !== undefined &&
      state.version !== undefined &&
      state.version <= held.version
    )
      return false;
    noteLogin(state);
    return true;
  };
  // The last worker report whose sign-ins were taken, by worker process.
  let lastLoginReport: { instance: string; sequence: number } | undefined;

  return {
    list: () => [...logins.values()],
    changed(state) {
      reconcileLogin(state);
      announceLogins();
      // An older answer shows what is current instead.
      return logins.get(state.harness) ?? state;
    },
    /** Announces what is still pending; a failure waits for the next try. */
    retry() {
      try {
        announceLogins();
      } catch (error) {
        console.error(`Sign-in announcement: ${redact(String(error))}`);
      }
    },
    applyWorkerStatus(b) {
      // The report carries the worker's latest sign-ins, prompts included, so
      // one whose own report was lost or that this application, restarted,
      // never held, still reaches Settings. They stay in memory, never stored.
      const { logins: reported = [], loginSnapshot: snapshot } = b;
      // A report delayed behind a newer one from the same worker process says
      // nothing current of its sign-ins.
      const stale =
        !!snapshot &&
        lastLoginReport?.instance === b.id &&
        snapshot.sequence <= lastLoginReport.sequence;
      if (snapshot && !stale)
        lastLoginReport = { instance: b.id, sequence: snapshot.sequence };
      if (!stale) {
        for (const state of reported) reconcileLogin(state);
        // A sign-in the worker no longer runs (it restarted) cannot finish.
        // Only a report sampled after the state was issued can say so; one
        // without its sample's version falls back to the state's age.
        for (const state of logins.values())
          if (
            ["starting", "awaiting_user", "verifying"].includes(state.status) &&
            b.activeLogins &&
            !b.activeLogins.includes(state.harness) &&
            (snapshot
              ? state.version === undefined || state.version <= snapshot.version
              : Date.now() - Date.parse(state.at) > 10_000)
          )
            noteLogin({
              harness: state.harness,
              status: "failed",
              message: "Sign-in was interrupted. Start it again.",
              at: now(),
              // As of the sample that found it gone: anything newer the
              // worker says supersedes it.
              ...((snapshot?.version ?? state.version) !== undefined && {
                version: snapshot?.version ?? state.version,
              }),
            });
      }
    },
  };
}
