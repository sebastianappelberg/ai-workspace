import { randomBytes } from "node:crypto";
import { streamSSE } from "hono/streaming";
import { authentication } from "../auth.ts";
import { ensure, redact } from "../domain.ts";
import {
  hostSettingsPatch,
  hostStatus,
  requestHostUpdate,
} from "../host-update.ts";
import { owner, type App, type AppDeps } from "./context.ts";

export function registerEventRoutes(app: App, deps: AppDeps) {
  const { store, config, domain, actions, approvals, logins, quotaResets } =
    deps;
  // This application process: what clients were told of the worker and the
  // host lives in its memory, so a stream from another process than the one
  // a client's state came from says so, and the client reads the state again.
  const instance = randomBytes(12).toString("hex");
  // A stream sends a keep-alive after this long without an update.
  const idleInterval = 15_000;
  // While any event stream is open, one check per application, not per
  // stream, notices a worker gone overdue and retries pending sign-in
  // announcements. It only reads unless something changed.
  let watchers = 0,
    liveness: ReturnType<typeof setTimeout> | undefined;

  /**
   * Tracks what clients were shown of something that changes without a
   * write, so clients that no longer reload on a timer still hear of it.
   * State reads and the liveness check observe it through the same record:
   * a change either sees first is announced once. A change whose
   * announcement failed stays pending, even if it changes back before the
   * next look, since a client may have been shown it.
   */
  const announcer = (type: string, label: string) => {
    const shown = new Map<string, { value: string; pending: boolean }>();
    return {
      keys: () => [...shown.keys()],
      observe(key: string, value: string) {
        const last = shown.get(key);
        // The first look is what clients loaded, or the startup baseline.
        if (!last) return void shown.set(key, { value, pending: false });
        if (last.value === value && !last.pending) return;
        try {
          store.event(type, {});
          shown.set(key, { value, pending: false });
        } catch (error) {
          shown.set(key, { value, pending: true });
          console.error(`${label} announcement: ${redact(String(error))}`);
        }
      },
    };
  };

  // The host's update files, which its root service changes without the
  // application: a pause lifted or a requested update started is announced.
  const hostAnnouncer = announcer("host.updated", "Host");
  const observeHost = () => {
    const status = hostStatus(config);
    hostAnnouncer.observe("host", JSON.stringify(status ?? null));
    return status;
  };
  observeHost();
  const checkHost = () => void observeHost();

  // Each owner's production health, which turns stale with time alone once
  // a runner stops reporting: no record changes then, so no event would.
  const healthAnnouncer = announcer("operations.health", "Operations health");
  const observeHealth = (ownerId: string, health: unknown) =>
    healthAnnouncer.observe(ownerId, JSON.stringify(health ?? null));
  const checkHealth = () => {
    for (const ownerId of healthAnnouncer.keys())
      observeHealth(ownerId, actions.operations.health(ownerId));
  };

  const checkLiveness = () => {
    liveness = undefined;
    if (!watchers) return;
    try {
      domain.checkWorker();
    } catch (error) {
      console.error(`Worker announcement: ${redact(String(error))}`);
    }
    try {
      checkHost();
    } catch (error) {
      console.error(`Host announcement: ${redact(String(error))}`);
    }
    try {
      checkHealth();
    } catch (error) {
      console.error(`Operations health: ${redact(String(error))}`);
    }
    logins.retry();
    liveness = setTimeout(checkLiveness, idleInterval);
    liveness.unref?.();
  };

  const watchLiveness = () => {
    watchers++;
    if (!liveness) {
      liveness = setTimeout(checkLiveness, idleInterval);
      liveness.unref?.();
    }
    let watching = true;
    return () => {
      if (!watching) return;
      watching = false;
      if (--watchers === 0) {
        clearTimeout(liveness);
        liveness = undefined;
      }
    };
  };

  app.get("/api/state", (c) => {
    const state = actions.state(owner(c));
    // What a read shows is what clients were told: a change it reveals is
    // announced, so its end is announced too.
    observeHealth(owner(c), state.operationsHealth);
    return c.json({
      instance,
      ...state,
      approvalsWaiting: approvals.waiting(owner(c)),
      quotas: state.quotas.map(quotaResets.view),
      logins: logins.list(),
      host: observeHost(),
    });
  });

  // Only the owner's browser presses this: no agent tool reaches it, so text in
  // a session cannot restart production.
  app.post("/api/host/update", (c) => {
    requestHostUpdate(config);
    checkHost();
    return c.json({ requested: true }, 202);
  });
  app.patch("/api/host", async (c) => {
    actions.updateHost(hostSettingsPatch.parse(await c.req.json()));
    return c.json(observeHost());
  });

  app.get("/api/events", (c) => {
    // A reader without a position starts from now; it loads the state itself.
    const position = c.req.header("Last-Event-ID") ?? c.req.query("after");
    const after = position === undefined ? store.cursor() : Number(position);
    ensure(Number.isSafeInteger(after) && after >= 0, "Invalid event cursor");
    const sid = c.req.query("sessionId");
    if (sid) domain.session(sid, owner(c));
    return streamSSE(c, async (stream) => {
      const unwatch = watchLiveness();
      // Without an id, so it never moves the client's replay position.
      await stream.writeSSE({
        event: "hello",
        data: JSON.stringify({ instance }),
      });
      let cursor = after,
        closed = false,
        // When the stream last sent anything, for its keep-alive.
        sentAt = Date.now(),
        // Set by every commit, so events committed while a batch is being written are never slept through.
        pending = false;
      const wake = new Set<() => void>();
      const notify = () => {
        pending = true;
        for (const w of wake) w();
        wake.clear();
      };
      store.listeners.add(notify);
      stream.onAbort(() => {
        closed = true;
        notify();
      });
      try {
        while (!closed) {
          pending = false;
          // The login that opened the stream must still hold for each update,
          // however long a slow reader takes: one that expired, was signed
          // out or changed owner ends the stream.
          const signedIn = () =>
            authentication(c, store, config).owner === owner(c);
          if (!signedIn()) break;
          const rows = store.events(cursor, 100, sid);
          let ended = false;
          for (const e of rows) {
            if (closed || !signedIn()) {
              ended = true;
              break;
            }
            cursor = e.cursor;
            if (e.projectId) {
              const p = store.get("projects", e.projectId);
              if (p?.ownerId !== owner(c)) continue;
            }
            await stream.writeSSE({
              id: String(e.cursor),
              event: "update",
              data: JSON.stringify(e),
            });
            sentAt = Date.now();
          }
          if (ended) break;
          if (rows.length === 100 || pending) continue;
          // Waits for a commit or until the stream has been quiet long enough.
          const idle = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(
              () => {
                wake.delete(done);
                resolve(true);
              },
              Math.max(0, idleInterval - (Date.now() - sentAt)),
            );
            const done = () => {
              clearTimeout(timer);
              resolve(false);
            };
            wake.add(done);
          });
          if (closed) break;
          // A named event, unlike an SSE comment, reaches the client, which
          // knows from it that a quiet stream is still connected. Only a
          // stream that sent nothing for the idle interval needs one.
          if (idle || Date.now() - sentAt >= idleInterval) {
            await stream.writeSSE({ event: "ping", data: "{}" });
            sentAt = Date.now();
          }
        }
      } finally {
        store.listeners.delete(notify);
        unwatch();
      }
    });
  });
}
