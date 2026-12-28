import { Hammer, MessageSquare, Network } from "lucide-react";
import type {
  Delivery,
  Environment,
  ListedSession,
  Session,
  SubSessionReport,
  TurnMode,
} from "../shared/types.ts";
import { Icon } from "./ui.tsx";
import type { State } from "./app-types.ts";

/** Why a queued session has not started, when it is the worker holding it back. */
export function heldBy(worker: State["worker"]) {
  if (worker.status === "draining")
    return "The worker restarts with changed code once running turns finish. Queued sessions start after that.";
  if (worker.status !== "ready")
    return "The worker is offline. Queued sessions start once it is running.";
}

export type StatusOf = {
  status: Session["status"];
  delivery?: Pick<Delivery, "status">;
};

/** A session whose status alone would not say that its delivery stopped. */
export function shownStatus(s: StatusOf) {
  return s.delivery?.status === "blocked" &&
    (s.status === "idle" || s.status === "review")
    ? "blocked"
    : s.status;
}

/** A queued session the worker cannot start reads as waiting, not as running. */
export function StatusDot({
  session: s,
  state,
}: {
  session: StatusOf;
  state: State;
}) {
  const status = shownStatus(s),
    held = status === "queued" && heldBy(state.worker);
  return (
    <span
      className={`status-dot ${status}${held ? " held" : ""}`}
      title={held || status}
    />
  );
}

export const needsAttention = (s: ListedSession) =>
  ["question", "blocked", "review"].includes(shownStatus(s));

/** Why a session in the overview's attention list is waiting for the owner. */
export function attentionLabel(s: ListedSession) {
  if (s.delivery?.status === "blocked" && shownStatus(s) === "blocked")
    return s.delivery.mode === "merge_main"
      ? "Merge stopped"
      : "Draft PR stopped";
  return s.status === "question"
    ? "A question for you"
    : s.status === "review"
      ? "Ready to review"
      : "Work is blocked";
}

/** How each awaited sub-session stood when its parent continued, and its dot. */
const reportOutcome: Record<
  SubSessionReport["outcome"],
  { label: string; dot: string }
> = {
  question: { label: "Has questions", dot: "question" },
  finished: { label: "Finished", dot: "idle" },
  failed: { label: "Failed", dot: "failed" },
  paused: { label: "Paused", dot: "paused" },
  archived: { label: "Archived", dot: "sleeping" },
  merged: { label: "Merged", dot: "idle" },
  stopped: { label: "Delivery stopped", dot: "blocked" },
  draft_ready: { label: "Draft PR ready", dot: "review" },
};

/**
 * A parent's continuation as the owner glances at it: one row per awaited
 * sub-session, linking to it, whose own conversation has the reply.
 */
export function SubSessionReports({
  reports,
  sessions,
  open,
}: {
  reports: SubSessionReport[];
  sessions: ListedSession[];
  open: (id: string) => void;
}) {
  return (
    <ul className="sub-session-reports">
      {reports.map((r, i) => (
        <li key={i}>
          <button
            type="button"
            className="text-button"
            onClick={() => open(r.sessionId)}
          >
            <span className={`status-dot ${reportOutcome[r.outcome].dot}`} />
            <strong>
              {sessions.find((x) => x.id === r.sessionId)?.title ?? r.title}
            </strong>
            <span className="report-outcome">
              {reportOutcome[r.outcome].label}
            </span>
          </button>
          {r.gist && <p>{r.gist}</p>}
        </li>
      ))}
    </ul>
  );
}

const modeLabels: Record<TurnMode, string> = {
  plan: "Plan",
  build: "Build",
  orchestrate: "Orchestrate",
};
const modeIcons: Record<TurnMode, typeof MessageSquare> = {
  plan: MessageSquare,
  build: Hammer,
  orchestrate: Network,
};
const modeDescriptions: Record<TurnMode, string> = {
  plan: "Plan: discuss without changing code",
  build: "Build: code changes allowed",
  orchestrate:
    "Orchestrate: delegate code changes and deliveries to sub-sessions",
};
const defaultModes: readonly TurnMode[] = ["plan", "build"];

export function nextMode(
  mode: TurnMode,
  modes: readonly TurnMode[] = defaultModes,
): TurnMode {
  const index = modes.indexOf(mode);
  return modes[(index + 1) % modes.length] ?? modes[0] ?? "plan";
}

export function ModeToggle({
  mode,
  modes = defaultModes,
  locked,
  onChange,
}: {
  mode: TurnMode;
  modes?: readonly TurnMode[];
  locked?: boolean;
  onChange: (mode: TurnMode) => void;
}) {
  return (
    <button
      type="button"
      className="mode-toggle"
      aria-label={`Turn mode: ${modeLabels[mode]}`}
      aria-pressed={mode !== "build"}
      disabled={locked}
      title={
        locked
          ? "Session is locked read-only. Unlock it in Session context → Advanced settings to continue."
          : `${modeDescriptions[mode]}. Shift+Tab switches the next turn’s mode.`
      }
      onClick={() => onChange(nextMode(mode, modes))}
    >
      <Icon icon={modeIcons[mode]} />
      {modeLabels[mode]}
      <kbd>⇧ Tab</kbd>
    </button>
  );
}

const operationNames: Record<
  NonNullable<Environment["operation"]>["kind"],
  [running: string, failed: string]
> = {
  "repository-read": ["Reading repository…", "Reading repository failed"],
  prepare: ["Starting the environment…", "Starting the environment failed"],
  prove: ["Validating the definition…", "Validating the definition failed"],
  refresh: ["Rebuilding the preview…", "Rebuilding the preview failed"],
  "reset-data": ["Resetting the session's data…", "Resetting data failed"],
  "save-data": ["Saving the session's data…", "Saving data failed"],
};

/** An environment operation the owner requested is still to finish. */
export const operationOpen = (e: Environment) =>
  e.operation?.status === "queued" || e.operation?.status === "running";

export function operationLine(op: NonNullable<Environment["operation"]>) {
  const [running, failed] = operationNames[op.kind];
  if (op.status !== "failed") return running;
  return op.error ? `${failed}: ${op.error.split("\n", 1)[0]}` : failed;
}
