// One notification per provider limit. When a limit pauses sessions that
// resume by themselves, across all of an owner's projects, the first pause
// waits for others and then a single notice tells the owner. The decision and
// the wait are a record (LimitNotice), so a restart neither loses nor repeats
// it; push sends it and browser tabs read it from the workbench state.
import {
  heldNotification,
  limitNotification,
  limitTag,
  sessionLink,
  turnTag,
} from "../shared/notifications.ts";
import type { LimitNotice, Provider, Session } from "../shared/types.ts";
import type { Domain } from "./domain.ts";
import type { createPush } from "./push.ts";
import { signals } from "./signals.ts";
import { entity, now, type Store } from "./store.ts";

/** How long the first pause waits for other sessions to pause too. */
const collectFor = 60_000;
/** A reset has to move this much later to be news. */
const movedBy = 60 * 60_000;
/** Without a known reset, sessions retry hourly: they are told this rarely. */
const unknownEvery = 6 * 60 * 60_000;

/**
 * Whether a limit is news after the last notice. That one covers its
 * provider until the reset it named, or for a while when it knew none: a
 * known reset is news once it lies more than an hour past that, an unknown
 * one only when that is over.
 */
export function limitIsNews(
  last: Pick<LimitNotice, "sentAt" | "resetAt"> | undefined,
  resetAt: string | undefined,
  at = Date.now(),
) {
  const reset = resetAt === undefined ? undefined : Date.parse(resetAt);
  // About to resume.
  if (reset !== undefined && reset <= at) return false;
  if (!last?.sentAt) return true;
  const quiet = Date.parse(last.sentAt) + unknownEvery;
  const covered = last.resetAt ? Date.parse(last.resetAt) : quiet;
  return reset === undefined
    ? at >= Math.max(covered, quiet)
    : reset > covered + movedBy;
}

export function createLimitNotices(
  store: Store,
  domain: Pick<Domain, "awaitingLimit" | "limitPaused" | "limitHeld">,
  push: ReturnType<typeof createPush>["queue"],
) {
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Subscribes after the automations, as push does.
  signals(store).subscribe("limit-notices", (signal) => {
    if (signal.kind !== "turn.needs_owner" || !signal.sessionId) return;
    const s = store.get("sessions", signal.sessionId);
    // A report-back turn is quiet, however it ends (`turnNotification`).
    if (!s || s.reportTurn || !domain.limitPaused(s)) return;
    store.put("sessions", { ...s, limited: "resumes" });
    const e = store.require("executions", s.limitedRun!);
    const id = `${s.ownerId}:${e.harness}`;
    const known = store.get("limitNotices", id);
    if (
      known?.dueAt ||
      !limitIsNews(known, e.resetKnown ? e.retryAt : undefined)
    )
      return;
    store.put("limitNotices", {
      ...(known ?? {
        ...entity(id),
        ownerId: s.ownerId,
        provider: e.harness,
      }),
      dueAt: new Date(Date.now() + collectFor).toISOString(),
    });
    schedule();
  });

  // A session left to the notice that no longer resumes by itself needs the
  // owner after all, before the notice goes out or later. Unless they stopped
  // it, which holds its run too.
  function recheck(s: Session | undefined) {
    if (
      s?.limited !== "resumes" ||
      s.status !== "paused" ||
      domain.limitPaused(s)
    )
      return;
    const after = store.put("sessions", {
      ...s,
      limited: !s.stopped && domain.limitHeld(s) ? "held" : undefined,
    });
    const body = heldNotification(s, after);
    if (body)
      push({
        ownerId: s.ownerId,
        sessionId: s.id,
        title: s.title,
        body,
        tag: turnTag(s.id),
        url: sessionLink(s.id),
      });
  }
  store.observe("sessions", (_, after) =>
    recheck(store.get("sessions", after.id)),
  );
  store.observe("executions", (before, after) => {
    if (after.resumeHeld && !before?.resumeHeld)
      recheck(store.get("sessions", after.sessionId));
  });

  /** The owner's sessions a provider's limit holds now, and when they resume. */
  function held(ownerId: string, provider: Provider) {
    // Each session's resets: undefined while one of its runs has none known.
    // One whose reset has passed is about to resume.
    const waiting = store
      .all("sessions", { ownerId, status: "paused" })
      .filter((s) => !s.reportTurn)
      .map((s) => domain.awaitingLimit(s).filter((e) => e.harness === provider))
      .filter((runs) => runs.length)
      .map((runs) =>
        runs.every((e) => e.resetKnown)
          ? Math.max(...runs.map((e) => Date.parse(e.retryAt!)))
          : undefined,
      )
      .filter((reset) => reset === undefined || reset > Date.now());
    const resets = waiting
      .flatMap((reset) => reset ?? [])
      .sort((a, b) => a - b);
    const last = resets.at(-1);
    return {
      sessions: waiting.length,
      resetAt: last === undefined ? undefined : new Date(last).toISOString(),
      unknown: resets.length < waiting.length || undefined,
      staggered:
        (last !== undefined && last - resets[0] > movedBy) || undefined,
    };
  }

  /** Tells the owner what is due, if sessions are still paused on it. */
  function run() {
    store.transaction(() => {
      for (const n of store.all("limitNotices")) {
        if (!n.dueAt || n.dueAt > now()) continue;
        const current = held(n.ownerId, n.provider);
        const news =
          (current.resetAt && limitIsNews(n, current.resetAt)) ||
          (current.unknown && limitIsNews(n, undefined));
        if (!news) {
          store.put("limitNotices", { ...n, dueAt: undefined });
          continue;
        }
        const sent = store.put("limitNotices", {
          ...n,
          ...current,
          dueAt: undefined,
          sentAt: now(),
        });
        push({
          ownerId: n.ownerId,
          ...limitNotification(sent),
          tag: limitTag(n.provider),
          url: "/",
          ...(sent.resetAt && {
            timed: {
              at: sent.resetAt,
              body: limitNotification(sent, "{when}").body,
            },
          }),
        });
        // Open tabs read the state again and show it.
        store.event("limit.reached", { provider: n.provider });
      }
    });
    schedule();
  }
  function schedule(atLeast = 0) {
    clearTimeout(timer);
    const [next] = store
      .all("limitNotices")
      .flatMap((n) => (n.dueAt ? Date.parse(n.dueAt) : []))
      .sort((a, b) => a - b);
    if (next === undefined) return;
    timer = setTimeout(
      () => {
        try {
          run();
        } catch (e) {
          console.error(`Limit notices failed: ${(e as Error).message}`);
          schedule(collectFor);
        }
      },
      Math.max(next - Date.now(), atLeast),
    );
    timer.unref?.();
  }
  // Notices a restart left waiting.
  schedule();
  return { run };
}
