import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { SessionLive, SessionView } from "../shared/types.ts";
import { setFocusedSession, turnWatcher } from "./notifications.ts";
import { currentPlace, replacePlace, visit } from "./places.ts";
import {
  createRefresher,
  PartsFailed,
  type Covered,
  type Parts,
} from "./refresh.ts";
import {
  api,
  ApiError,
  readDeadline,
  transient,
  unreachable,
  UnreadableAnswer,
} from "./ui.tsx";
import {
  readRecent,
  recentKey,
  type ActionRunner,
  type State,
} from "./app-types.ts";

/** A read of a session's view under way, and the replay position it was asked at. */
type ViewRead = {
  askedAt: number;
  owner: boolean;
  // When it started among reads of views: a read started later sees at
  // least what it would have.
  seq: number;
  request?: unknown;
};

/** An automatic read of a view that waits for its session's retry instead. */
class ViewWaiting extends Error {
  constructor() {
    super("The view is read again once its retry is due");
  }
}

/** Runs `run` now in the foreground, or once the app is shown again. */
function whenVisible(run: () => void) {
  if (!document.hidden) return run();
  const shown = () => {
    if (document.hidden) return;
    document.removeEventListener("visibilitychange", shown);
    run();
  };
  document.addEventListener("visibilitychange", shown);
}

/** The list with `item` in place of the entry with its id, or added. */
function upsert<T extends { id: string }>(list: T[], item: T) {
  return list.some((x) => x.id === item.id)
    ? list.map((x) => (x.id === item.id ? item : x))
    : [...list, item];
}

/**
 * Reads a snapshot, refusing an answer that is not one: a gateway can send
 * an empty or foreign body with a success status. Refused as unreadable,
 * it is retried like a restarting workbench instead of breaking the view.
 */
function readSnapshot<T>(path: string, valid: (value: unknown) => boolean) {
  return api<T>(path, "GET", undefined, { deadline: readDeadline }).then(
    (value) => {
      if (!valid(value)) throw new UnreadableAnswer(200);
      return value;
    },
  );
}

const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const readView = (id: string) =>
  readSnapshot<SessionView>(`/sessions/${id}`, (v) => {
    const r = asObj(v);
    return (
      typeof r?.cursor === "number" &&
      asObj(r.session)?.id === id &&
      Array.isArray(r.messages) &&
      Array.isArray(r.executions)
    );
  });

const readState = () =>
  readSnapshot<State>("/state", (v) => {
    const r = asObj(v);
    return (
      typeof r?.cursor === "number" &&
      Array.isArray(r.sessions) &&
      Array.isArray(r.projects)
    );
  });

export function useWorkbenchSync({
  selected,
  setSelected,
}: {
  selected: string | undefined;
  setSelected: (id: string | undefined) => void;
}): {
  state: State | undefined;
  view: SessionView | undefined;
  setView: Dispatch<SetStateAction<SessionView | undefined>>;
  error: string;
  setError: Dispatch<SetStateAction<string>>;
  connected: boolean;
  selectedRef: RefObject<string | undefined>;
  refresh: (parts?: Parts, options?: { background?: boolean }) => Promise<void>;
  action: ActionRunner;
  load: (
    id: string,
    opts?: { after?: number; owner?: boolean; retrying?: boolean },
  ) => Promise<SessionView>;
  prefetch: (id: string) => {
    onPointerEnter: () => void;
    onPointerLeave: () => void;
  };
  cancelPrefetch: () => void;
  cachedView: (id: string) => SessionView | undefined;
} {
  const [state, setState] = useState<State>(),
    [view, setView] = useState<SessionView>(),
    [error, setError] = useState(""),
    [connected, setConnected] = useState(false);

  const selectedRef = useRef(selected),
    following = useRef<{
      busy: boolean;
      next?: [string, string, number];
      // Each progress read asked for; a retry yields to a newer one.
      asked: number;
      retry?: ReturnType<typeof setTimeout>;
    }>({
      busy: false,
      asked: 0,
    }),
    cursor = useRef(0),
    // The furthest a snapshot moved the replay position past events the
    // stream had delivered: events up to it reached no view open since. A
    // view read before it, such as a hover prefetch an opening reuses, may
    // lack them.
    skipped = useRef(0),
    watchTurns = useRef(turnWatcher(setSelected)),
    // Recently opened sessions, oldest first, shown at once when the owner
    // returns to them while a fresh view loads.
    views = useRef(new Map<string, SessionView>()),
    // Per session, the turn whose progress was last streamed into its view,
    // and the cursor of the progress event that asked for it.
    streamed = useRef(new Map<string, { at: number; executionId: string }>()),
    // Per session, the latest progress event, which a view loaded after it
    // was sent may not show yet.
    progressed = useRef(
      new Map<string, { cursor: number; executionId: string }>(),
    ),
    // Per session, the cursor of the latest event that changed its full
    // view: a view whose snapshot is older, such as one a hover prefetched
    // before a turn completed, is read again when the session opens.
    invalidated = useRef(new Map<string, number>()),
    // The cursors the latest state and session view snapshots cover: an
    // event they already show, such as one a reconnected stream replays
    // after the reconnect's own reads, needs no read of its own.
    snapshots = useRef({ state: 0, view: { id: "", cursor: 0 } }),
    // The application process the latest state came from.
    stateInstance = useRef<string | undefined>(undefined),
    // Per session, its view's read under way, and the replay position when
    // it was asked for: its snapshot covers at least that.
    loading = useRef(
      new Map<string, ViewRead & { request: Promise<SessionView> }>(),
    ),
    // Reads of views started so far, and per session the latest started
    // that loaded.
    viewReads = useRef(0),
    viewFresh = useRef(new Map<string, number>()),
    // The first read that may follow the latest gap in the stream: one
    // started before it can miss what the stream no longer replays, so it
    // answers no caller afterwards.
    viewGap = useRef(0),
    // The open session's retry after its view failed to load, whichever
    // read failed: one at a time, a little later each time, with the error
    // it shows meanwhile. Only a read started at or after `from` answers
    // it: one started after the reads that failed, and after the automatic
    // reads asked for while it waits. Until `until`, none of those reads on
    // its own.
    viewRetry = useRef<{
      id: string;
      tries: number;
      from: number;
      until: number;
      timer?: ReturnType<typeof setTimeout>;
      shown?: string;
    }>(undefined),
    prefetchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  selectedRef.current = selected;

  /** Caches a loaded view and shows it if its session is open, unless a newer one is known. */
  function remember(next: SessionView) {
    const id = next.session.id,
      known = views.current.get(id);
    if (known && known.cursor > next.cursor) return known;
    // A full view taken before the progress event the latest streamed answer
    // followed keeps that progress: the reply and turn as followed are newer
    // than its own. One that covers the event already shows it, perhaps
    // without the reply, which an unrelated later event may have put outside
    // its message window: the answer's own cursor, moved on by that event,
    // says nothing of this. Progress after the view is followed again.
    const followed = streamed.current.get(id);
    if (followed && known && next.cursor < followed.at) {
      const replyId = `reply-${followed.executionId}`,
        reply = known.messages.find((m) => m.id === replyId),
        execution = known.executions.find((e) => e.id === followed.executionId);
      next = {
        ...next,
        messages: reply ? upsert(next.messages, reply) : next.messages,
        executions: execution
          ? upsert(next.executions, execution)
          : next.executions,
      };
    } else if (followed) streamed.current.delete(id);
    views.current.delete(id);
    views.current.set(id, next);
    // Only a few views stay cached; they carry messages and small artifacts.
    for (const old of views.current.keys())
      if (views.current.size > 8 && old !== selectedRef.current)
        views.current.delete(old);
    if (selectedRef.current === id) setView(next);
    return next;
  }

  /**
   * Follows progress the stream announced while the session's view was
   * missing or loading: the event is behind the cursor, and the view, read
   * before it, cannot show it.
   */
  function catchUp(next: SessionView) {
    const id = next.session.id,
      latest = progressed.current.get(id);
    if (latest && latest.cursor > next.cursor && selectedRef.current === id)
      void follow(id, latest.executionId, latest.cursor);
    return next;
  }

  function noteView(next: SessionView) {
    const seen = snapshots.current.view;
    if (seen.id !== next.session.id || seen.cursor < next.cursor)
      snapshots.current.view = { id: next.session.id, cursor: next.cursor };
  }

  /**
   * Loads a session's view: the one loader for opening, startup, refreshes
   * and prefetches. A read already under way is shared when it was asked
   * for at or after `after`, the replay position its snapshot must cover;
   * by default any is. Whichever read of the open session fails, one retry
   * follows, shared by every caller: until it is due, automatic reads of
   * that session read nothing, only raising what the retry must cover, and
   * fail with a ViewWaiting. Only the owner's reads go ahead.
   */
  function load(
    id: string,
    { after = -1, owner = false, retrying = false } = {},
  ): Promise<SessionView> {
    const pending = loading.current.get(id),
      retry = viewRetry.current?.id === id ? viewRetry.current : undefined;
    if (
      pending &&
      pending.askedAt >= after &&
      pending.seq >= viewGap.current &&
      (!retrying || !retry || pending.seq >= retry.from)
    ) {
      pending.owner ||= owner;
      return pending.request;
    }
    if (!owner && !retrying && retry && Date.now() < retry.until) {
      retry.from = viewReads.current;
      return Promise.reject(new ViewWaiting());
    }
    // Whether the owner asked for it, now or by joining it later.
    const entry: ViewRead = {
      askedAt: cursor.current,
      owner,
      seq: viewReads.current++,
    };
    const request: Promise<SessionView> = readView(id)
      .then(
        (next) => {
          noteView(next);
          viewFresh.current.set(
            id,
            Math.max(viewFresh.current.get(id) ?? -1, entry.seq),
          );
          viewLoaded(id, entry.seq);
          return catchUp(remember(next));
        },
        (error) => {
          viewFailed(id, error, entry);
          throw error;
        },
      )
      .finally(() => {
        if (loading.current.get(id)?.request === request)
          loading.current.delete(id);
      });
    entry.request = request;
    loading.current.set(
      id,
      entry as typeof entry & { request: typeof request },
    );
    return request;
  }

  /**
   * A read of a session's view, started as `seq`, loaded. It answers the
   * session's retry only when it started after what the retry waits for:
   * an older read finishing after a newer one failed leaves that retry due.
   */
  function viewLoaded(id: string, seq: number) {
    const retry = viewRetry.current;
    if (retry?.id !== id || seq < retry.from) return;
    clearTimeout(retry.timer);
    viewRetry.current = undefined;
    const stale = retry.shown;
    if (stale !== undefined)
      setError((current) => (current === stale ? "" : current));
  }

  /**
   * A failed read of a session's view. Only the open session's is retried:
   * a transient failure (a restarting proxy, a stalled or unreadable answer,
   * a server error) is read again while the session stays open and the app
   * is in the foreground. A server error shows meanwhile, until it loads.
   * A read that one started after it answers for, loaded or still under
   * way, fails without an error or a retry: the newer one decides. A view
   * cached before it never does, whatever its cursor: after a gap in the
   * stream, as when missed events expired, that cursor says nothing of what
   * happened since.
   */
  function viewFailed(id: string, error: Error, read: ViewRead) {
    if (sessionGone(id, error)) return;
    if ((viewFresh.current.get(id) ?? -1) > read.seq) return;
    const newer = loading.current.get(id);
    if (newer && newer !== read && newer.seq > read.seq) {
      newer.owner ||= read.owner;
      return;
    }
    if (!transient(error)) return setError(error.message);
    let retry = viewRetry.current;
    if (retry?.id !== id) {
      clearTimeout(retry?.timer);
      retry = viewRetry.current = {
        id,
        tries: 0,
        from: read.seq + 1,
        until: 0,
      };
    }
    retry.from = Math.max(retry.from, read.seq + 1);
    // Asked for by the owner, even an unreachable workbench shows, as for
    // the state; otherwise it shows as disconnected.
    if (read.owner || !unreachable(error))
      setError((retry.shown = String(error.message)));
    // Another read failed while this retry waits: it answers both.
    if (retry.timer) return;
    const waiting = retry,
      ms = Math.min(30_000, 1_000 * 2 ** waiting.tries++);
    waiting.until = Date.now() + ms;
    waiting.timer = setTimeout(() => {
      waiting.timer = undefined;
      whenVisible(() => {
        if (viewRetry.current === waiting && selectedRef.current === id)
          void load(id, {
            after: cursor.current,
            retrying: true,
          }).catch(() => {});
      });
    }, ms);
  }

  /**
   * Handles a failed load of a session's view that needs no error: one the
   * owner already left, or one that no longer exists.
   */
  function sessionGone(id: string, error: Error) {
    // An older request must never undo navigation to another session.
    if (selectedRef.current !== id) return true;
    if (error instanceof ApiError && error.status === 404) {
      views.current.delete(id);
      localStorage.setItem(
        recentKey,
        JSON.stringify(readRecent().filter((recent) => recent !== id)),
      );
      selectedRef.current = undefined;
      // Going back to a session that is gone shows the overview in its place.
      if (currentPlace()?.session === id) replacePlace({});
      setSelected(undefined);
      setView(undefined);
      return true;
    }
    return false;
  }

  // Pausing on a session that isn't cached loads it before the click.
  const prefetch = (id: string) => ({
    onPointerEnter: () => {
      clearTimeout(prefetchTimer.current);
      if (!views.current.has(id))
        prefetchTimer.current = setTimeout(() => {
          // A click meanwhile may already have loaded it; a hidden app,
          // backgrounded just after the hover, reads nothing.
          if (!views.current.has(id) && !document.hidden)
            void load(id).catch(() => {});
        }, 120);
    },
    onPointerLeave: () => clearTimeout(prefetchTimer.current),
  });

  /**
   * Reloads the parts a refresh asks for, the open session's view alongside
   * the state, saying what each snapshot covers. A part that failed is
   * reported as such, so the other one, loaded, isn't read again.
   */
  async function loadParts(want: {
    state: boolean;
    view: boolean;
    owner?: boolean;
  }): Promise<Covered> {
    const id = selectedRef.current,
      // The loader retries a view that failed, so a refresh never does.
      viewing =
        id && want.view
          ? load(id, { after: cursor.current, owner: want.owner })
          : undefined,
      stating = want.state ? readState() : undefined;
    viewing?.catch(() => {});
    const covered: Covered = {},
      failing = { state: false, view: false };
    let failure: Error | undefined;
    // The state shows as soon as it arrives, without waiting for the view.
    if (stating)
      await stating.then(
        (next) => {
          setState(next);
          stateInstance.current = next.instance;
          watchTurns.current(next.sessions, next.merges);
          covered.state = next.cursor;
          snapshots.current.state = Math.max(
            snapshots.current.state,
            next.cursor,
          );
        },
        (error) => {
          failure = error;
          failing.state = true;
        },
      );
    if (id && viewing)
      await viewing.then(
        (next) => {
          // Its cursor covers only the session it shows: once the owner
          // moved to another, a refresh due for that one still runs.
          if (selectedRef.current === id) covered.view = next.cursor;
        },
        () => {},
      );
    // Where the event stream may resume: only past what every snapshot just
    // loaded covers. The open view, read first, can be older than the state,
    // and events between the two would otherwise never reach it. Without the
    // open view beside it, the state says nothing of the view. A part that
    // failed is read again whole, so what the others covered still counts:
    // a stream opened after a failed startup state resumes from the loaded
    // view instead of from the server's present, which would skip progress
    // saved in between. It counts only while what it read is still what
    // shows: a session opened meanwhile, even from the overview, may have a
    // view older than the state, and the first stream's starting point waits
    // for that view instead.
    if (want.state && selectedRef.current === id && (!id || viewing)) {
      const resume = Math.min(
        covered.state ?? Infinity,
        covered.view ?? Infinity,
      );
      if (resume !== Infinity)
        if (resume > cursor.current) {
          cursor.current = resume;
          skipped.current = Math.max(skipped.current, resume);
        }
    }
    if (failure) throw new PartsFailed(failure, failing);
    return covered;
  }

  const latestLoad = useRef(loadParts);
  latestLoad.current = loadParts;
  const refresher = useRef<ReturnType<typeof createRefresher>>(undefined);
  refresher.current ??= createRefresher({
    load: (want) => latestLoad.current(want),
    paused: () => document.hidden,
    whenResumed: whenVisible,
    setError,
    setConnected,
  });

  /**
   * Reloads the workbench state and the open session's view, or one of them.
   * Background refreshes, which the owner didn't ask for, show an unreachable
   * workbench as disconnected rather than as an error.
   */
  const refresh = (parts?: Parts, options?: { background?: boolean }) =>
    refresher.current!(parts, options);

  /**
   * Follows a running turn of the open session: its progress and the part of
   * its streaming reply this view lacks, without reloading the whole view.
   * `at` is the cursor of the progress event that asked: a full snapshot
   * taken at or after it already shows that progress, so the answer, which
   * may be for a turn that finished long ago, is dropped rather than merged.
   * Merged, a reply outside that snapshot's message window would show again
   * after newer messages.
   */
  async function follow(
    sessionId: string,
    executionId: string,
    at: number,
    attempt = 0,
  ): Promise<void> {
    const covered = () => (views.current.get(sessionId)?.cursor ?? -1) >= at;
    if (covered()) return;
    // A hidden app reads nothing in the background; it follows on showing.
    if (document.hidden)
      return whenVisible(() => {
        if (selectedRef.current === sessionId)
          void follow(sessionId, executionId, at, attempt);
      });
    if (following.current.busy) {
      following.current.next = [sessionId, executionId, at];
      return;
    }
    following.current.busy = true;
    clearTimeout(following.current.retry);
    const asked = ++following.current.asked;
    try {
      const replyId = `reply-${executionId}`,
        known = views.current.get(sessionId);
      if (!known) return;
      // What this view holds of the reply: its length locates the new part
      // only within the same generation of its text.
      const sent = known.messages.find((m) => m.id === replyId),
        from = sent?.content.length ?? 0,
        generation = sent?.replyGeneration ?? 0;
      const live = await api<SessionLive>(
        `/sessions/${sessionId}/live?execution=${encodeURIComponent(executionId)}&from=${from}${sent ? `&generation=${generation}` : ""}`,
        "GET",
        undefined,
        { deadline: readDeadline },
      );
      const current = views.current.get(sessionId);
      // A view loaded after this answer was taken, such as the completed
      // turn's, already knows more than it, as does one loaded meanwhile
      // that covers the event that asked.
      if (!current || live.cursor < current.cursor || covered()) return;
      const held = current.messages.find((m) => m.id === replyId);
      // The view changed meanwhile, so the reply's new part no longer fits it.
      if (
        live.reply &&
        !live.reply.reset &&
        ((held?.content.length ?? 0) !== from ||
          (held?.replyGeneration ?? 0) !== generation)
      )
        // Read in the background: the owner asked for none of it, and a
        // hidden app reads it once shown.
        return void refresh({ state: false, view: true }, { background: true });
      // This answer is the newest progress, so no earlier one overrides it.
      streamed.current.delete(sessionId);
      remember({
        ...current,
        executions: upsert(current.executions, live.execution),
        messages: live.reply
          ? upsert(current.messages, {
              ...live.reply.message,
              content: live.reply.reset
                ? live.reply.message.content
                : (held?.content ?? "") + live.reply.message.content,
            })
          : current.messages,
      });
      // Recorded after the merge, whose view cursor is older than the answer.
      streamed.current.set(sessionId, { at, executionId });
    } catch {
      // The event that asked is behind the cursor, and the turn may say
      // nothing more for minutes: read again, a little later each time, while
      // the session stays open and nothing newer asked. After about half a
      // minute the whole view reloads instead, retrying on its own.
      if (following.current.next || selectedRef.current !== sessionId) return;
      if (attempt >= 5)
        return void refresh({ state: false, view: true }, { background: true });
      following.current.retry = setTimeout(
        () => {
          if (
            following.current.asked === asked &&
            selectedRef.current === sessionId
          )
            whenVisible(() => {
              if (
                following.current.asked === asked &&
                selectedRef.current === sessionId
              )
                void follow(sessionId, executionId, at, attempt + 1);
            });
        },
        1_000 * 2 ** attempt,
      );
    } finally {
      following.current.busy = false;
      const next = following.current.next;
      following.current.next = undefined;
      if (next && next[0] === selectedRef.current) void follow(...next);
    }
  }

  useEffect(() => {
    // Explicit foreground activity renews the login; background refreshes and
    // event streams must not keep an unattended browser signed in forever.
    let lastAttempt = 0;
    const active = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus())
        return;
      if (Date.now() - lastAttempt < 5 * 60_000) return;
      lastAttempt = Date.now();
      void api("/auth/renew", "POST").catch((error) => {
        if (error instanceof ApiError && error.status === 401)
          setError(error.message);
      });
    };
    active();
    window.addEventListener("focus", active);
    document.addEventListener("visibilitychange", active);
    document.addEventListener("pointerdown", active);
    document.addEventListener("keydown", active);
    document.addEventListener("wheel", active, { passive: true });
    return () => {
      window.removeEventListener("focus", active);
      document.removeEventListener("visibilitychange", active);
      document.removeEventListener("pointerdown", active);
      document.removeEventListener("keydown", active);
      document.removeEventListener("wheel", active);
    };
  }, []);

  useEffect(() => {
    let stream: EventSource | undefined,
      closed = false,
      timer: ReturnType<typeof setTimeout>,
      lastEvent = 0;
    const parts = { state: false, view: false, cursor: 0 };
    // Events say what changed: progress of the open session's turn streams
    // into its view; other session events reload the state, and the view only
    // when they concern the open session.
    const update = (e: Event) => {
      const event = JSON.parse((e as MessageEvent).data) as {
        cursor: number;
        type: string;
        sessionId?: string;
        data: { id?: string };
      };
      cursor.current = Math.max(cursor.current, event.cursor);
      lastEvent = Date.now();
      if (event.type === "execution.progress") {
        if (event.sessionId && event.data.id)
          progressed.current.set(event.sessionId, {
            executionId: event.data.id,
            cursor: event.cursor,
          });
        if (
          event.sessionId &&
          event.sessionId === selectedRef.current &&
          event.data.id
        )
          void follow(event.sessionId, event.data.id, event.cursor);
        return;
      }
      parts.state = true;
      parts.cursor = Math.max(parts.cursor, event.cursor);
      if (event.sessionId) {
        invalidated.current.set(
          event.sessionId,
          Math.max(invalidated.current.get(event.sessionId) ?? 0, event.cursor),
        );
        if (event.sessionId === selectedRef.current) parts.view = true;
      }
      clearTimeout(timer);
      // A snapshot that covers the event, such as one a reconnect is already
      // reading when the stream replays what it missed, answers it.
      timer = setTimeout(() => {
        const next = { ...parts },
          seen = snapshots.current;
        parts.state = parts.view = false;
        parts.cursor = 0;
        if (next.cursor <= seen.state) next.state = false;
        if (
          seen.view.id === selectedRef.current &&
          next.cursor <= seen.view.cursor
        )
          next.view = false;
        if (next.state || next.view) void refresh(next, { background: true });
      }, 70);
    };
    // A stream the proxy refused while the workbench restarted stays closed,
    // so it reopens, a little later each time, where the state left off.
    let retries = 0,
      reopening: ReturnType<typeof setTimeout> | undefined,
      opened = false,
      // Whether the stream may have missed events since a connection last
      // opened: an attempt failed, or hiding the app closed or kept one from
      // opening. The replay may no longer have them.
      attemptsFailed = false;
    const open = () => {
      reopening = undefined;
      if (closed) return;
      // Deferred while hidden, as for a tab that starts hidden: what happens
      // until it opens may be gone from replay by then.
      if (document.hidden) return void (attemptsFailed = true);
      stream?.close();
      const next = new EventSource(
        cursor.current ? `/api/events?after=${cursor.current}` : "/api/events",
      );
      stream = next;
      // Whether this connection is the first: a later one reads everything
      // again when it opens.
      let first = false;
      next.onopen = () => {
        retries = 0;
        setConnected(true);
        // A reopened stream may have missed what happened meanwhile. So may
        // the first one after attempts that failed: the reads those attempts
        // made moved the replay position, perhaps past a view still loading,
        // such as a hover prefetch the owner then opened.
        const missed = opened || attemptsFailed;
        if (missed) {
          // What it missed may be gone from replay: only views read from
          // now on show it, never one already under way.
          viewGap.current = viewReads.current;
          void refresh(undefined, { background: true });
        }
        first = !missed;
        opened = true;
        attemptsFailed = false;
      };
      // The first stream may come from an application restarted since the
      // state was read. What the old one showed of the worker and the host
      // has no event to replay, such as a worker that went offline in
      // between, so the state is read again.
      next.addEventListener("hello", (e) => {
        lastEvent = Date.now();
        const { instance } = JSON.parse((e as MessageEvent).data) as {
          instance?: string;
        };
        if (
          first &&
          stateInstance.current &&
          instance &&
          instance !== stateInstance.current
        )
          void refresh({ state: true, view: false }, { background: true });
      });
      next.onerror = () => {
        setConnected(false);
        if (next.readyState === EventSource.CLOSED) failed();
      };
      next.addEventListener("update", update);
      // The server pings a quiet stream, so a quiet stream costs no reloads.
      next.addEventListener("ping", () => (lastEvent = Date.now()));
      // Also when this attempt started, for its deadline.
      lastEvent = Date.now();
    };
    // A stream that could not open, or would not: an EventSource says nothing
    // of why, so ordinary requests find out, showing an expired login as one
    // rather than retrying in silence, and the stream reopens later. Until it
    // does, each attempt (2 seconds apart, then up to 30) also brings the
    // state and the open conversation up to date; they stop once it opens.
    const failed = () => {
      stream?.close();
      stream = undefined;
      attemptsFailed = true;
      if (reopening || closed) return;
      void refresh(undefined, { background: true });
      reopening = setTimeout(open, Math.min(30_000, 2_000 * 2 ** retries++));
    };
    // When the owner opened another session while the first reads ran, they
    // set no replay position: the view they read is not the one open. The
    // stream then resumes from what the state and the open session's view
    // both cover, never from the server's present, which would skip progress
    // saved after that view's snapshot. A view still loading was asked for
    // before the state answered, so it may be older and is waited for; any
    // asked for later is newer than the state.
    async function startingPoint() {
      // The owner may move on while a view loads, to a session whose own
      // read, perhaps a prefetch, is also older than the state: each one
      // open after a wait is waited for in turn.
      for (;;) {
        if (cursor.current) return;
        const asked = selectedRef.current,
          pending = asked ? loading.current.get(asked)?.request : undefined;
        if (!pending) break;
        await pending.catch(() => {});
      }
      const id = selectedRef.current,
        bounds = [
          snapshots.current.state,
          (id && views.current.get(id)?.cursor) || 0,
        ].filter((c) => c > 0);
      if (bounds.length) {
        cursor.current = Math.min(...bounds);
        skipped.current = Math.max(skipped.current, cursor.current);
      }
    }
    // The stream starts where the first state left off, so it never replays
    // history the state already shows.
    let started = false;
    void refresh()
      .then(startingPoint)
      .then(() => {
        started = true;
        open();
      });
    // A stream that neither pings nor updates has stalled somewhere between
    // here and the server: reopening it catches up from the cursor. One still
    // connecting after 20 seconds has failed.
    const watchdog = setInterval(() => {
      if (document.hidden || !stream) return;
      if (stream.readyState === EventSource.OPEN) {
        if (Date.now() - lastEvent > 45_000) open();
      } else if (Date.now() - lastEvent > 20_000) {
        setConnected(false);
        failed();
      }
    }, 5_000);
    // A hidden app (a phone's Home Screen app in the background) keeps no
    // stream; push notifications cover it, and showing it again catches up.
    const visibility = () => {
      if (document.hidden) {
        // Even before the first stream opened: one cancelled while it
        // connected, or never started, leaves a gap its replay may not fill.
        attemptsFailed = true;
        clearTimeout(reopening);
        reopening = undefined;
        stream?.close();
        stream = undefined;
      } else if (started && !stream && !reopening) open();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      closed = true;
      stream?.close();
      clearTimeout(timer);
      clearTimeout(reopening);
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  useEffect(() => {
    setFocusedSession(selected);
    if (selected) visit({ session: selected });
    if (selected) {
      localStorage.setItem("selected-session", selected);
      localStorage.setItem(
        recentKey,
        JSON.stringify(
          [selected, ...readRecent().filter((id) => id !== selected)].slice(
            0,
            20,
          ),
        ),
      );
    } else localStorage.removeItem("selected-session");
    // A session just started arrives with its view already loaded; one opened
    // before shows its cached view while the current one loads.
    setView((v) =>
      v?.session.id === selected
        ? v
        : selected
          ? views.current.get(selected)
          : undefined,
    );
    if (!selected) return;
    void load(selected).then(
      (next) => {
        if (selectedRef.current !== selected) return;
        // A change announced after this view's snapshot, while the
        // session wasn't open, isn't in it: a prefetch read it earlier.
        // So may one the replay position skipped past. The refresh path
        // reads it, waiting while the app is hidden.
        if (
          (invalidated.current.get(selected) ?? 0) > next.cursor ||
          next.cursor < skipped.current
        )
          void refresh({ state: false, view: true }, { background: true });
      },
      // The loader shows the error and retries.
      () => {},
    );
    return () => {
      const retry = viewRetry.current;
      if (retry?.id !== selected) return;
      clearTimeout(retry.timer);
      viewRetry.current = undefined;
    };
  }, [selected]);

  async function action(fn: () => Promise<unknown>) {
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const cancelPrefetch = () => clearTimeout(prefetchTimer.current);
  const cachedView = (id: string) => views.current.get(id);

  return {
    state,
    view,
    setView,
    error,
    setError,
    connected,
    selectedRef,
    refresh,
    action,
    load,
    prefetch,
    cancelPrefetch,
    cachedView,
  };
}
