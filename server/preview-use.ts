// Records use of a session's preview, and starts it for whoever needs it.
import { previewOpen, type Session } from "../shared/types.ts";
import { ensure } from "../contract/errors.ts";
import type { Gateway } from "./gateway.ts";
import { workerCalls } from "./protocol.ts";
import { now, type Store } from "./store.ts";

export function createPreviews(store: Store, gateway?: Gateway) {
  const starts = new Map<string, Promise<{ waiting: boolean }>>();
  /** A request with access, or the owner looking at or starting the preview. */
  function use(id: string) {
    if (store.get("sessions", id)?.orchestrate) return;
    const environment = store.get("environments", id);
    if (!environment) return;
    const at = now();
    store.put("environments", {
      ...environment,
      lastUsedAt: at,
      previewUsedAt: at,
    });
  }
  /**
   * Asks the worker to start a stopped preview. The caller has checked who
   * asks. Simultaneous requests share one call, and the worker one start.
   */
  function start(id: string, retry = false): Promise<{ waiting: boolean }> {
    const session: Session = store.require("sessions", id);
    ensure(
      !session.orchestrate,
      "Orchestration sessions have no preview; use a sub-session",
      409,
    );
    const environment = store.require("environments", id);
    ensure(
      environment.status === "ready",
      "This preview is not running. Start the session's environment first.",
      409,
    );
    const status = environment.preview?.status;
    if (
      previewOpen(environment) ||
      !(status === "stopped" || (retry && status === "failed")) ||
      !gateway
    )
      return Promise.resolve({ waiting: false });
    const started =
      starts.get(id) ??
      (
        gateway.call(
          workerCalls.startPreview.path,
          session,
          environment,
          { retry },
          store.require("projects", session.projectId),
        ) as Promise<{ waiting: boolean }>
      ).finally(() => starts.delete(id));
    starts.set(id, started);
    return started;
  }
  return { use, start };
}
export type Previews = ReturnType<typeof createPreviews>;
