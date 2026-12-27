import { useEffect, useId, useState } from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { ciHeadline } from "../shared/ci.ts";
import {
  baseBranch,
  type Delivery,
  type HarnessCatalog,
  type Model,
  type Project,
  type SessionView,
} from "../shared/types.ts";
import { modelLabel } from "./Models.tsx";
import { PopoverMenu, closeMenu } from "./Primitives.tsx";
import { uuid, type ActionRunner } from "./app-types.ts";
import { mac, mergeKey } from "./platform.ts";
import { Icon, api } from "./ui.tsx";

type ViewCheckpoint = SessionView["checkpoints"][number];

/** Checkpoints where the session followed its default branch, between two times. */
export function mainUpdates(
  checkpoints: ViewCheckpoint[],
  after?: string,
  before?: string,
) {
  return checkpoints.filter(
    (cp) =>
      cp.update?.kind === "after" &&
      (!after || cp.createdAt > after) &&
      (!before || cp.createdAt <= before),
  );
}

/** A quiet timeline line: not a message, so it never queues or notifies. */
export function MainUpdateLine({ checkpoint }: { checkpoint: ViewCheckpoint }) {
  const u = checkpoint.update!;
  return (
    <p className="main-update" role="note">
      {checkpoint.label.startsWith("Rebased")
        ? checkpoint.label
        : `Updated to ${u.branch} ${u.to.slice(0, 7)} · +${u.commits} commit${u.commits === 1 ? "" : "s"}`}
      <small>
        {new Date(checkpoint.createdAt).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })}
      </small>
    </p>
  );
}

/** How the session stands with its default branch. There is nothing to press. */
function mainStatus(environment: SessionView["environment"]) {
  const u = environment.upstream;
  if (!u) return undefined;
  const b = u.branch;
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  switch (u.status) {
    case "current": {
      const at = u.lastUpdate?.at;
      const minutes = at
        ? Math.round((Date.now() - Date.parse(at)) / 60_000)
        : NaN;
      return {
        tone: "muted",
        text:
          u.lastUpdate && minutes < 60
            ? `Updated to ${b} ${minutes < 1 ? "just now" : `${minutes} min ago`} (+${u.lastUpdate.commits})`
            : `Up to date with ${b}${u.revision ? ` · ${u.revision.slice(0, 7)}` : ""}`,
      };
    }
    case "conflicted":
    case "deferred":
      return {
        tone: "warn",
        text: `${b} conflicts in ${files(u.conflictPaths?.length ?? 0)} · resolved at the start of the next Build turn`,
      };
    case "held":
      return {
        tone: "muted",
        text:
          u.heldBy === "draft_pr"
            ? `Not following ${b} while the draft PR is open`
            : `Not following ${b} during the delivery`,
      };
    case "unreachable":
      return {
        tone: "warn",
        text: /token|auth|credential|403|401/i.test(u.error ?? "")
          ? `Connect GitHub to keep sessions current`
          : `Couldn’t check ${b}: GitHub unreachable`,
      };
    case "failed":
      return { tone: "warn", text: `Updating to ${b} failed` };
    case "rewritten":
      return {
        tone: "warn",
        text: `${b} was rewritten · this session’s changes are moved onto it at the start of the next Build turn`,
      };
    default:
      return { tone: "muted", text: `Following ${b}` };
  }
}

export function MainChip({
  environment,
}: {
  environment: SessionView["environment"];
}) {
  const status = mainStatus(environment);
  if (!status) return null;
  return (
    <span
      className={`main-chip ${status.tone}`}
      title={[status.text, environment.upstream?.error]
        .filter(Boolean)
        .join("\n")}
    >
      {status.text}
    </span>
  );
}

/** GitHub Actions on the commit a main merge pushed; the owner decides what follows. */
function CiAfterMerge({ ci }: { ci: NonNullable<Delivery["ci"]> }) {
  const failed = ci.status === "failed" || ci.failures.length > 0;
  const links = failed
    ? [...new Map(ci.failures.map((f) => [f.url, f])).values()]
        .filter((f) => f.url)
        .slice(0, 3)
    : [];
  const pendingRun = ci.status !== "passed" && !failed ? ci.runs[0] : undefined;
  return (
    <div className={`ci-after-merge${failed ? " failed" : ""}`} role="status">
      <small>{ciHeadline(ci)}</small>
      {links.map((f) => (
        <a key={f.url} href={f.url} target="_blank" rel="noreferrer">
          {links.length > 1 ? `${f.workflow} run` : "View run"}{" "}
          <Icon icon={ArrowUpRight} />
        </a>
      ))}
      {pendingRun?.url && (
        <a href={pendingRun.url} target="_blank" rel="noreferrer">
          View run <Icon icon={ArrowUpRight} />
        </a>
      )}
    </div>
  );
}

function PRSummary({
  path,
  delivery,
  action,
}: {
  path: string;
  delivery: NonNullable<SessionView["delivery"]>;
  action: ActionRunner;
}) {
  const [summary, setSummary] = useState(delivery.summary || "");
  useEffect(() => setSummary(delivery.summary || ""), [delivery.summary]);
  return (
    <details className="pr-summary">
      <summary>PR summary</summary>
      <textarea
        aria-label="PR summary"
        rows={5}
        value={summary}
        onChange={(e) => setSummary(e.target.value)}
      />
      <button
        disabled={
          !summary.trim() ||
          delivery.descriptionUpdateRequested ||
          !["draft", "checks", "blocked", "owner_review"].includes(
            delivery.status,
          )
        }
        onClick={() =>
          void action(() =>
            api(path + "/delivery/description", "POST", {
              summary,
              requestId: uuid(),
            }),
          )
        }
      >
        {delivery.descriptionUpdateRequested
          ? "Updating summary…"
          : "Update PR summary"}
      </button>
      {delivery.descriptionError && <p>{delivery.descriptionError}</p>}
    </details>
  );
}

/**
 * How an open delivery can be recovered once the step it waits on has stopped:
 * an interrupted step resumes, and a stopped delivery retries or is cancelled.
 */
export function deliveryRecovery(view: SessionView) {
  const d = view.delivery;
  if (!d || ["merged", "closed"].includes(d.status)) return {};
  const steps = view.executions.filter((e) => e.deliveryId === d.id);
  const step = steps.at(-1);
  // The server blocks such a delivery once the worker reconciles it.
  const stalled =
    ["integrating", "reviewing", "repairing", "testing"].includes(d.status) &&
    !steps.some((e) => e.status === "queued" || e.status === "running");
  const stopped =
    stalled || d.status === "blocked" || d.status === "awaiting_input";
  return {
    step,
    stalled,
    stopped,
    // Pre-merge tests resume only on the code that was reviewed.
    interrupted:
      stopped &&
      step?.status === "paused" &&
      (step.kind !== "test" || d.reviewedRevision)
        ? step
        : undefined,
    cancellable: stopped && !d.prNumber && !d.conflictPaths?.length,
    // The failure the session shows is the delivery's: its card speaks for it.
    ownsFailure:
      stopped &&
      view.executions.filter((e) => e.status !== "queued").at(-1)
        ?.deliveryId === d.id,
  };
}

/** Whether the owner can retry the session's stopped delivery right now. */
export function canRetryDelivery(view: SessionView) {
  const s = view.session;
  return (
    (view.delivery?.status === "blocked" || !!deliveryRecovery(view).stalled) &&
    !s.readOnly &&
    !s.writer &&
    !s.activeExecutionId &&
    !view.executions.some((e) => e.status === "queued")
  );
}

/** A delivery that stopped, above the message box where the owner is looking. */
export function StoppedDelivery({
  path,
  view,
  delivery: d,
  project,
  reviewModelSaving = false,
  action,
}: {
  path: string;
  view: SessionView;
  delivery: Delivery;
  project: Project;
  reviewModelSaving?: boolean;
  action: ActionRunner;
}) {
  const s = view.session,
    recovery = deliveryRecovery(view),
    merge = d.mode === "merge_main",
    branch = baseBranch(project, s, d),
    reason =
      d.error ||
      `The delivery's ${recovery.step?.kind ?? "next"} step is no longer running.`,
    // Two lines hold about this much at the narrowest; beyond it Details helps.
    long = reason.length > 90,
    details = useId(),
    [open, setOpen] = useState(false);
  return (
    <div className="stopped-delivery" role="alert">
      <div className="stopped-delivery-row">
        <div className="stopped-delivery-reason">
          <strong>
            {merge ? `Merge to ${branch} stopped` : "Draft PR stopped"}
          </strong>
          <span>{reason}</span>
        </div>
        <div className="stopped-delivery-actions">
          {(long || !!d.findings.length) && (
            <button
              type="button"
              className="text-button"
              aria-expanded={open}
              aria-controls={open ? details : undefined}
              onClick={() => setOpen(!open)}
            >
              {open ? "Hide details" : "Details"}
            </button>
          )}
          {recovery.interrupted && (
            <button
              type="button"
              disabled={
                !!s.writer || !!s.activeExecutionId || reviewModelSaving
              }
              title="Continue the interrupted delivery step"
              onClick={() => void action(() => api(path + "/resume", "POST"))}
            >
              Resume{" "}
              {recovery.interrupted.kind === "test"
                ? "checks"
                : recovery.interrupted.kind}
            </button>
          )}
          {recovery.cancellable && (
            <button
              type="button"
              disabled={!!s.activeExecutionId || s.writer === "delivery"}
              title="End this delivery without publishing"
              onClick={() =>
                void action(() =>
                  api(path + "/delivery/cancel", "POST", {
                    requestId: uuid(),
                  }),
                )
              }
            >
              Cancel
            </button>
          )}
          {(d.status === "blocked" || recovery.stalled) && (
            <button
              type="button"
              className="primary"
              disabled={!canRetryDelivery(view) || reviewModelSaving}
              title={
                merge
                  ? `Integrate ${branch} again and retry the merge (${mergeKey})`
                  : "Review again and retry the draft PR"
              }
              onClick={() =>
                void action(() =>
                  api(path + "/delivery/review", "POST", {
                    requestId: uuid(),
                  }),
                )
              }
            >
              {merge ? "Retry merge" : "Review and retry PR"}
            </button>
          )}
        </div>
      </div>
      {open && (
        <div className="stopped-delivery-details" id={details}>
          {long && <p>{reason}</p>}
          {!!d.findings.length && (
            <ul>
              {d.findings.map((finding) => (
                <li key={finding}>{finding}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** Whether the session's code still matches its last direct merge to main. */
export function mergedToMain(view: SessionView) {
  const d = view.delivery;
  if (d?.mode !== "merge_main" || d.status !== "merged" || !d.revision) return;
  return view.environment.revision === d.revision ? "current" : "changed";
}

/** Whether the session can be reviewed, delivered or merged right now. */
export function deliveryState(view: SessionView, project: Project) {
  const s = view.session;
  return {
    branch: baseBranch(project, s),
    busy:
      !!s.writer ||
      !!s.activeExecutionId ||
      view.executions.some((e) => e.status === "queued"),
    delivering:
      !!view.delivery && !["merged", "closed"].includes(view.delivery.status),
  };
}

/** The review menu's choices, shared by the desktop menu and the phone one. */
export function ReviewActions({
  path,
  view,
  project,
  reviewModel,
  reviewModelSaving,
  catalogs,
  onChangeReviewModel,
  action,
}: {
  path: string;
  view: SessionView;
  project: Project;
  reviewModel: Model;
  reviewModelSaving: boolean;
  catalogs: HarnessCatalog[];
  onChangeReviewModel: () => void;
  action: ActionRunner;
}) {
  const s = view.session;
  const { branch, busy, delivering } = deliveryState(view, project);
  const run = (
    event: { currentTarget: HTMLElement },
    fn: () => Promise<unknown>,
  ) => {
    closeMenu(event);
    void action(fn);
  };
  return (
    <>
      <button
        disabled={reviewModelSaving}
        onClick={(event) =>
          run(event, () =>
            api(path + "/messages", "POST", {
              content: "Review this change independently.",
              intent: "review",
              requestId: uuid(),
            }),
          )
        }
      >
        Review this
      </button>
      <button
        disabled={s.readOnly || busy || reviewModelSaving}
        onClick={(event) =>
          run(event, () =>
            api(path + "/review-fix", "POST", { requestId: uuid() }),
          )
        }
      >
        Review and fix
      </button>
      <button
        disabled={delivering || s.readOnly || reviewModelSaving}
        onClick={(event) => run(event, () => api(path + "/delivery", "POST"))}
      >
        Open a draft PR
      </button>
      <button
        disabled={!!s.activeExecutionId}
        onClick={(event) => {
          closeMenu(event);
          onChangeReviewModel();
        }}
      >
        Review model: {modelLabel(reviewModel, catalogs)}
      </button>
      <p>
        Review and fix allows one repair and verifies the result. It does not
        publish a PR. Merge to {branch} integrates GitHub {branch}, resolves
        conflicts, reviews changed code, and pushes directly to {branch}. A
        passing review is reused for unchanged code.
      </p>
    </>
  );
}

export const archiveBlocked =
  "Stop the running turn and release control before archiving";

/** Whether the session can merge to its base branch now, and if not, why. */
export function mergeAvailability(
  view: SessionView,
  project: Project,
  reviewModelSaving = false,
) {
  const s = view.session;
  const { branch, busy, delivering } = deliveryState(view, project);
  const recovery = deliveryRecovery(view);
  const blocked = s.readOnly
    ? "The session is locked read-only"
    : !s.sourceId
      ? "The session has no repository"
      : reviewModelSaving
        ? "Saving the review model"
        : mergedToMain(view) === "current"
          ? `Already on ${branch}; make new changes to merge again`
          : delivering
            ? `The requested ${view.delivery!.mode === "merge_main" ? "merge" : "delivery"} is ${view.delivery!.status.replaceAll("_", " ")}; ${recovery.cancellable ? "resume, retry or cancel it above the message box" : recovery.stopped ? "retry it above the message box" : "wait for it to finish"}`
            : busy
              ? "Merging waits until the running turn finishes"
              : undefined;
  return {
    blocked,
    title:
      blocked ||
      `Integrate GitHub ${branch}, review changed code, and push to ${branch}`,
  };
}

export function DeliveryActions({
  path,
  view,
  project,
  reviewModel,
  reviewModelSaving,
  catalogs,
  onChangeReviewModel,
  action,
}: {
  path: string;
  view: SessionView;
  project: Project;
  reviewModel: Model;
  reviewModelSaving: boolean;
  catalogs: HarnessCatalog[];
  onChangeReviewModel: () => void;
  action: ActionRunner;
}) {
  const { branch } = deliveryState(view, project);
  const merge = mergeAvailability(view, project, reviewModelSaving);
  return (
    <div className="delivery-actions">
      <PopoverMenu
        className="menu review-menu"
        label="Review actions"
        summary={
          <>
            Review <Icon icon={ChevronDown} />
          </>
        }
      >
        <ReviewActions
          path={path}
          view={view}
          project={project}
          reviewModel={reviewModel}
          reviewModelSaving={reviewModelSaving}
          catalogs={catalogs}
          onChangeReviewModel={onChangeReviewModel}
          action={action}
        />
      </PopoverMenu>
      <button
        className="merge-main"
        aria-label={`Merge to ${branch}`}
        aria-keyshortcuts={mac ? "Meta+Shift+Enter" : "Control+Shift+Enter"}
        title={`${merge.title} (${mergeKey})`}
        disabled={!!merge.blocked}
        onClick={() =>
          void action(() => api(path + "/merge", "POST", { requestId: uuid() }))
        }
      >
        Merge<span className="merge-target"> to {branch}</span>
      </button>
    </div>
  );
}

export function DeliveryBar({
  path,
  view,
  project,
  action,
}: {
  path: string;
  view: SessionView;
  project: Project;
  action: ActionRunner;
}) {
  const delivery = view.delivery;
  if (!delivery) return null;
  return (
    <div className="delivery-bar">
      <div>
        <strong>
          {delivery.mode === "merge_main"
            ? `Merge to ${baseBranch(project, view.session, delivery)}`
            : "Requested delivery"}
        </strong>
        <span>
          {delivery.status === "testing"
            ? "running pre-merge checks"
            : view.landsAfter
              ? `${delivery.unreviewed ? "ready" : "approved"}, waiting for “${view.landsAfter.title}” to land`
              : delivery.status.replaceAll("_", " ")}
        </span>
      </div>
      {view.landsAfter && delivery.status === "ready" && (
        <button
          type="button"
          title="End this delivery without publishing"
          onClick={() =>
            void action(() =>
              api(path + "/delivery/cancel", "POST", { requestId: uuid() }),
            )
          }
        >
          Cancel merge
        </button>
      )}
      {delivery.prUrl && (
        <a href={delivery.prUrl} target="_blank" rel="noreferrer">
          Draft PR <Icon icon={ArrowUpRight} />
        </a>
      )}
      {delivery.commitUrl && (
        <a href={delivery.commitUrl} target="_blank" rel="noreferrer">
          View merge <Icon icon={ArrowUpRight} />
        </a>
      )}
      {mergedToMain(view) === "changed" && (
        <small>New changes since this merge.</small>
      )}
      {delivery.unreviewed && (
        <small>This project merges without independent review.</small>
      )}
      {delivery.reviewReused && (
        <small>
          {delivery.reviewCarried
            ? "Independent review kept: the change is the same on the newer main."
            : "Previous independent review reused; code is unchanged."}
        </small>
      )}
      {delivery.tested &&
        delivery.tested.revision === delivery.reviewedRevision && (
          <small>Pre-merge checks passed.</small>
        )}
      {delivery.prNumber && (
        <PRSummary path={path} delivery={delivery} action={action} />
      )}
      {delivery.checks?.map((c) => (
        <small key={c.name}>
          {c.name}: {c.conclusion || c.status}
        </small>
      ))}
      {delivery.ci && <CiAfterMerge ci={delivery.ci} />}
    </div>
  );
}
