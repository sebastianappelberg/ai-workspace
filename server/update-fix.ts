// A failed update of the installation itself is a signal, host.update_failed:
// the built-in automation "Fix failed workbench updates" (server/automations.ts)
// starts a Build session in the project whose repository is the
// installation's origin, or a Workspace session to investigate when no
// project matches. One run per revision: the local launcher retries a failed
// revision every minute, and the signal's key is the revision.
import type { z } from "zod";
import type { Store } from "./store.ts";
import { entity } from "./store.ts";
import { redact } from "../contract/redact.ts";
import { hostNoticeSchema } from "./validation.ts";
import { normalizeRemote } from "./supervisor.ts";
import { signals } from "./signals.ts";
import { untrustedParts } from "./untrusted.ts";
import {
  describeSignal,
  ensureBuiltIns,
  fixReaches,
  fixUpdatesElsewhere,
  fixUpdatesPrompt,
} from "./automations.ts";
import type { SignalOf } from "../shared/signals.ts";

type Notice = z.infer<typeof hostNoticeSchema>;

/** Steps whose failure the repository's code can cause and a session can fix. */
const codeSteps = new Set(["install", "build", "test", "start", "health"]);

/** The signal a failed update raises, or none: only code steps can be fixed. */
export function updateSignal(
  notice: Notice,
  ownerId: string,
  /** The installation follows releases rather than main. */
  releases = false,
): SignalOf<"host.update_failed"> | undefined {
  if (notice.status !== "failed" || !codeSteps.has(notice.step ?? "")) return;
  const remote = notice.remote && normalizeRemote(notice.remote);
  return {
    kind: "host.update_failed",
    ownerId,
    dedupeKey: `host-update:${notice.revision}`,
    facts: {
      step: notice.step!,
      revision: notice.revision,
      ...(remote && { remote }),
      ...(releases && { releases }),
      message: redact(notice.message),
    },
    ...(notice.log?.trim() && {
      untrusted: untrustedParts([{ label: "Update output", text: notice.log }]),
    }),
  };
}

/** The built-in automation's prompt for a notice, in a project or the Workspace. */
export function fixPrompt(notice: Notice, project: boolean, releases = false) {
  const signal = updateSignal(notice, "owner", releases)!;
  return `${describeSignal(signal)}${project ? `${fixReaches(signal)}\n\n${fixUpdatesPrompt}` : `\n\n${fixUpdatesElsewhere(signal.facts.remote ?? "unknown")}`}`;
}

export function createHostNotices(
  store: Store,
  /** The installation's owner, once set up. */
  owner: () => string | undefined,
  releases: () => boolean,
) {
  /** The session the built-in automation started for this failure, if any. */
  function fix(notice: Notice) {
    const who = owner();
    const signal = who && updateSignal(notice, who, releases());
    if (!who || !signal) return;
    const automation = ensureBuiltIns(store, who);
    return store.transaction(() => {
      signals(store).emit(signal);
      return store
        .list("runs", { automationId: automation.id, newest: true, limit: 50 })
        .find(
          (r) =>
            r.signal.dedupeKey === signal.dedupeKey && r.status !== "skipped",
        )?.sessionId;
    });
  }
  /** Records the latest update notice the banner shows. */
  return function hostNotice(value: unknown) {
    const notice = hostNoticeSchema.parse(value);
    let sessionId: string | undefined;
    try {
      sessionId = fix(notice);
    } catch (error) {
      console.error(
        `Could not start a session to fix the failed update: ${redact((error as Error).message)}`,
      );
    }
    // The output and remote went to the session; the banner needs neither.
    const { log: _log, remote: _remote, ...rest } = notice;
    const shown = { ...rest, message: redact(rest.message) };
    store.transaction(() => {
      store.put("meta", {
        ...entity("host:update"),
        value: JSON.stringify({ ...shown, ...(sessionId && { sessionId }) }),
      });
      store.event("host.updated", {});
    });
    return sessionId;
  };
}
