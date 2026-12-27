// Installed dependencies of sessions nobody has used for a long time. Setup
// installs them again, so an unarchived session gives them back as an
// archived one does, and keeps everything else.
import { redact } from "../contract/redact.ts";
import { idleRetentionMs } from "./runtime.ts";
import type { Environment, Session } from "../shared/types.ts";

export interface SessionUse {
  session: Session;
  environment: Environment;
  project: { archived: boolean };
}

/** Sleeping, not archived and unused for `idleRetentionMs`; an invalid date counts as used. */
export function longIdle(
  { session: s, environment: e }: Pick<SessionUse, "session" | "environment">,
  now = Date.now(),
) {
  return (
    !s.archivedAt &&
    e.status === "sleeping" &&
    [s.lastInteractionAt, e.lastUsedAt].every((at) => {
      const ms = Date.parse(at);
      // Parsing moves a date such as February 30 to another day, so only one
      // that reads back as stored is valid.
      return now - ms >= idleRetentionMs && new Date(ms).toISOString() === at;
    })
  );
}

/**
 * Releases long-idle sessions' dependencies; never throws, so the other
 * storage maintenance runs regardless. The listing may be stale by the time a
 * session is reached: `release` asks `permit` under the session's lock right
 * before removing, which reads the session's records again. A turn starting
 * after that waits for the same lock before it uses the checkout. One already
 * running may no longer hold the lock (a read-only turn holds it only while
 * checking out), but `busy` and the records both show it.
 */
export async function releaseIdleDependencies(o: {
  environments: SessionUse[];
  /** Work in the session, by its records or in this worker. */
  busy: (session: Session, environment: Environment) => boolean;
  current: (id: string) => Promise<Omit<SessionUse, "project">>;
  release: (id: string, permit: () => Promise<boolean>) => Promise<string[]>;
  stopping: () => boolean;
}) {
  const idle = (use: Omit<SessionUse, "project">) =>
    !o.stopping() && longIdle(use) && !o.busy(use.session, use.environment);
  for (const use of o.environments) {
    if (use.project.archived || !idle(use)) continue;
    const { id } = use.session;
    try {
      const removed = await o.release(id, async () =>
        idle(await o.current(id)),
      );
      if (removed.length)
        console.log(
          redact(
            `Removed installed dependencies of long-idle session ${id}: ${removed.join(", ")}`,
          ),
        );
    } catch (error) {
      console.error(`Dependencies of idle ${id}: ${redact(String(error))}`);
    }
  }
}
