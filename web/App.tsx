import type { OperationsView } from "./Operations.tsx";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useId,
  useState,
  useMemo,
  memo,
  lazy,
  Suspense,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings as SettingsIcon,
  X,
  ArrowUp,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  MoreHorizontal,
  RotateCw,
  Monitor,
  Square,
  MessageSquare,
  Hammer,
  Archive,
  ArchiveRestore,
  Menu,
  Orbit,
  Undo2,
  Check,
  Inbox,
} from "lucide-react";
import type {
  Project,
  Session,
  SessionLive,
  SessionView,
  Settings,
  Model,
  Artifact,
  ArtifactVersion,
  ViewArtifact,
  GitHubConnectionState,
  GitHubRepository,
  HarnessLoginState,
  Environment,
  EnvironmentDefinition,
  DefinitionValidation,
  HarnessCatalog,
  TurnMode,
  ProviderQuota,
  Activity,
  WorkspaceAction,
  Execution,
  TokenUsage,
  PushDevice,
  ListedSession,
  RecentMerge,
  Delivery,
  AutomationView,
  SnippetName,
  ReviewFinding,
  SubSessionReport,
} from "../shared/types.ts";
import { proposalMime } from "../shared/workspace.ts";
import { foldTree, sessionTree } from "./session-tree.ts";
import {
  SnippetNames,
  SnippetSettings,
  SnippetTextarea,
  useSnippetCompletion,
} from "./Snippets.tsx";
import { ciHeadline } from "../shared/ci.ts";
import {
  baseBranch,
  binaryArtifact,
  defaultDefinition,
  testExitCode,
} from "../shared/types.ts";
import { modelDisplayName } from "../shared/models.ts";
import {
  harnessIds,
  harnessInfo,
  type HarnessId,
} from "../shared/harnesses.ts";
import { recordedLines } from "../shared/review.ts";
import { matchRepositories } from "../shared/repositories.ts";
import {
  quotaWindowLabel,
  quotaRemaining,
  quotaResetIn,
  quotaStale,
  quotaUpdateDelay,
} from "../shared/quotas.ts";
import {
  addUsage,
  cacheHitRate,
  estimateTokens,
  formatTokens,
  promptTokens,
  conversationBreakdown,
  freshStartLabels,
  type BreakdownPart,
  usageLine,
} from "../shared/usage.ts";
import {
  AppearanceSettings,
  ThemeArtifact,
  isThemeArtifact,
} from "./Appearance.tsx";
import { FileDiff } from "./FileDiff.tsx";
import { PasskeySettings } from "./Passkeys.tsx";
import { ConnectionSettings } from "./Connections.tsx";
import { AccessSettings } from "./Access.tsx";
import {
  forgetPushDevice,
  linkedSession,
  linkedProject,
  onProjectLink,
  pushDevice,
  setFocusedSession,
  setPush,
  setTurnNotifications,
  turnWatcher,
  usePush,
  useTurnNotifications,
} from "./notifications.ts";
import {
  currentPlace,
  onPlace,
  replacePlace,
  visit,
  type Place,
} from "./places.ts";
import { closeWatcher, reducedMotion, swipeTracker } from "./swipe.ts";
import {
  api,
  ApiError,
  Icon,
  readDeadline,
  Select,
  transient,
  unreachable,
  UnreadableAnswer,
} from "./ui.tsx";
import { ModelFields, ModelSummary, modelLabel } from "./Models.tsx";
import {
  createRefresher,
  PartsFailed,
  type Covered,
  type Parts,
} from "./refresh.ts";
import { Approvals } from "./Approvals.tsx";
import {
  ProjectPage,
  isProjectTab,
  repositorySummary,
  type ProjectTab,
} from "./Project.tsx";
import { OperationsDot } from "./Operations.tsx";
import type { OperationsHealth } from "../contract/operations.ts";
import type { ApprovalPlace, ApprovalView } from "../contract/approvals.ts";
const CodeEditor = lazy(() => import("./Editor.tsx"));
const Shell = lazy(() => import("./Terminal.tsx"));
type State = {
  projects: Project[];
  sessions: ListedSession[];
  merges?: RecentMerge[];
  settings: Settings;
  cursor: number;
  /** The application process that answered, which streams name too. */
  instance?: string;
  github: GitHubConnectionState;
  harnesses: HarnessCatalog[];
  quotas?: ProviderQuota[];
  worker: {
    status: string;
    seenAt?: string;
    /** Whether each subscription has a login (never its contents). */
    subscriptions?: Record<Model["harness"], boolean>;
    /** The worker's last check for newer harness releases. */
    agentImage?: { checkedAt: string; updatedAt?: string; error?: string };
  };
  /** Subscription sign-ins started in Settings, as the worker reports them. */
  logins?: HarnessLoginState[];
  authNotices: { provider: string; message: string }[];
  /** Each project's production health, for those with resources. */
  operationsHealth: Record<string, OperationsHealth>;
  /** Approvals waiting for the owner, from every provider. */
  approvalsWaiting?: number;
  /** The latest update of the installation's own checkout. */
  hostUpdate?: HostUpdate;
  /** The owner's automations, each with its last run. */
  automations?: AutomationView[];
  /** The owner's snippets, by name, for completing {{ as it is typed. */
  snippets?: SnippetName[];
  /** A hosted installation, whose owner can ask it to update now. */
  host?: {
    /** The revision the application runs. */
    revision?: string;
    paused: boolean;
    /** Update now was pressed and the updater has not picked it up yet. */
    requested: boolean;
  };
};
type HostUpdate = {
  status: "running" | "current" | "updated" | "skipped" | "failed";
  revision: string;
  message: string;
  at: string;
  /** The session started to fix a failed update. */
  sessionId?: string;
};
/**
 * The header only speaks when there is something to do: reload or look at a
 * failure. Settings → System shows everything else about an update.
 */
function showsHostUpdate(
  update: HostUpdate,
  seen: string,
  /** The release this page loaded and the updater behind it, if hosted. */
  page: { revision?: string; hosted: boolean },
) {
  if (update.at === seen) return false;
  if (update.status === "running" || update.status === "current") return false;
  // A local launcher's skip needs its checkout looked at, and it has no button.
  if (update.status === "skipped" && page.hosted) return false;
  // This page already loaded that release, so it has nothing to reload.
  if (update.status === "updated" && update.revision === page.revision)
    return false;
  return true;
}
type Panel =
  | "preview"
  | "artifacts"
  | "changes"
  | "files"
  | "terminal"
  | "activity"
  | "context";
type Memory = {
  draft: string;
  /** Unset until the session's composer first opens; see defaultMode. */
  mode?: TurnMode;
  panel: Panel;
  /** The result shown in the Artifacts panel, by artifact identity. */
  artifactKey?: string;
  /** An older version the owner chose; otherwise the latest is shown. */
  artifactVersionId?: string;
  scroll: number;
  width: number;
  mobile: "conversation" | "panel";
  file?: string;
  showIgnored?: boolean;
};
type WorkbenchMemory = Omit<Memory, "draft" | "mode">;
type ComposerMemory = { draft: string; mode: TurnMode };
const defaults: Memory = {
  draft: "",
  panel: "preview",
  scroll: 0,
  width: 48,
  mobile: "conversation",
};
const readMemory = (id: string, panel: Panel = "preview"): Memory => {
  try {
    return {
      ...defaults,
      panel,
      ...JSON.parse(localStorage.getItem(`session:${id}`) || "{}"),
    };
  } catch {
    return { ...defaults, panel };
  }
};
const uuid = () => crypto.randomUUID();
// Unless the owner picks a mode, project work starts in Plan and the Workspace,
// whose actions need a Build turn, starts in Build.
const defaultMode = (workspace: boolean): TurnMode =>
  workspace ? "build" : "plan";
// What the owner wrote and chose in the launcher survives closing it until it starts a session.
type NewSessionDraft = {
  prompt?: string;
  mode?: TurnMode;
  model?: Model;
  reviewModel?: Model;
  projectId?: string;
  sourceId?: string;
};
const draftKey = "new-session-draft";
const readDraft = (): NewSessionDraft => {
  try {
    return JSON.parse(localStorage.getItem(draftKey) || "{}");
  } catch {
    return {};
  }
};
type LaunchRequest = {
  projectId: string;
  /** Workspace questions also tell the agent which session the owner is viewing. */
  workspace: boolean;
  prompt: string;
  mode: TurnMode;
  model: Model;
  reviewModel?: Model;
  sourceId?: string;
};
// Sessions the owner viewed, newest first, and the project they last used.
const recentKey = "recent-sessions",
  lastProjectKey = "last-project";
const readRecent = (): string[] => {
  try {
    const ids = JSON.parse(localStorage.getItem(recentKey) || "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
};
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
/** The page's own title, shown on the overview. */
const appTitle = document.title;
// Touch keyboards need Return for multiline prompts; submission has a button.
const touchKeyboard = () => matchMedia("(any-pointer: coarse)").matches;
/** ⌘E on Mac and Ctrl+E elsewhere: Mac text fields keep Ctrl+E for the line end. */
const launchKey = mac ? "⌘ E" : "Ctrl E";
const isLaunchKey = (e: KeyboardEvent) =>
  e.key.toLowerCase() === "e" && !e.altKey && !e.shiftKey && command(e);
/** A desktop: a wide screen whose main pointer is a mouse or trackpad, so the
 *  cursor can wait in the message box without raising a touch keyboard. */
/** No snippets yet: one empty list, so completion keeps its identity. */
const noSnippets: SnippetName[] = [];
const desktop = () =>
  !narrowScreen.matches && matchMedia("(pointer: fine)").matches;
/** ⌘ or Ctrl, whichever the platform's shortcuts use, and not the other. */
const command = (e: KeyboardEvent) =>
  mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
const mergeKey = mac ? "⌘ ⇧ ↵" : "Ctrl ⇧ ↵",
  archiveKey = mac ? "⌘ ⌥ ⌫" : "Ctrl Alt ⌫";
// Read from the physical key: Option changes the character on a Mac.
const isMergeKey = (e: KeyboardEvent) =>
  (e.code === "Enter" || e.code === "NumpadEnter") &&
  command(e) &&
  e.shiftKey &&
  !e.altKey;
const isArchiveKey = (e: KeyboardEvent) =>
  e.code === "Backspace" && command(e) && e.altKey && !e.shiftKey;
/** Why a queued session has not started, when it is the worker holding it back. */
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
function heldBy(worker: State["worker"]) {
  if (worker.status === "draining")
    return "The worker restarts with changed code once running turns finish. Queued sessions start after that.";
  if (worker.status !== "ready")
    return "The worker is offline. Queued sessions start once it is running.";
}
type StatusOf = {
  status: Session["status"];
  delivery?: Pick<Delivery, "status">;
};
/** A session whose status alone would not say that its delivery stopped. */
function shownStatus(s: StatusOf) {
  return s.delivery?.status === "blocked" &&
    (s.status === "idle" || s.status === "review")
    ? "blocked"
    : s.status;
}
/** A queued session the worker cannot start reads as waiting, not as running. */
function StatusDot({ session: s, state }: { session: StatusOf; state: State }) {
  const status = shownStatus(s),
    held = status === "queued" && heldBy(state.worker);
  return (
    <span
      className={`status-dot ${status}${held ? " held" : ""}`}
      title={held || status}
    />
  );
}
const needsAttention = (s: ListedSession) =>
  ["question", "blocked", "review"].includes(shownStatus(s));
/** Why a session in the overview's attention list is waiting for the owner. */
function attentionLabel(s: ListedSession) {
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
function SubSessionReports({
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
function ModeToggle({
  mode,
  locked,
  onChange,
}: {
  mode: TurnMode;
  locked?: boolean;
  onChange: (mode: TurnMode) => void;
}) {
  return (
    <button
      type="button"
      className="mode-toggle"
      aria-label={`Turn mode: ${mode === "plan" ? "Plan" : "Build"}`}
      aria-pressed={mode === "plan"}
      disabled={locked}
      title={
        locked
          ? "Session is locked read-only. Unlock it in Session context → Advanced settings to build."
          : `${mode === "plan" ? "Plan: discuss without changing code" : "Build: code changes allowed"}. Shift+Tab switches the next turn’s mode.`
      }
      onClick={() => onChange(mode === "plan" ? "build" : "plan")}
    >
      <Icon icon={mode === "plan" ? MessageSquare : Hammer} />
      {mode === "plan" ? "Plan" : "Build"}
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
const operationOpen = (e: Environment) =>
  e.operation?.status === "queued" || e.operation?.status === "running";
function operationLine(op: NonNullable<Environment["operation"]>) {
  const [running, failed] = operationNames[op.kind];
  if (op.status !== "failed") return running;
  return op.error ? `${failed}: ${op.error.split("\n", 1)[0]}` : failed;
}
function signInHref(sessionId?: string) {
  const back = new URL(location.href);
  if (sessionId) back.searchParams.set("session", sessionId);
  else back.searchParams.delete("session");
  return `/auth/github?returnTo=${encodeURIComponent(back.pathname + back.search + back.hash)}`;
}
const markdownComponents: Components = {
  table: ({ node: _node, ...props }) => (
    <div className="markdown-table">
      <table {...props} />
    </div>
  ),
};
const Markdown = memo(function Markdown({ content }: { content: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
      {content}
    </ReactMarkdown>
  );
});
const Review = memo(function Review({ content }: { content: string }) {
  try {
    const value = JSON.parse(
      content.replace(/^```(?:json)?\s*|\s*```$/g, "").trim(),
    );
    if (
      typeof value.passed === "boolean" &&
      Array.isArray(value.findings) &&
      value.findings.every((finding: unknown) => typeof finding === "string")
    ) {
      // Rated items below the bar: shown so they aren't lost.
      const recorded: string[] = Array.isArray(value.items)
        ? recordedLines(value.findings, value.items as ReviewFinding[])
        : [];
      return (
        <section aria-label="Independent review">
          <p>
            <strong>
              {value.passed && !value.findings.length
                ? "Independent review passed"
                : "Review findings"}
            </strong>
          </p>
          {typeof value.summary === "string" && (
            <Markdown content={value.summary} />
          )}
          {value.findings.length > 0 && (
            <ul>
              {value.findings.map((finding: string, index: number) => (
                <li key={index}>
                  <Markdown content={finding} />
                </li>
              ))}
            </ul>
          )}
          {recorded.length > 0 && (
            <>
              <p>Recorded, not blocking</p>
              <ul>
                {recorded.map((line, index) => (
                  <li key={index}>
                    <Markdown content={line} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {((Array.isArray(value.notes) && value.notes.length > 0) ||
            (Array.isArray(value.validation) &&
              value.validation.length > 0)) && (
            <details>
              <summary>Review notes and validation</summary>
              {[...(value.validation || []), ...(value.notes || [])]
                .filter((note: unknown) => typeof note === "string")
                .map((note: string, index: number) => (
                  <Markdown key={index} content={note} />
                ))}
            </details>
          )}
        </section>
      );
    }
  } catch {
    /* Incomplete streamed verdicts retain their readable response. */
  }
  return <Markdown content={content} />;
});
function Modal({
  title,
  onClose,
  children,
  className,
  focusField = true,
  onBack,
}: {
  title: string;
  onClose: () => void;
  /** Steps back within the dialog for Android's Back, which cancels it,
   *  returning whether it did; otherwise Back closes it. The Escape key
   *  always closes a dialog. */
  onBack?: () => boolean;
  children: ReactNode;
  className?: string;
  /** Starts a desktop in a text field; Settings starts on the dialog itself. */
  focusField?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const before = document.activeElement;
    ref.current?.showModal();
    ref.current?.focus();
    // Only a desktop starts in a field: on a touch screen, focus raises the
    // keyboard, or for a dropdown its picker. A desktop starts in the field
    // marked to, or else in the first field when that takes text, never in
    // a dropdown or checkbox.
    if (desktop() && focusField) {
      const first = ref.current?.querySelector<HTMLElement>(
        "input:not([disabled]), textarea:not([disabled]), select:not([disabled])",
      );
      const target =
        ref.current?.querySelector<HTMLElement>("[data-dialog-autofocus]") ||
        (first?.matches(
          "textarea, input:not([type=checkbox], [type=radio], [type=file], [type=color], [type=range])",
        )
          ? first
          : undefined);
      target?.focus();
    }
    // On a desktop, closing returns to where the owner was, or to the open
    // session's message box when that is gone, such as after switching.
    return () => {
      if (!desktop()) return;
      const back =
        before instanceof HTMLElement &&
        before.isConnected &&
        before !== document.body
          ? before
          : document.querySelector<HTMLElement>(".composer textarea");
      back?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={titleId}
      // Focusable itself, so a dialog can open without focusing a field.
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        if (!onBack?.()) onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <header>
        <h2 id={titleId}>{title}</h2>
        <button
          className="icon-button"
          aria-label="Close dialog"
          onClick={onClose}
        >
          <Icon icon={X} />
        </button>
      </header>
      {children}
    </dialog>
  );
}
const narrowScreen = window.matchMedia("(max-width: 600px)");
/** The width up to which a session shows its conversation or its panel, as tabs (web/style.css). */
const tabbedSession = window.matchMedia("(max-width: 850px)");
/** A project card's line about its sessions in the overview. */
function projectSummary(sessions: ListedSession[]) {
  if (!sessions.length) return "No active sessions";
  const count = (status: Session["status"]) =>
      sessions.filter((s) => s.status === status).length,
    working = count("working"),
    queued = count("queued"),
    waiting = sessions.filter(needsAttention).length,
    last = sessions
      .map((s) => s.lastInteractionAt)
      .sort()
      .at(-1)!;
  return [
    `${sessions.length} active session${sessions.length === 1 ? "" : "s"}`,
    working && `${working} running`,
    queued && `${queued} queued`,
    waiting && `${waiting} waiting for you`,
    `last active ${new Date(last).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
/** The project page a place shows, if it shows one. */
function projectPlace(place?: Place) {
  if (!place?.project || place.session) return undefined;
  const tab: ProjectTab = isProjectTab(place.panel) ? place.panel : "sessions";
  return {
    id: place.project,
    tab,
    operationsView: place.operationsView,
    batchId: place.batchId,
  };
}
function NavToggle({ open, onOpen }: { open: boolean; onOpen: () => void }) {
  return (
    <button
      className="nav-toggle icon-button"
      aria-label="Open menu"
      aria-expanded={open}
      onClick={onOpen}
    >
      <Icon icon={Menu} />
    </button>
  );
}
/**
 * Scrolls a field into the visible part of the box that scrolls it, with a
 * little room around it. Only that box moves, never the page.
 */
function reveal(field: Element | null) {
  if (!(field instanceof HTMLElement) || field === document.body) return;
  for (let box = field.parentElement; box; box = box.parentElement) {
    const { overflowY } = getComputedStyle(box);
    if (!/auto|scroll/.test(overflowY) || box.scrollHeight <= box.clientHeight)
      continue;
    const room = 16,
      shown = box.getBoundingClientRect(),
      at = field.getBoundingClientRect();
    const below = at.bottom + room - shown.bottom,
      above = shown.top + room - at.top;
    // A field taller than the box shows its top, where typing starts.
    if (above > 0 || at.height + 2 * room > shown.height)
      box.scrollTop -= above;
    else if (below > 0) box.scrollTop += below;
    return;
  }
}
/**
 * Safari keeps the full-height layout when the on-screen keyboard opens and
 * slides the page up to the focused field: the header leaves the screen and
 * the page scrolls past its end. While the keyboard is up, the workspace
 * takes the visible area instead and stays pinned to it. That undoes
 * Safari's slide, so the focused field is then scrolled into the visible
 * area within its own scrolling box; otherwise a field low on a page, such as
 * a form just opened below a list, stays behind the keyboard.
 */
function useKeyboardViewport(workspace: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const visible = window.visualViewport,
      node = workspace.current;
    if (!visible || !node) return;
    const root = document.documentElement;
    let height = 0;
    const update = () => {
      // Pinch zoom also shrinks the visible area; only the keyboard keeps the scale.
      const keyboard =
        Math.abs(visible.scale - 1) < 0.01 &&
        visible.height < root.clientHeight - 80;
      root.classList.toggle("keyboard-open", keyboard);
      Object.assign(node.style, {
        position: keyboard ? "fixed" : "",
        inset: keyboard ? "0 0 auto 0" : "",
        height: keyboard ? `${visible.height}px` : "",
        transform: keyboard ? `translateY(${visible.offsetTop}px)` : "",
      });
      // Each time the visible area shrinks, as the keyboard opens or grows.
      const shrank = keyboard && visible.height < height;
      height = keyboard ? visible.height : root.clientHeight;
      if (shrank) reveal(document.activeElement);
    };
    // Moving to another field with the keyboard already up.
    const focused = (event: FocusEvent) => {
      if (root.classList.contains("keyboard-open"))
        requestAnimationFrame(() => reveal(event.target as Element));
    };
    // Closing, Safari can skip the last size report or leave the page slid up
    // until the next touch, floating the composer above the screen's bottom.
    // So look again as the keyboard goes; the workspace itself never scrolls.
    let timers: ReturnType<typeof setTimeout>[] = [];
    const settle = () => {
      update();
      if (
        !root.classList.contains("keyboard-open") &&
        Math.abs(visible.scale - 1) < 0.01 &&
        !document.activeElement?.matches(
          "input, textarea, select, [contenteditable]",
        ) &&
        (window.scrollY || visible.offsetTop)
      )
        window.scrollTo(0, 0);
    };
    const left = () => {
      timers.forEach(clearTimeout);
      timers = [100, 300, 600].map((delay) => setTimeout(settle, delay));
    };
    update();
    visible.addEventListener("resize", update);
    visible.addEventListener("scroll", update);
    document.addEventListener("focusout", left);
    document.addEventListener("focusin", focused);
    return () => {
      timers.forEach(clearTimeout);
      visible.removeEventListener("resize", update);
      visible.removeEventListener("scroll", update);
      document.removeEventListener("focusout", left);
      document.removeEventListener("focusin", focused);
      root.classList.remove("keyboard-open");
    };
  }, [workspace]);
}
/**
 * On phones a sideways swipe anywhere opens the drawer, which follows the
 * finger, and a swipe back closes it. The screen's edges stay the system's
 * Back where there is one (see swipe.ts). The backdrop dims as far as the
 * drawer is open.
 */
function useDrawerSwipe(
  drawer: RefObject<HTMLElement | null>,
  backdrop: RefObject<HTMLElement | null>,
  enabled: boolean,
  open: boolean,
  setOpen: (open: boolean) => void,
) {
  useEffect(() => {
    const node = drawer.current,
      shade = backdrop.current;
    if (!enabled || !node || !shade) return;
    // Open, only its session list scrolls. Safari moves the page behind the
    // drawer for a drag anywhere else, or one the list can't follow, being
    // too short or already at that end, so such a drag scrolls nothing.
    let held: { y: number; list?: HTMLElement } | undefined;
    const holds = (e: TouchEvent) => {
      if (!held || !e.cancelable) return false;
      const list = held.list;
      if (!list) return true;
      const dy = e.touches[0].clientY - held.y;
      if (dy > 0) return list.scrollTop <= 0;
      if (dy < 0)
        return list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
      return false;
    };
    const width = () => node.getBoundingClientRect().width;
    const offset = (dx: number) =>
      Math.min(0, Math.max(-width(), open ? dx : dx - width()));
    const settle = () => {
      node.classList.remove("dragging");
      node.style.transform = "";
      shade.classList.remove("dragging");
      shade.style.opacity = "";
    };
    const swipe = swipeTracker({
      // Closed, it opens from the page; open, it closes from itself or the backdrop.
      side: (e) =>
        open
          ? -1
          : node.contains(e.target as Node) ||
              document.querySelector("dialog[open]")
            ? undefined
            : 1,
      width,
      follow: (dx) => {
        node.classList.add("dragging");
        shade.classList.add("dragging");
        const x = offset(dx);
        node.style.transform = `translateX(${x}px)`;
        shade.style.opacity = String(1 + x / width());
      },
      release: (done) => {
        settle();
        if (done) setOpen(!open);
      },
    });
    const start = (e: TouchEvent) => {
      const list = node.querySelector("nav");
      held = open
        ? {
            y: e.touches[0].clientY,
            list: list?.contains(e.target as Node) ? list : undefined,
          }
        : undefined;
      swipe.start(e);
    };
    const move = (e: TouchEvent) => {
      if (holds(e)) e.preventDefault();
      swipe.move(e);
    };
    document.addEventListener("touchstart", start, { passive: true });
    document.addEventListener("touchmove", move, { passive: false });
    document.addEventListener("touchend", swipe.end);
    document.addEventListener("touchcancel", swipe.cancel);
    return () => {
      settle();
      document.removeEventListener("touchstart", start);
      document.removeEventListener("touchmove", move);
      document.removeEventListener("touchend", swipe.end);
      document.removeEventListener("touchcancel", swipe.cancel);
    };
  }, [drawer, backdrop, enabled, open, setOpen]);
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
export default function App() {
  const [state, setState] = useState<State>(),
    [selected, setSelected] = useState<string | undefined>(
      // A tapped notification opens its session.
      () =>
        linkedProject
          ? undefined
          : linkedSession ||
            localStorage.getItem("selected-session") ||
            undefined,
    ),
    [view, setView] = useState<SessionView>(),
    // The project whose page shows when no session is open.
    [opened, setOpened] = useState<
      | {
          id: string;
          tab: ProjectTab;
          operationsView?: OperationsView;
          batchId?: string;
        }
      | undefined
    >(() =>
      linkedProject
        ? {
            id: linkedProject.id,
            tab: isProjectTab(linkedProject.panel)
              ? linkedProject.panel
              : "sessions",
          }
        : linkedSession || localStorage.getItem("selected-session")
          ? undefined
          : projectPlace(currentPlace()),
    ),
    // The approvals inbox, which shows when no session or project is open.
    [inbox, setInbox] = useState(
      () =>
        !linkedProject &&
        !linkedSession &&
        !localStorage.getItem("selected-session") &&
        currentPlace()?.page === "approvals",
    ),
    [error, setError] = useState(""),
    [dialog, setDialog] = useState<
      "launch" | "settings" | "project" | "quota" | null
    >(null),
    // The access an approval opened Settings at: a request, or a renewal.
    [accessFocus, setAccessFocus] =
      useState<Extract<ApprovalPlace, { kind: "access" }>>(),
    [projectId, setProjectId] = useState<string>(),
    [connected, setConnected] = useState(false),
    [sidebarCollapsed, setSidebarCollapsed] = useState(
      () => localStorage.getItem("sidebar-collapsed") === "true",
    ),
    // Sessions whose sub-sessions the owner folded away in the sidebar.
    [folded, setFolded] = useState<ReadonlySet<string>>(() => {
      try {
        const ids = JSON.parse(
          localStorage.getItem("folded-sub-sessions") ?? "[]",
        );
        return new Set(Array.isArray(ids) ? ids.map(String) : []);
      } catch {
        return new Set();
      }
    }),
    [compact, setCompact] = useState(() => narrowScreen.matches),
    [navOpen, setNavOpen] = useState(false),
    // A phone starts new work in the main area instead of the launcher, in
    // its own project: settings dialogs choose a project of their own.
    [composing, setComposing] = useState<{ projectId?: string }>(),
    [hostSeen, setHostSeen] = useState(
      () => localStorage.getItem("host-update-seen") || "",
    ),
    // A short confirmation of what a key did, with its undo when it has one.
    [toast, setToast] = useState<{ text: string; undo?: () => void }>(),
    // The sidebar's one Tab stop; arrow keys move it.
    [navFocus, setNavFocus] = useState<string>();
  // The release this page loaded, which later states may have moved past.
  const hostLoaded = useRef<{ revision?: string }>(undefined);
  if (state && !hostLoaded.current)
    hostLoaded.current = { revision: state.host?.revision };
  const seeHostUpdate = (update: HostUpdate) => {
    localStorage.setItem("host-update-seen", update.at);
    setHostSeen(update.at);
  };
  const sidebar = useRef<HTMLElement>(null),
    backdrop = useRef<HTMLDivElement>(null),
    workspaceNode = useRef<HTMLDivElement>(null),
    selectedRef = useRef(selected),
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
    prefetchTimer = useRef<ReturnType<typeof setTimeout>>(undefined),
    pendingReviewModelRef = useRef<Record<string, Model>>({});
  const [pendingReviewModels, setPendingReviewModels] = useState<
    Record<string, Model>
  >({});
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
  // Without an open session, the place is a project's page or the overview.
  useEffect(() => {
    if (!selected)
      visit(
        inbox
          ? { page: "approvals" }
          : opened
            ? {
                project: opened.id,
                panel: opened.tab,
                operationsView: opened.operationsView,
                batchId: opened.batchId,
              }
            : {},
      );
  }, [
    selected,
    opened?.id,
    opened?.tab,
    opened?.operationsView,
    opened?.batchId,
    inbox,
  ]);
  // Viewing a session's project makes it the one new work starts in.
  useEffect(() => {
    if (view && view.session.id === selected)
      localStorage.setItem(lastProjectKey, view.session.projectId);
  }, [view?.session.id, selected]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        isLaunchKey(e) &&
        // A shell keeps Ctrl+E for the end of the line.
        !(e.target instanceof HTMLElement && e.target.closest(".xterm"))
      ) {
        e.preventDefault();
        e.stopPropagation();
        setProjectId(undefined);
        setDialog((current) => (current === "launch" ? null : "launch"));
      }
      if (
        e.key === "Escape" &&
        dialog &&
        !(
          e.target instanceof HTMLElement &&
          e.target.hasAttribute("data-escape-clears")
        )
      ) {
        e.preventDefault();
        e.stopPropagation();
        setDialog(null);
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [dialog]);
  // Back and forward return to a place: another session opens on what it
  // showed there; the open session's Workbench applies its own.
  useEffect(
    () =>
      onPlace((place) => {
        setDialog(null);
        setNavOpen(false);
        setComposing(undefined);
        setOpened(place.session ? undefined : projectPlace(place));
        setInbox(!place.session && place.page === "approvals");
        if (place.session === selectedRef.current) return;
        if (place.session && place.panel !== undefined) {
          const { session, ...shown } = place;
          localStorage.setItem(
            `session:${session}`,
            JSON.stringify({ ...readMemory(session), ...shown }),
          );
        }
        const cached = place.session && views.current.get(place.session);
        if (cached) setView(cached);
        setSelected(place.session);
      }),
    [],
  );
  // Names each history entry after its session, so the browser's list of
  // them reads as the places they are.
  const openedProject =
    !selected && opened
      ? state?.projects.find((p) => p.id === opened.id)
      : undefined;
  const title = selected
    ? view?.session.id === selected
      ? view.session.title
      : ""
    : openedProject?.name || "";
  useEffect(() => {
    document.title = title ? `${title} · Workbench` : appTitle;
  }, [title]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 6000);
    // Escape dismisses it, and only it, unless a dialog or menu is open.
    const key = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        dialog ||
        document.querySelector("details[open]")
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      setToast(undefined);
    };
    window.addEventListener("keydown", key, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", key, true);
    };
  }, [toast, dialog]);
  // Merge and Archive act on the open session from anywhere but the shell,
  // the message box included, so they go first.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const merging = isMergeKey(e);
      if ((!merging && !isArchiveKey(e)) || e.repeat) return;
      const open = view?.session.id === selected ? view : undefined;
      if (
        !open ||
        !project ||
        dialog ||
        composing ||
        (merging && project.scope) ||
        (e.target instanceof HTMLElement && e.target.closest(".xterm"))
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      if (merging) mergeByKey(open, project);
      else void archiveByKey(open);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  useEffect(() => {
    localStorage.setItem("sidebar-collapsed", String(sidebarCollapsed));
  }, [sidebarCollapsed]);
  const fold = (id: string, hide: boolean) => {
    const next = new Set(folded);
    if (hide) next.add(id);
    else next.delete(id);
    // Only sessions still listed stay remembered.
    const listed = new Set(state?.sessions.map((s) => s.id));
    const kept = [...next].filter((x) => listed.has(x));
    localStorage.setItem("folded-sub-sessions", JSON.stringify(kept));
    setFolded(new Set(kept));
  };
  useEffect(() => {
    const change = () => setCompact(narrowScreen.matches);
    narrowScreen.addEventListener("change", change);
    return () => narrowScreen.removeEventListener("change", change);
  }, []);
  // On narrow screens the sidebar is a drawer: it closes whenever the owner
  // navigates, opens a dialog, presses Escape, or widens the window.
  useEffect(() => setNavOpen(false), [compact, selected, dialog]);
  // Opening a session, also from a notification, leaves new work for later.
  useEffect(() => setComposing(undefined), [selected]);
  // The sidebar's Tab stop follows the open session.
  useEffect(() => setNavFocus(undefined), [selected]);
  // Widening the window takes the new work in hand to the launcher.
  useEffect(() => {
    if (!compact && composing) {
      setComposing(undefined);
      setProjectId(composing.projectId);
      setDialog("launch");
    }
  }, [compact]);
  useDrawerSwipe(sidebar, backdrop, compact, navOpen, setNavOpen);
  useKeyboardViewport(workspaceNode);
  useEffect(() => {
    if (!navOpen) return;
    // Focus enters the drawer itself: focusing its close button would ring it
    // whenever the browser decides script focus should be visible.
    sidebar.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    window.addEventListener("keydown", key);
    // Android's Back closes the open drawer rather than leaving the place.
    const watcher = closeWatcher(() => setNavOpen(false));
    return () => {
      window.removeEventListener("keydown", key);
      watcher?.destroy();
    };
  }, [navOpen]);
  async function action(fn: () => Promise<unknown>) {
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function choose(id: string) {
    // Opening the session loads it; a pending hover prefetch would repeat that.
    clearTimeout(prefetchTimer.current);
    const cached = views.current.get(id);
    if (cached) setView(cached);
    setSelected(id);
    setOpened(undefined);
    setInbox(false);
    setDialog(null);
    setNavOpen(false);
    setComposing(undefined);
  }
  // A tapped operations notice opens its project in a window already open.
  onProjectLink((id, panel) =>
    openProject(id, isProjectTab(panel) ? panel : "sessions"),
  );
  /** Opens a project's page, on its sessions unless another section is named. */
  function openProject(
    id: string,
    tab: ProjectTab = "sessions",
    operations?: { view: OperationsView; batchId: string },
  ) {
    clearTimeout(prefetchTimer.current);
    setSelected(undefined);
    setOpened({
      id,
      tab,
      operationsView: operations?.view,
      batchId: operations?.batchId,
    });
    setInbox(false);
    setDialog(null);
    setNavOpen(false);
    setComposing(undefined);
  }
  /** Opens the approvals inbox. */
  function openInbox() {
    clearTimeout(prefetchTimer.current);
    setSelected(undefined);
    setOpened(undefined);
    setInbox(true);
    setDialog(null);
    setNavOpen(false);
    setComposing(undefined);
  }
  /** Opens where an approval is applied: its proposal card, or its batch. */
  function openApproval(a: ApprovalView) {
    if (a.opens.kind === "operations")
      return openProject(a.opens.projectId, "operations", {
        view: a.kind === "write" ? "actions" : "queues",
        batchId: a.id,
      });
    // Access is signed in Settings, on its connection.
    if (a.opens.kind === "access") {
      setAccessFocus(a.opens);
      setDialog("settings");
      return;
    }
    const { sessionId, artifactId, versionId } = a.opens;
    localStorage.setItem(
      `session:${sessionId}`,
      JSON.stringify({
        ...readMemory(sessionId),
        panel: "artifacts",
        artifactKey: artifactId,
        artifactVersionId: versionId,
        mobile: "panel",
      }),
    );
    choose(sessionId);
  }
  /** Opens the launcher, or a phone's new session, starting new work in the given project. */
  function launch(id?: string) {
    if (id) localStorage.setItem(lastProjectKey, id);
    if (narrowScreen.matches) {
      setComposing({ projectId: id });
      setNavOpen(false);
    } else {
      setProjectId(id);
      setDialog("launch");
    }
  }
  const project = state?.projects.find((p) => p.id === view?.session.projectId);
  // The Workspace is pinned apart from the projects it acts on.
  const workspace = state?.projects.find((p) => p.scope);
  const projects = state?.projects.filter((p) => !p.scope) || [];
  function saveReviewModel(sessionId: string, next: Model) {
    pendingReviewModelRef.current = {
      ...pendingReviewModelRef.current,
      [sessionId]: next,
    };
    setPendingReviewModels(pendingReviewModelRef.current);
    void action(async () => {
      await api(`/sessions/${sessionId}`, "PATCH", { reviewModel: next });
    }).finally(() => {
      if (pendingReviewModelRef.current[sessionId] !== next) return;
      const { [sessionId]: _, ...rest } = pendingReviewModelRef.current;
      pendingReviewModelRef.current = rest;
      setPendingReviewModels(rest);
    });
  }
  function mergeByKey(open: SessionView, project: Project) {
    const savingReview = !!pendingReviewModelRef.current[open.session.id];
    const { blocked } = mergeAvailability(open, project, savingReview);
    if (open.delivery?.mode === "merge_main" && canRetryDelivery(open)) {
      if (savingReview) return setToast({ text: "Saving the review model" });
      setToast({
        text: `Retrying the merge to ${deliveryState(open, project).branch}…`,
      });
      return void action(() =>
        api(`/sessions/${open.session.id}/delivery/review`, "POST", {
          requestId: uuid(),
        }),
      );
    }
    if (blocked) return setToast({ text: blocked });
    setToast({
      text: `Merging to ${deliveryState(open, project).branch}…`,
    });
    void action(() =>
      api(`/sessions/${open.session.id}/merge`, "POST", { requestId: uuid() }),
    );
  }
  /** Archives the open session and moves on to the next one in the sidebar. */
  async function archiveByKey(open: SessionView) {
    const s = open.session;
    if (s.archivedAt) return;
    if (s.activeExecutionId || s.writer)
      return setToast({ text: archiveBlocked });
    const order = [...(workspace ? [workspace] : []), ...projects].flatMap(
      (p) => state?.sessions.filter((x) => x.projectId === p.id) || [],
    );
    const at = order.findIndex((x) => x.id === s.id);
    const next = at < 0 ? undefined : order[at + 1] || order[at - 1];
    setError("");
    try {
      await api(`/sessions/${s.id}/archive`, "POST");
    } catch (e) {
      return setError((e as Error).message);
    }
    // The owner may have moved on meanwhile.
    if (selectedRef.current === s.id) {
      if (next) choose(next.id);
      else setSelected(undefined);
    }
    setToast({
      text: `Archived “${s.title}”`,
      undo: () =>
        void action(async () => {
          await api(`/sessions/${s.id}/archive`, "DELETE");
          choose(s.id);
        }),
    });
    await refresh();
  }
  async function start(b: LaunchRequest) {
    await action(async () => {
      const { sessionId } = b.workspace
        ? await api<{ sessionId: string }>("/workspace/ask", "POST", {
            content: b.prompt,
            requestId: uuid(),
            model: b.model,
            mode: b.mode,
            focusSessionId:
              view?.session.id === selected && !project?.scope
                ? selected
                : undefined,
          })
        : await api<Session>("/sessions", "POST", {
            projectId: b.projectId,
            sourceId: b.sourceId,
            prompt: b.prompt,
            model: b.model,
            ...(b.reviewModel && { reviewModel: b.reviewModel }),
            mode: b.mode,
            requestId: uuid(),
          }).then((s) => ({ sessionId: s.id }));
      localStorage.removeItem(draftKey);
      localStorage.setItem(lastProjectKey, b.projectId);
      if (b.sourceId) {
        localStorage.setItem(`last-source:${b.projectId}`, b.sourceId);
        localStorage.removeItem(`last-repository:${b.projectId}`);
      }
      localStorage.setItem(
        `session:${sessionId}`,
        JSON.stringify({ ...defaults, mode: b.mode }),
      );
      // Open the new session with its prompt showing, not a loading screen.
      setView(await load(sessionId));
      choose(sessionId);
    });
  }
  const notices = state?.sessions.filter(needsAttention) || [];
  // Summarize the provider in use: the open session's, else the default for new sessions.
  const quotaProvider =
    (view?.session.id === selected && view?.session.model.harness) ||
    state?.settings.defaultProvider ||
    "codex";
  const quota = state?.quotas?.find((q) => q.provider === quotaProvider);
  const quotaNow = useQuotaClock(state?.quotas);
  // The sidebar is one Tab stop, the open session's button unless the arrow
  // keys moved it; the rest are reached with the arrow keys.
  // Each project's session rows, without the subtrees the owner folded.
  const rowsOf = (projectId: string) =>
    foldTree(
      sessionTree(
        (state?.sessions || []).filter((s) => s.projectId === projectId),
      ),
      folded,
    );
  const navStops = [...(workspace ? [workspace] : []), ...projects].flatMap(
    (p) => [
      `project:${p.id}`,
      `new:${p.id}`,
      ...rowsOf(p.id).flatMap((r) => [
        `session:${r.session.id}`,
        ...(r.children ? [`fold:${r.session.id}`] : []),
      ]),
    ],
  );
  const navStop =
    [navFocus, `session:${selected}`].find(
      (key) => key && navStops.includes(key),
    ) || navStops[0];
  const rove = (key: string) => ({
    tabIndex: key === navStop ? 0 : -1,
    "data-rove": "",
    onFocus: () => setNavFocus(key),
  });
  // A provider's own bucket, else its first, such as Antigravity's first model group.
  const quotaWindows =
    (quota?.buckets.find((b) => b.id === quotaProvider) ?? quota?.buckets[0])
      ?.windows || [];
  const quotaStatus =
    !quota?.checkedAt || !quotaWindows.length
      ? "Not reported yet"
      : quotaStale(quota, quotaNow)
        ? "Snapshot out of date"
        : undefined;
  // One aligned row per window: label, remaining, time to reset.
  const quotaRows = quotaStatus
    ? []
    : quotaWindows.map((w) => {
        const remaining = quotaRemaining(w, quotaNow);
        const resetIn = quotaResetIn(w, quotaNow);
        return [
          w.windowMinutes === 300
            ? "5h"
            : w.windowMinutes === 10080
              ? "Week"
              : quotaWindowLabel(w),
          remaining === undefined ? "updating" : `${remaining}% left`,
          resetIn ? `resets ${resetIn}` : "",
        ];
      });
  const snippetNames = state?.snippets ?? noSnippets;
  return (
    <SnippetNames.Provider value={snippetNames}>
      <div
        className={`workspace ${compact && navOpen ? "nav-open" : ""}`}
        ref={workspaceNode}
      >
        <aside
          ref={sidebar}
          tabIndex={compact ? -1 : undefined}
          className={`sidebar ${sidebarCollapsed && !compact ? "collapsed" : ""} ${navOpen ? "open" : ""}`}
        >
          <div className="sidebar-heading">
            <button
              className="brand"
              aria-label="Workbench"
              onClick={() => {
                setSelected(undefined);
                setOpened(undefined);
                setInbox(false);
                setComposing(undefined);
                setNavOpen(false);
              }}
            >
              <span className="sidebar-text">Workbench</span>
            </button>
            {compact ? (
              <button
                className="sidebar-toggle icon-button"
                aria-label="Close menu"
                onClick={() => setNavOpen(false)}
              >
                <Icon icon={X} />
              </button>
            ) : (
              <button
                className="sidebar-toggle icon-button"
                aria-label={
                  sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"
                }
                aria-expanded={!sidebarCollapsed}
                onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
              >
                <Icon
                  icon={sidebarCollapsed ? PanelLeftOpen : PanelLeftClose}
                />
              </button>
            )}
          </div>
          {/* Phones switch sessions from the list below and start new work
            from a project's +. */}
          {!compact && (
            <button
              className="new-button"
              title={`Find a session, start one, or ask Workspace (${launchKey})`}
              aria-label="Search or start"
              onClick={() => launch()}
            >
              <Icon icon={Search} />
              <span className="sidebar-text">Search or start…</span>
              <kbd>{launchKey}</kbd>
            </button>
          )}
          <button
            className={`inbox-button ${inbox && !selected ? "selected" : ""}`}
            aria-current={inbox && !selected ? "page" : undefined}
            aria-label={
              state?.approvalsWaiting
                ? `Approvals, ${state.approvalsWaiting} waiting`
                : "Approvals"
            }
            title="Approvals: what agents proposed, waiting for you"
            onClick={openInbox}
          >
            <Icon icon={Inbox} />
            <span className="sidebar-text">Approvals</span>
            {!!state?.approvalsWaiting && (
              <span className="inbox-count" aria-hidden="true">
                {state.approvalsWaiting}
              </span>
            )}
          </button>
          <nav
            aria-label="Projects and sessions"
            onKeyDown={(e) => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key))
                return;
              e.preventDefault();
              // A collapsed sidebar hides some buttons; they are skipped.
              const items = [
                ...e.currentTarget.querySelectorAll<HTMLElement>("[data-rove]"),
              ].filter((item) => item.getClientRects().length);
              const at = items.indexOf(document.activeElement as HTMLElement);
              items[
                e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? items.length - 1
                    : Math.max(
                        0,
                        Math.min(
                          items.length - 1,
                          at + (e.key === "ArrowDown" ? 1 : -1),
                        ),
                      )
              ]?.focus();
            }}
          >
            {[...(workspace ? [workspace] : []), ...projects].map((p) => (
              <section
                key={p.id}
                className={`project-group ${p.scope ? "workspace-group" : ""}`}
              >
                <div className="project-label">
                  <button
                    {...rove(`project:${p.id}`)}
                    title={
                      p.scope
                        ? "Workspace: sessions that see and act on every project"
                        : p.name
                    }
                    aria-current={
                      !selected && opened?.id === p.id ? "page" : undefined
                    }
                    onClick={() => openProject(p.id)}
                  >
                    {p.scope ? (
                      <Icon icon={Orbit} className="workspace-mark" />
                    ) : (
                      <span className="project-initial">{p.name[0]}</span>
                    )}
                    <span className="sidebar-text">{p.name}</span>
                    <OperationsDot health={state!.operationsHealth?.[p.id]} />
                  </button>
                  <button
                    {...rove(`new:${p.id}`)}
                    aria-label={`New session in ${p.name}`}
                    onClick={() => launch(p.id)}
                  >
                    <Icon icon={Plus} />
                  </button>
                </div>
                {rowsOf(p.id).map(({ session: s, depth, children, hidden }) => {
                  // A folded subtree's questions still show on its parent.
                  const waiting = [s, ...(hidden ?? [])].find(needsAttention);
                  const row = (
                    <button
                      key={s.id}
                      {...rove(`session:${s.id}`)}
                      title={s.title}
                      aria-label={depth ? `${s.title}, sub-session` : s.title}
                      className={`session-link ${depth ? "sub-session" : ""} ${selected === s.id ? "selected" : ""}`}
                      data-depth={depth || undefined}
                      onClick={() => choose(s.id)}
                      {...prefetch(s.id)}
                    >
                      <StatusDot session={s} state={state!} />
                      <span className="sidebar-text">{s.title}</span>
                      <span className="session-initial">{s.title[0]}</span>
                      {waiting && (
                        <span
                          className="attention-dot"
                          aria-label={shownStatus(waiting)}
                        >
                          •
                        </span>
                      )}
                    </button>
                  );
                  if (!children) return row;
                  return (
                    <div className="session-row" key={s.id}>
                      {row}
                      <button
                        {...rove(`fold:${s.id}`)}
                        className="subtree-toggle"
                        aria-expanded={!hidden}
                        aria-label={
                          hidden
                            ? `Show ${children} sub-session${children === 1 ? "" : "s"} of ${s.title}`
                            : `Hide sub-sessions of ${s.title}`
                        }
                        onClick={() => fold(s.id, !hidden)}
                      >
                        {hidden && <small>{children}</small>}
                        <Icon icon={hidden ? ChevronRight : ChevronDown} />
                      </button>
                    </div>
                  );
                })}
              </section>
            ))}
          </nav>
          <footer>
            <button
              className="quota-launch"
              aria-label="View subscription quota"
              title="Account-wide subscription quota"
              onClick={() => setDialog("quota")}
            >
              <span className="sidebar-text">
                {harnessInfo[quotaProvider].name} quota
                <small className="quota-summary">
                  {quotaStatus ? (
                    <span className="quota-status">{quotaStatus}</span>
                  ) : (
                    quotaRows
                      .flat()
                      .map((cell, i) => <span key={i}>{cell}</span>)
                  )}
                </small>
              </span>
            </button>
            <div className="sidebar-footer-row">
              <button
                aria-label="Settings"
                title="Settings"
                onClick={() => setDialog("settings")}
              >
                <Icon icon={SettingsIcon} />
                <span className="sidebar-text"> Settings</span>
              </button>
              <span className={`connection ${connected ? "online" : ""}`}>
                {connected ? "Connected" : "Reconnecting"}
              </span>
            </div>
          </footer>
        </aside>
        {compact && (
          <div
            ref={backdrop}
            className={`nav-backdrop ${navOpen ? "open" : ""}`}
            onClick={() => setNavOpen(false)}
          />
        )}
        {/* Behind the open drawer the page takes no focus or touch: Safari would
          otherwise scroll the conversation for a drag in the drawer. */}
        <main className="main" inert={compact && navOpen}>
          {error && (
            <div role="alert" className="error-banner">
              <span>{error}</span>
              <button onClick={() => setError("")} aria-label="Dismiss error">
                <Icon icon={X} />
              </button>
              {error.includes("Sign in") && (
                <a href={signInHref(selected)}>Sign in</a>
              )}
            </div>
          )}
          {state?.hostUpdate &&
            showsHostUpdate(state.hostUpdate, hostSeen, {
              ...hostLoaded.current,
              hosted: Boolean(state.host),
            }) && (
              <div className="host-banner-anchor">
                <div
                  role="status"
                  className={`host-banner ${state.hostUpdate.status}`}
                >
                  <span>{state.hostUpdate.message}</span>
                  {state.hostUpdate.status === "updated" && (
                    <button
                      onClick={() => {
                        seeHostUpdate(state.hostUpdate!);
                        window.location.reload();
                      }}
                    >
                      Reload
                    </button>
                  )}
                  {state.hostUpdate.status === "failed" &&
                    state.hostUpdate.sessionId && (
                      <button
                        onClick={() => choose(state.hostUpdate!.sessionId!)}
                      >
                        Open fix session
                      </button>
                    )}
                  <button
                    aria-label="Dismiss workbench update notice"
                    onClick={() => seeHostUpdate(state.hostUpdate!)}
                  >
                    <Icon icon={X} />
                  </button>
                </div>
              </div>
            )}
          {composing && state ? (
            <NewSession
              key={composing.projectId || "new"}
              state={state}
              projectId={composing.projectId}
              viewing={
                view?.session.id === selected && !project?.scope
                  ? selected
                  : undefined
              }
              start={start}
              onClose={() => setComposing(undefined)}
              nav={<NavToggle open={navOpen} onOpen={() => setNavOpen(true)} />}
            />
          ) : !selected && inbox && state ? (
            <Approvals
              cursor={state.cursor}
              projects={state.projects}
              open={openApproval}
              action={action}
              nav={<NavToggle open={navOpen} onOpen={() => setNavOpen(true)} />}
            />
          ) : !selected && opened ? (
            openedProject ? (
              <ProjectPage
                cursor={state!.cursor}
                modelOptions={{
                  catalogs: state!.harnesses,
                  defaults: state!.settings.providers,
                  automation: state!.settings.automation,
                }}
                key={openedProject.id}
                project={openedProject}
                tab={opened.tab}
                setTab={(tab) => setOpened({ id: openedProject.id, tab })}
                operationsView={opened.operationsView}
                batchId={opened.batchId}
                setOperationsView={(operationsView) =>
                  setOpened({ ...opened, operationsView, batchId: undefined })
                }
                active={state!.sessions.filter(
                  (s) => s.projectId === openedProject.id,
                )}
                changed={state!.sessions
                  .filter((s) => s.projectId === openedProject.id)
                  .map(
                    (s) =>
                      `${s.id}:${s.status}:${s.title}:${s.lastInteractionAt}:${s.activeExecutionId || ""}:${s.writer || ""}`,
                  )
                  .join()}
                dot={(s) => <StatusDot session={s} state={state!} />}
                open={choose}
                launch={() => launch(openedProject.id)}
                action={action}
                nav={
                  <NavToggle open={navOpen} onOpen={() => setNavOpen(true)} />
                }
                settings={
                  <ProjectSetup
                    layout="page"
                    project={openedProject}
                    projects={state!.projects}
                    github={state!.github}
                    onClose={() => {}}
                    onDone={() => void refresh()}
                    archive={async () => {
                      await api(
                        `/projects/${openedProject.id}/archive`,
                        "POST",
                      );
                      setOpened(undefined);
                      await refresh();
                    }}
                    save={async (b) => {
                      const p = await api<Project>(
                        `/projects/${openedProject.id}`,
                        "PATCH",
                        b,
                      );
                      await refresh();
                      return p;
                    }}
                  />
                }
              />
            ) : state ? (
              <div className="loading">
                <p>This project is archived or no longer exists.</p>
                <button onClick={() => setOpened(undefined)}>
                  Back to the overview
                </button>
              </div>
            ) : (
              <div className="loading">Opening project…</div>
            )
          ) : !selected ? (
            <div className="overview">
              <header className="overview-header">
                <div className="overview-title">
                  <NavToggle open={navOpen} onOpen={() => setNavOpen(true)} />
                  <h1>Workbench</h1>
                  <button className="primary" onClick={() => launch()}>
                    <Icon icon={Plus} /> Start a session
                  </button>
                </div>
                <p className="hint keyboard-hint">
                  Press <kbd>{launchKey}</kbd> anywhere to find a session, start
                  one, or ask Workspace.
                </p>
              </header>
              {state?.authNotices?.map((n) => (
                <div key={n.provider} className="notice">
                  {n.message}
                </div>
              ))}
              {state?.worker.status === "draining" ? (
                <div className="notice">
                  <strong>The worker is restarting</strong>
                  <p>{heldBy(state.worker)}</p>
                </div>
              ) : (
                state?.worker.status !== "ready" && (
                  <div className="notice">
                    <strong>Environments are offline</strong>
                    <p>
                      Restart the local launcher with <code>npm run local</code>{" "}
                      to run agents and applications.
                    </p>
                  </div>
                )
              )}
              {notices.length > 0 && (
                <section className="attention">
                  <h2>
                    Needs your attention <span>{notices.length}</span>
                  </h2>
                  {notices.map((s) => (
                    <button
                      key={s.id}
                      onClick={() => choose(s.id)}
                      {...prefetch(s.id)}
                    >
                      <span className={`status-dot ${shownStatus(s)}`} />
                      <div>
                        <strong>{s.title}</strong>
                        <small>
                          {
                            state?.projects.find((p) => p.id === s.projectId)
                              ?.name
                          }
                          <span> · {attentionLabel(s)}</span>
                        </small>
                      </div>
                      <span className="status-label">{attentionLabel(s)}</span>
                      <Icon icon={ArrowRight} />
                    </button>
                  ))}
                </section>
              )}
              <section className="projects">
                <div className="section-title">
                  <h2>Projects</h2>
                  {/* An empty workspace offers one way in: the empty state's button. */}
                  {!!state?.projects.length && (
                    <button
                      onClick={() => {
                        setProjectId(undefined);
                        setDialog("project");
                      }}
                    >
                      <Icon icon={Plus} /> Add project
                    </button>
                  )}
                </div>
                {state && projects.length === 0 && (
                  <div className="empty">
                    <h3>Start with a project</h3>
                    <p>
                      A project keeps your repository, instructions, and
                      sessions together.
                    </p>
                    <button
                      className="primary"
                      onClick={() => {
                        setProjectId(undefined);
                        setDialog("project");
                      }}
                    >
                      <Icon icon={Plus} /> Create project
                    </button>
                  </div>
                )}
                {projects.map((p) => (
                  <article className="project-card" key={p.id}>
                    <header>
                      <div>
                        <span className="project-icon" aria-hidden="true">
                          {p.name[0].toUpperCase()}
                        </span>
                        <h3>
                          {/* The whole card opens the project's page. */}
                          <button
                            className="project-card-open"
                            aria-label={`Open ${p.name}`}
                            onClick={() => openProject(p.id)}
                          >
                            {p.name}
                          </button>
                          <OperationsDot
                            health={state!.operationsHealth?.[p.id]}
                          />
                        </h3>
                      </div>
                      <Icon icon={ArrowRight} />
                    </header>
                    <p>{repositorySummary(p)}</p>
                    <p className="project-card-summary">
                      {projectSummary(
                        state!.sessions.filter((s) => s.projectId === p.id),
                      )}
                    </p>
                    <button
                      className="project-start"
                      disabled={
                        !!p.repositoryCreation &&
                        p.repositoryCreation.status !== "succeeded"
                      }
                      onClick={() => launch(p.id)}
                    >
                      <Icon icon={Plus} /> Start a session
                    </button>
                  </article>
                ))}
                <ArchivedProjects action={action} />
              </section>
            </div>
          ) : view && view.session.id === selected && !project && state ? (
            <div className="loading">
              <p>This session belongs to an archived project.</p>
              <button onClick={() => setSelected(undefined)}>
                Back to the overview
              </button>
            </div>
          ) : view && view.session.id === selected && project ? (
            // A view can arrive before the first state; it waits for its project.
            <Workbench
              key={selected}
              view={view}
              project={project}
              state={state!}
              action={action}
              setup={() => openProject(project.id, "settings")}
              open={choose}
              pendingReviewModel={pendingReviewModels[view.session.id]}
              onChangeReviewModel={(next) =>
                saveReviewModel(view.session.id, next)
              }
              nav={<NavToggle open={navOpen} onOpen={() => setNavOpen(true)} />}
            />
          ) : (
            <div className="loading">Opening session…</div>
          )}
        </main>
        {toast && (
          <div role="status" className="toast">
            <span>{toast.text}</span>
            {toast.undo && (
              <button
                onClick={() => {
                  setToast(undefined);
                  toast.undo!();
                }}
              >
                Undo
              </button>
            )}
            <button
              className="toast-close"
              aria-label="Dismiss"
              onClick={() => setToast(undefined)}
            >
              <Icon icon={X} />
            </button>
          </div>
        )}
        {dialog === "launch" && state && (
          <Launcher
            state={state}
            viewing={selected}
            projectId={projectId}
            choose={choose}
            start={start}
            onClose={() => setDialog(null)}
          />
        )}
        {/* Creating a project; an existing one is set up on its page. */}
        {dialog === "project" && state && (
          <ProjectSetup
            key="new"
            projects={state.projects}
            github={state.github}
            onClose={() => setDialog(null)}
            onDone={(p) => openProject(p.id)}
            archive={async () => {}}
            save={async (b) => {
              const p = await api<Project>("/projects", "POST", b);
              await refresh();
              return p;
            }}
          />
        )}
        {dialog === "settings" && state && (
          <SettingsDialog
            state={state}
            accessFocus={accessFocus}
            onClose={() => {
              setDialog(null);
              setAccessFocus(undefined);
            }}
            action={action}
          />
        )}
        {dialog === "quota" && state && (
          <QuotaDialog
            quotas={state.quotas || []}
            now={quotaNow}
            onClose={() => setDialog(null)}
          />
        )}
      </div>
    </SnippetNames.Provider>
  );
}
function ArchivedProjects({
  action,
}: {
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const [projects, setProjects] = useState<Project[]>();
  const load = () => api<Project[]>("/projects/archived").then(setProjects);
  return (
    <div className="archived-projects">
      <button
        type="button"
        className="text-button switch-archived"
        aria-expanded={!!projects}
        onClick={() => (projects ? setProjects(undefined) : void action(load))}
      >
        {projects ? "Hide archived projects" : "Show archived projects"}
      </button>
      {projects && !projects.length && (
        <p className="hint">No archived projects.</p>
      )}
      {projects?.map((p) => (
        <div className="archived-project" key={p.id}>
          <span>{p.name}</span>
          <button
            type="button"
            aria-label={`Restore ${p.name}`}
            onClick={() =>
              void action(async () => {
                await api(`/projects/${p.id}/archive`, "DELETE");
                await load();
              })
            }
          >
            <Icon icon={ArchiveRestore} /> Restore
          </button>
        </div>
      ))}
    </div>
  );
}
/**
 * The time quotas are shown as of. Idle apps read no new snapshot, so it
 * renders again on its own when a window resets, a countdown changes or a
 * snapshot goes out of date, and on showing the app.
 */
function useQuotaClock(quotas: ProviderQuota[] | undefined) {
  const [tick, setTick] = useState(0),
    // What shows is as of this render; the update is scheduled from the
    // same moment, so a change due between the two is not skipped.
    now = Date.now(),
    shownAt = useRef(now);
  shownAt.current = now;
  useEffect(() => {
    const delay = quotaUpdateDelay(quotas, shownAt.current);
    const shown = () => {
      if (!document.hidden) setTick((t) => t + 1);
    };
    document.addEventListener("visibilitychange", shown);
    const timer =
      delay === undefined
        ? undefined
        : setTimeout(() => setTick((t) => t + 1), delay);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [quotas, tick]);
  return now;
}
function QuotaDialog({
  quotas,
  now,
  onClose,
}: {
  quotas: ProviderQuota[];
  now: number;
  onClose: () => void;
}) {
  return (
    <Modal title="Subscription quota" onClose={onClose}>
      <p className="hint">
        Remaining account-wide allowance, including usage outside this
        workbench. Refreshes about every five minutes; values come from the
        provider, not token-count estimates.
      </p>
      {harnessIds.map((provider) => {
        const quota = quotas.find((q) => q.provider === provider);
        const stale = quotaStale(quota, now);
        return (
          <section
            className="quota-card"
            key={provider}
            aria-label={`${harnessInfo[provider].name} quota`}
          >
            <h3>{harnessInfo[provider].name}</h3>
            {!quota?.buckets.length ? (
              <p className="hint">
                Quota is not available yet. The worker needs a connected{" "}
                {harnessInfo[provider].name} subscription.
              </p>
            ) : (
              quota.buckets.map((bucket) => (
                <div key={bucket.id}>
                  {(quota.buckets.length > 1 || bucket.name) && (
                    <h4>{bucket.name || bucket.id}</h4>
                  )}
                  {bucket.windows.map((window, i) => {
                    const remaining = quotaRemaining(window, now),
                      label = quotaWindowLabel(window),
                      resetIn = quotaResetIn(window, now);
                    return (
                      <div className="quota-window" key={i}>
                        <div className="quota-window-heading">
                          <span>{label}</span>
                          <strong>
                            {remaining === undefined
                              ? "Awaiting reset update"
                              : `${remaining}% ${stale ? "last reported remaining" : "remaining"}`}
                          </strong>
                        </div>
                        {remaining !== undefined && (
                          <div
                            className={`quota-track ${remaining <= 10 ? "low" : ""}`}
                            role="progressbar"
                            aria-label={`${provider} ${label} remaining quota`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={remaining}
                          >
                            <span style={{ width: `${remaining}%` }} />
                          </div>
                        )}
                        <p className="hint">
                          {window.resetsAt
                            ? `Resets ${resetIn ? `in ${resetIn} · ` : ""}${new Date(window.resetsAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`
                            : "Reset time not reported"}
                        </p>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
            {quota?.checkedAt && (
              <p className="hint">
                {stale ? "Snapshot may be out of date. " : ""}Last checked{" "}
                {new Date(quota.checkedAt).toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
                .
              </p>
            )}
            {quota?.error && <p className="hint">{quota.error}</p>}
          </section>
        );
      })}
    </Modal>
  );
}
/**
 * What new work starts with: the prompt, project, repository, mode and model.
 * It survives closing the launcher or the phone's new session view until a
 * session starts, and is shared between them.
 */
function useNewSessionDraft(state: State, projectId?: string) {
  const [draft] = useState(readDraft);
  const workspace = state.projects.find((p) => p.scope);
  const known = (id?: string | null) => state.projects.find((p) => p.id === id);
  const [pid, setPid] = useState(
      () =>
        (
          known(projectId) ||
          known(draft.projectId) ||
          known(localStorage.getItem(lastProjectKey)) ||
          known(state.sessions[0]?.projectId) ||
          workspace ||
          state.projects[0]
        )?.id || "",
    ),
    [chosenRepository, setRepository] = useState(draft.sourceId),
    [text, setText] = useState(draft.prompt || ""),
    [chosenMode, setMode] = useState(draft.mode),
    [model, setModel] = useState(
      draft.model || state.settings.providers[state.settings.defaultProvider],
    ),
    [reviewModel, setReviewModel] = useState(
      draft.reviewModel || state.settings.review,
    );
  const target = known(pid);
  const mode = chosenMode ?? defaultMode(!!target?.scope);
  const repositories = target?.sources || [];
  // A project with several repositories starts where the owner last started
  // (saved as last-repository before sources were named so).
  const sourceId = (
    repositories.find(
      (r) =>
        r.id ===
        (chosenRepository ??
          localStorage.getItem(`last-source:${pid}`) ??
          localStorage.getItem(`last-repository:${pid}`)),
    ) || repositories[0]
  )?.id;
  useEffect(() => {
    if (text.trim()) {
      localStorage.setItem(
        draftKey,
        JSON.stringify({
          prompt: text,
          mode: chosenMode,
          model,
          reviewModel,
          projectId: pid,
          sourceId: chosenRepository,
        }),
      );
    } else localStorage.removeItem(draftKey);
  }, [text, chosenMode, model, reviewModel, pid, chosenRepository]);
  // Choosing a project makes it the one new work starts in next time too.
  function pick(id: string) {
    setPid(id);
    setRepository(undefined);
    localStorage.setItem(lastProjectKey, id);
  }
  return {
    workspace,
    pid,
    pick,
    target,
    repositories,
    sourceId,
    setRepository,
    text,
    setText,
    chosenMode,
    mode,
    setMode,
    model,
    setModel,
    reviewModel,
    setReviewModel,
  };
}
type LaunchRow =
  | { kind: "session"; session: Session; archived?: boolean }
  | { kind: "start"; project: Project }
  | { kind: "project"; project: Project };
/** One place to find a session, start one in any project, or ask Workspace. */
function Launcher({
  state,
  viewing,
  projectId,
  choose,
  start,
  onClose,
}: {
  state: State;
  /** The open session: left out of the results and shown to Workspace. */
  viewing?: string;
  projectId?: string;
  choose: (id: string) => void;
  start: (b: LaunchRequest) => Promise<void>;
  onClose: () => void;
}) {
  const {
    workspace,
    pid,
    pick,
    target,
    repositories,
    sourceId,
    setRepository,
    text,
    setText,
    chosenMode,
    mode,
    setMode,
    model,
    setModel,
    reviewModel,
    setReviewModel,
  } = useNewSessionDraft(state, projectId);
  const [modelOpen, setModelOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [activeIndex, setActiveIndex] = useState(0),
    [archived, setArchived] = useState<Session[]>(),
    [archivedError, setArchivedError] = useState("");
  const listId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const query = text.trim();
  // "@name" picks the project new work starts in.
  const picking = /^@(\S*)$/.exec(query)?.[1].toLowerCase();
  // Archived sessions are found by searching; fetched once there is a query.
  useEffect(() => {
    if (query && !archived && !archivedError)
      void api<Session[]>("/sessions/archived").then(setArchived, (e) =>
        setArchivedError((e as Error).message),
      );
  }, [!!query]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = "auto";
    // Measured once the dialog shows; until then one row is enough.
    if (node.scrollHeight) node.style.height = `${node.scrollHeight + 2}px`;
  }, [text]);
  const projectName = (id: string) =>
    state.projects.find((p) => p.id === id)?.name;
  const matches = (s: Session) =>
    (s.title + " " + (projectName(s.projectId) || ""))
      .toLowerCase()
      .includes(query.toLowerCase());
  // The previously viewed session comes first, so the launcher goes back.
  const previous = readRecent().find((id) => id !== viewing);
  const rows: LaunchRow[] =
    picking !== undefined
      ? [...(workspace ? [workspace] : []), ...state.projects]
          .filter(
            (p, i, all) =>
              all.indexOf(p) === i &&
              p.name.toLowerCase().replace(/\s+/g, "").includes(picking),
          )
          .map((project) => ({ kind: "project", project }))
      : [
          ...state.sessions
            .filter((s) => s.id !== viewing && matches(s))
            .sort((a, b) => +(b.id === previous) - +(a.id === previous))
            .map((session) => ({ kind: "session" as const, session })),
          ...(query && target
            ? [
                target,
                ...(workspace && workspace !== target ? [workspace] : []),
              ]
            : []
          ).map((project) => ({ kind: "start" as const, project })),
          ...(query ? archived || [] : []).filter(matches).map((session) => ({
            kind: "session" as const,
            session,
            archived: true,
          })),
        ];
  const selectedIndex = Math.min(activeIndex, Math.max(0, rows.length - 1));
  useEffect(() => {
    document
      .getElementById(`${listId}-${selectedIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [listId, selectedIndex, text]);
  async function launch(project: Project) {
    if (busy || !query) return;
    setBusy(true);
    try {
      await start({
        projectId: project.id,
        workspace: !!project.scope,
        prompt: query,
        mode: chosenMode ?? defaultMode(!!project.scope),
        model,
        reviewModel: project.scope ? undefined : reviewModel,
        sourceId: project.id === pid ? sourceId : undefined,
      });
    } finally {
      setBusy(false);
    }
  }
  function activate(row: LaunchRow) {
    if (row.kind === "project") {
      pick(row.project.id);
      setText("");
      setActiveIndex(0);
      input.current?.focus();
    } else if (row.kind === "start") void launch(row.project);
    else {
      // Text that found a session was a search, not new work.
      localStorage.removeItem(draftKey);
      choose(row.session.id);
    }
  }
  return (
    <Modal title="Search or start" onClose={onClose}>
      <textarea
        ref={input}
        autoFocus
        data-dialog-autofocus
        rows={1}
        className="launcher-input"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          rows.length ? `${listId}-${selectedIndex}` : undefined
        }
        placeholder="Find a session, or describe new work…"
        aria-label="Find a session or describe new work"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setActiveIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Tab" && e.shiftKey) {
            e.preventDefault();
            setMode(mode === "plan" ? "build" : "plan");
          } else if (
            (e.key === "ArrowDown" || e.key === "ArrowUp") &&
            rows.length &&
            !text.includes("\n")
          ) {
            e.preventDefault();
            setActiveIndex(
              (selectedIndex + (e.key === "ArrowDown" ? 1 : -1) + rows.length) %
                rows.length,
            );
          } else if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
            if (touchKeyboard() && !e.metaKey && !e.ctrlKey) return;
            e.preventDefault();
            // ⌘/Ctrl+Enter starts new work even when sessions match.
            if (e.metaKey || e.ctrlKey) {
              if (target && picking === undefined) void launch(target);
            } else if (rows[selectedIndex]) activate(rows[selectedIndex]);
          }
        }}
      />
      <div className="launcher-options">
        <Select
          aria-label="Project"
          value={pid}
          onChange={(e) => pick(e.target.value)}
        >
          {workspace && <option value={workspace.id}>Workspace</option>}
          {state.projects
            .filter((p) => !p.scope)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </Select>
        {repositories.length > 1 && (
          <Select
            aria-label="Repository"
            value={sourceId}
            onChange={(e) => setRepository(e.target.value)}
          >
            {repositories.map((r) => (
              <option value={r.id} key={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        )}
        <ModeToggle mode={mode} onChange={setMode} />
        <ModelSummary
          model={model}
          catalogs={state.harnesses}
          open={modelOpen}
          onToggle={() => setModelOpen(!modelOpen)}
        />
      </div>
      {modelOpen &&
        (target?.scope ? (
          <ModelFields
            value={model}
            onChange={setModel}
            catalogs={state.harnesses}
            defaults={state.settings.providers}
          />
        ) : (
          <div className="launcher-models">
            <section className="model-group" aria-label="Coding model">
              <h4>Coding</h4>
              <ModelFields
                value={model}
                onChange={setModel}
                catalogs={state.harnesses}
                defaults={state.settings.providers}
              />
            </section>
            <section className="model-group" aria-label="Review model">
              <h4>Independent review</h4>
              <ModelFields
                value={reviewModel}
                onChange={setReviewModel}
                catalogs={state.harnesses}
                defaults={state.settings.providers}
              />
            </section>
          </div>
        ))}
      <div
        className="switch-results"
        role="listbox"
        id={listId}
        aria-label="Sessions and new work"
      >
        {rows.map((row, index) => {
          const shared = {
            id: `${listId}-${index}`,
            role: "option",
            "aria-selected": selectedIndex === index,
            tabIndex: -1,
            onClick: () => activate(row),
          };
          if (row.kind === "session")
            return (
              <button key={row.session.id} {...shared}>
                <StatusDot session={row.session} state={state} />
                <span>
                  {row.session.title}
                  <small>
                    {projectName(row.session.projectId)}
                    {row.archived && " · archived"}
                  </small>
                </span>
                <kbd>↵</kbd>
              </button>
            );
          const p = row.project,
            name = p.scope ? "Workspace" : p.name;
          return (
            <button
              key={`${row.kind}-${p.id}`}
              {...shared}
              className="start-row"
              disabled={row.kind === "start" && busy}
            >
              <Icon
                icon={
                  p.scope ? Orbit : row.kind === "start" ? Plus : ArrowRight
                }
              />
              {row.kind === "project" ? (
                <span>
                  Start in {name}
                  <small>
                    {p.scope
                      ? "Every project"
                      : p.sources.map((r) => r.name).join(", ") ||
                        "No repository connected"}
                  </small>
                </span>
              ) : (
                <span>
                  Start in {name}: <q>{query}</q>
                  <small>
                    {p.scope
                      ? "Workspace sees every project and the session you’re viewing."
                      : [
                          mode === "plan" ? "Plan" : "Build",
                          repositories.find((r) => r.id === sourceId)?.name,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                  </small>
                </span>
              )}
              {row.kind === "start" && busy ? (
                <kbd className="busy">Starting…</kbd>
              ) : (
                <kbd>↵</kbd>
              )}
            </button>
          );
        })}
        {!rows.length && (
          <p className="hint">
            {picking !== undefined
              ? "No matching projects."
              : query
                ? "No matching sessions."
                : "Type to find a session, or describe new work and press ↵ to start it. Type @ to choose a project."}
          </p>
        )}
        {archivedError && (
          <p role="alert" className="error-text">
            {archivedError}
          </p>
        )}
      </div>
    </Modal>
  );
}
/**
 * A phone starts new work in an empty conversation: the project in the
 * header and the message box at the bottom, where a session's would be.
 */
function NewSession({
  state,
  projectId,
  viewing,
  start,
  onClose,
  nav,
}: {
  state: State;
  projectId?: string;
  /** The session the owner came from, shown to Workspace. */
  viewing?: string;
  start: (b: LaunchRequest) => Promise<void>;
  onClose: () => void;
  nav: ReactNode;
}) {
  const {
    target,
    repositories,
    sourceId,
    setRepository,
    text,
    setText,
    mode,
    setMode,
    model,
    setModel,
    reviewModel,
    setReviewModel,
  } = useNewSessionDraft(state, projectId);
  const [modelOpen, setModelOpen] = useState(false),
    [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null),
    nextCaret = useRef<number | undefined>(undefined),
    emptyHeight = useRef<{ key: string; height: number }>(undefined);
  const complete = useSnippetCompletion({
    value: text,
    onChange: setText,
    input,
    placement: "above",
  });
  const prompt = text.trim();
  const placeholder = target?.scope
    ? "Ask about any project, or ask for something to be done…"
    : "Discuss an idea or ask for a change…";
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    if (nextCaret.current !== undefined) {
      node.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = undefined;
    }
    fitMessage(node, emptyHeight, placeholder);
  }, [text, placeholder]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!target || !prompt || busy) return;
    setBusy(true);
    try {
      await start({
        projectId: target.id,
        workspace: !!target.scope,
        prompt,
        mode,
        model,
        reviewModel: target.scope ? undefined : reviewModel,
        sourceId,
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="workbench new-session">
      <header className="session-header">
        {nav}
        {/* The project is chosen by starting from its + in the drawer. */}
        <div className="session-heading">
          <span className="breadcrumb">
            {target?.scope ? "Workspace" : target?.name}
          </span>
          <div className="session-title">
            <h1>New session</h1>
          </div>
        </div>
        <div className="session-tools">
          <button
            type="button"
            className="icon-only"
            aria-label="Close new session"
            onClick={onClose}
          >
            <Icon icon={X} />
          </button>
        </div>
      </header>
      <div className="workbench-body">
        <section
          className="conversation mobile-active"
          aria-label="New session"
        >
          <div className="conversation-scroll">
            {target?.scope && (
              <p className="hint new-session-hint">
                Workspace sees every project
                {viewing ? " and the session you were viewing" : ""}.
              </p>
            )}
            {repositories.length > 1 && (
              <label className="new-session-repository">
                Repository
                <Select
                  value={sourceId}
                  onChange={(e) => setRepository(e.target.value)}
                >
                  {repositories.map((r) => (
                    <option value={r.id} key={r.id}>
                      {r.name}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {modelOpen &&
              (target?.scope ? (
                <ModelFields
                  value={model}
                  onChange={setModel}
                  catalogs={state.harnesses}
                  defaults={state.settings.providers}
                />
              ) : (
                <div className="launcher-models">
                  <section className="model-group" aria-label="Coding model">
                    <h4>Coding</h4>
                    <ModelFields
                      value={model}
                      onChange={setModel}
                      catalogs={state.harnesses}
                      defaults={state.settings.providers}
                    />
                  </section>
                  <section className="model-group" aria-label="Review model">
                    <h4>Independent review</h4>
                    <ModelFields
                      value={reviewModel}
                      onChange={setReviewModel}
                      catalogs={state.harnesses}
                      defaults={state.settings.providers}
                    />
                  </section>
                </div>
              ))}
          </div>
          <form className="composer" onSubmit={submit}>
            <div className="composer-input">
              <textarea
                ref={input}
                aria-label="Message"
                rows={1}
                autoFocus
                placeholder={placeholder}
                value={text}
                onChange={(e) => setText(e.target.value)}
                {...complete.field}
                onKeyDown={(ev) => {
                  if (complete.keyDown(ev)) return;
                  messageKey(
                    ev,
                    () => setMode(mode === "plan" ? "build" : "plan"),
                    (draft, caret) => {
                      nextCaret.current = caret;
                      setText(draft);
                    },
                  );
                }}
              />
              {complete.menu}
            </div>
            <div className="composer-footer">
              <div>
                <ModeToggle mode={mode} onChange={setMode} />
                <ModelSummary
                  model={model}
                  catalogs={state.harnesses}
                  open={modelOpen}
                  onToggle={() => setModelOpen(!modelOpen)}
                />
              </div>
              <div>
                <button
                  className="primary send"
                  disabled={!target || !prompt || busy}
                >
                  {busy ? "Starting…" : "Start"} <Icon icon={ArrowUp} />
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
/** The settings a project's form edits, as they stand in a saved project. */
const projectFields = (p?: Project) => ({
  name: p?.name || "",
  instructions: p?.instructions || "",
  repos: p?.sources || [],
  definition: JSON.stringify(p?.definition || defaultDefinition(), null, 2),
  docs: p?.documents || [],
  promote: p?.data?.promoteOnMerge ?? false,
  engine: p?.allowContainerEngine ?? false,
  review: p?.reviewBeforeMerge ?? true,
  autoMerge: p?.autoMerge ?? false,
});
/**
 * A project's settings: a dialog that creates a project, or the Settings
 * section of an existing project's page.
 */
function ProjectSetup({
  project,
  projects,
  github,
  layout = "dialog",
  onClose,
  onDone,
  save,
  archive,
}: {
  project?: Project;
  projects: Project[];
  github: GitHubConnectionState;
  layout?: "dialog" | "page";
  onClose: () => void;
  /** The project is saved, with any repository it creates ready. */
  onDone?: (p: Project) => void;
  save: (b: Record<string, unknown>) => Promise<Project>;
  archive: () => Promise<void>;
}) {
  const page = layout === "page";
  const [base, setBase] = useState(() => projectFields(project)),
    [name, setName] = useState(base.name),
    [instructions, setInstructions] = useState(base.instructions),
    [repos, setRepos] = useState(base.repos),
    [remote, setRemote] = useState(""),
    [definition, setDefinition] = useState(base.definition),
    [docs, setDocs] = useState(base.docs),
    [promote, setPromote] = useState(base.promote),
    [engine, setEngine] = useState(base.engine),
    [review, setReview] = useState(base.review),
    [autoMerge, setAutoMerge] = useState(base.autoMerge),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [saved, setSaved] = useState(false),
    [history, setHistory] = useState(""),
    [available, setAvailable] = useState<GitHubRepository[]>(),
    [availableError, setAvailableError] = useState("");
  // On a page, edits not yet saved; a dialog is saved or cancelled as a whole.
  const dirty =
    page &&
    JSON.stringify({
      name,
      instructions,
      repos,
      definition,
      docs,
      promote,
      engine,
      review,
      autoMerge,
    }) !== JSON.stringify(base);
  /** Shows the project as saved, discarding any edits. */
  function reset(p: Project) {
    const f = projectFields(p);
    setBase(f);
    setName(f.name);
    setInstructions(f.instructions);
    setRepos(f.repos);
    setDefinition(f.definition);
    setDocs(f.docs);
    setPromote(f.promote);
    setEngine(f.engine);
    setReview(f.review);
    setAutoMerge(f.autoMerge);
    setRemote("");
    setError("");
    setCreated(p);
    if (!p.repositoryCreation || p.repositoryCreation.status === "succeeded")
      setRepositoryMode("existing");
  }
  /** Saving finished: a dialog closes; a page shows what was saved. */
  function done(p: Project) {
    if (page) {
      reset(p);
      setSaved(true);
    }
    if (onDone) onDone(p);
    else onClose();
  }
  const [created, setCreated] = useState(project),
    [requestId] = useState(uuid),
    [repositoryMode, setRepositoryMode] = useState<"existing" | "new" | "none">(
      project?.repositoryCreation &&
        project.repositoryCreation.status !== "succeeded"
        ? "new"
        : "existing",
    ),
    [repositoryName, setRepositoryName] = useState(
      project?.repositoryCreation?.name || "",
    ),
    [repositoryNameEdited, setRepositoryNameEdited] = useState(
      !!project?.repositoryCreation,
    ),
    [repositoryDescription, setRepositoryDescription] = useState(
      project?.repositoryCreation?.description || "",
    ),
    [repositoryPrivate, setRepositoryPrivate] = useState(
      project?.repositoryCreation?.private ?? true,
    );
  const creation = created?.repositoryCreation;
  const provisioning = !!creation && creation.status !== "succeeded";
  const repositoryDetails = {
    name: repositoryNameEdited
      ? repositoryName
      : name.trim().replace(/[^A-Za-z0-9_.-]+/g, "-"),
    description: repositoryDescription,
    private: repositoryPrivate,
  };
  const waiting =
    creation?.status === "queued" || creation?.status === "running";
  // A page left open follows changes saved elsewhere, such as the agent
  // tuning the environment, until the owner starts editing.
  useEffect(() => {
    if (page && project && !dirty && !busy && !waiting) reset(project);
  }, [project?.updatedAt]);
  useEffect(() => {
    if (!created || !waiting) return;
    let current = true;
    const poll = async () => {
      try {
        const p = await api<Project>(
          `/projects/${created.id}/repository-creation`,
        );
        if (!current) return;
        setCreated(p);
        setError("");
        if (p.repositoryCreation?.status === "succeeded") done(p);
      } catch (e) {
        if (current) setError((e as Error).message);
      }
    };
    const timer = setInterval(() => void poll(), 750);
    void poll();
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [created?.id, waiting]);
  const workspace = !!project?.scope;
  const connected = github.status === "connected";
  // A new project starts from the account's repositories when GitHub is connected.
  const pickFirst = connected && !project && repositoryMode === "existing";
  // The connected account's repositories, reloaded whenever the server's
  // cached list changes.
  useEffect(() => {
    if (workspace || !connected) return;
    let current = true;
    api<GitHubRepository[]>("/github/repositories")
      .then((v) => {
        if (!current) return;
        setAvailable(v);
        setAvailableError("");
      })
      .catch((e) => current && setAvailableError(e.message));
    return () => {
      current = false;
    };
  }, [workspace, connected, github.repositoriesAt]);
  const listId = useId();
  // The highlighted row; -1 until the owner types or moves with the arrows.
  const [active, setActive] = useState(-1);
  const matches = useMemo(
    () => matchRepositories(available || [], remote),
    [available, remote],
  );
  useEffect(() => {
    if (active >= 0)
      document
        .getElementById(`${listId}-${active}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [active, listId]);
  const usedBy = (remote: string) =>
    projects
      .filter((p) => p.id !== project?.id && !p.scope)
      .filter((p) => p.sources.some((r) => r.remote === remote))
      .map((p) => p.name)
      .join(", ");
  function pick(r: { name: string; remote: string }) {
    setRepos([
      ...repos,
      { id: uuid(), name: r.name, profile: "git_source", remote: r.remote },
    ]);
    // A new project is named after its first repository unless already named.
    if (!project && !name.trim() && !repos.length)
      setName(r.name.split("/")[1]);
    setRemote("");
    setActive(-1);
    setError("");
  }
  // Rows stay in place: choosing an added repository removes it again.
  function toggle(r: GitHubRepository) {
    if (repos.some((x) => x.remote === r.remote))
      setRepos(repos.filter((x) => x.remote !== r.remote));
    else pick(r);
  }
  function addRepo() {
    let url = remote.trim().replace(/\.git$/, "");
    if (!url.startsWith("https://github.com/"))
      url = "https://github.com/" + url;
    const repo = url.replace("https://github.com/", "");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      setError("Use a GitHub URL or owner/repository.");
      return;
    }
    pick({ name: repo, remote: url });
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (provisioning && created) {
        setCreated(
          await api<Project>(
            `/projects/${created.id}/repository-creation/retry`,
            "POST",
            {
              ...(creation.step === "pending" && {
                repository: repositoryDetails,
              }),
            },
          ),
        );
        return;
      }
      const payload = project?.scope
        ? { name, instructions, documents: docs }
        : {
            name,
            instructions,
            sources:
              repositoryMode === "none" || repositoryMode === "new"
                ? []
                : repos,
            ...(!project && { requestId }),
            ...(!project &&
              repositoryMode === "new" && { newRepository: repositoryDetails }),
            definition: JSON.parse(definition),
            documents: docs,
            allowContainerEngine: engine,
            // Only what the owner changed here, so a stale form never
            // reverts a delivery setting saved elsewhere since it loaded.
            ...(review !== base.review && { reviewBeforeMerge: review }),
            ...(autoMerge !== base.autoMerge && { autoMerge }),
            data: { promoteOnMerge: promote },
          };
      const saved =
        created && !project
          ? await api<Project>(`/projects/${created.id}`, "PATCH", payload)
          : await save(payload);
      setCreated(saved);
      if (
        !saved.repositoryCreation ||
        saved.repositoryCreation.status === "succeeded"
      )
        done(saved);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const form = (
    <form onSubmit={submit}>
      <fieldset disabled={busy || waiting} className="project-setup-fields">
        <label>
          Name
          <input
            autoFocus={!page}
            value={name}
            disabled={provisioning}
            onChange={(e) => setName(e.target.value)}
            required
          />
        </label>
        {workspace ? (
          <p className="hint">
            Workspace sessions have no repository. Their agent reads every
            project and acts through the same controls you use.
          </p>
        ) : (
          <>
            {!project && (
              <label>
                Repository
                <select
                  aria-label="Repository source"
                  value={repositoryMode}
                  disabled={provisioning}
                  onChange={(e) =>
                    setRepositoryMode(e.target.value as typeof repositoryMode)
                  }
                >
                  <option value="existing">Use existing repository</option>
                  <option value="new" disabled={!!created}>
                    Create new repository
                  </option>
                  <option value="none">Continue without a repository</option>
                </select>
              </label>
            )}
            {repositoryMode === "new" && (
              <div>
                <p className="hint">
                  {connected
                    ? `Create under your GitHub account ${creation?.owner || github.login}.`
                    : "Connect GitHub in Settings before creating a repository."}
                </p>
                <label>
                  Repository name
                  <input
                    required
                    maxLength={100}
                    pattern="[A-Za-z0-9_.\-]+"
                    value={repositoryDetails.name}
                    disabled={!!creation && creation.step !== "pending"}
                    onChange={(e) => {
                      setRepositoryName(e.target.value);
                      setRepositoryNameEdited(true);
                    }}
                  />
                </label>
                <label>
                  Repository description (optional)
                  <input
                    maxLength={350}
                    value={repositoryDescription}
                    disabled={!!creation && creation.step !== "pending"}
                    onChange={(e) => setRepositoryDescription(e.target.value)}
                  />
                </label>
                <label>
                  Visibility
                  <select
                    aria-label="Visibility"
                    value={repositoryPrivate ? "private" : "public"}
                    disabled={!!creation && creation.step !== "pending"}
                    onChange={(e) =>
                      setRepositoryPrivate(e.target.value === "private")
                    }
                  >
                    <option value="private">Private</option>
                    <option value="public">Public</option>
                  </select>
                </label>
                <p className="hint">
                  {creation?.owner || github.login || "Your account"}/
                  {repositoryDetails.name || "repository-name"} · Includes a
                  README and a main branch.
                </p>
              </div>
            )}
            {repositoryMode === "existing" && (
              <>
                <label>Repositories</label>
                {repos.map((r) => (
                  <div className="repository" key={r.id}>
                    <span>{r.name}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${r.name}`}
                      onClick={() =>
                        setRepos(repos.filter((x) => x.id !== r.id))
                      }
                    >
                      <Icon icon={X} />
                    </button>
                  </div>
                ))}
                <div className="inline">
                  <input
                    aria-label="GitHub repository"
                    data-dialog-autofocus={pickFirst || undefined}
                    // While it holds a search, Escape clears it instead of closing.
                    data-escape-clears={remote ? "" : undefined}
                    placeholder={
                      connected
                        ? "Search your repositories, owner/repository or URL"
                        : "owner/repository or GitHub URL"
                    }
                    {...(connected && {
                      role: "combobox",
                      "aria-expanded": true,
                      "aria-controls": listId,
                      "aria-autocomplete": "list" as const,
                      "aria-activedescendant":
                        active >= 0 && matches[active]
                          ? `${listId}-${active}`
                          : undefined,
                    })}
                    value={remote}
                    onChange={(e) => {
                      setRemote(e.target.value);
                      setActive(e.target.value.trim() ? 0 : -1);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        if (!matches.length) return;
                        e.preventDefault();
                        setActive((i) =>
                          e.key === "ArrowDown"
                            ? Math.min(i + 1, matches.length - 1)
                            : Math.max(i - 1, 0),
                        );
                      } else if (e.key === "Escape" && remote) {
                        e.preventDefault();
                        setRemote("");
                        setActive(-1);
                      } else if (e.key === "Enter") {
                        if (active >= 0 && matches[active]) {
                          e.preventDefault();
                          toggle(matches[active]);
                        } else if (remote.trim()) {
                          e.preventDefault();
                          addRepo();
                        }
                      }
                    }}
                  />
                  <button type="button" onClick={addRepo}>
                    Add
                  </button>
                </div>
                {connected ? (
                  <>
                    <ul
                      id={listId}
                      role="listbox"
                      aria-multiselectable
                      className="repository-picker"
                      aria-label={`Repositories for ${github.login}`}
                      aria-busy={!available && !availableError}
                    >
                      {matches.map((r, i) => {
                        const used = usedBy(r.remote),
                          added = repos.some((x) => x.remote === r.remote);
                        return (
                          <li
                            key={r.remote}
                            id={`${listId}-${i}`}
                            role="option"
                            aria-selected={added}
                            className={i === active ? "active" : undefined}
                            onMouseMove={() => i !== active && setActive(i)}
                            // Keep focus in the search while clicking a row.
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => toggle(r)}
                          >
                            <span>
                              <strong>{r.name}</strong>
                              {r.private && <em>Private</em>}
                              {r.description && <small>{r.description}</small>}
                            </span>
                            {added ? (
                              <Icon icon={Check} />
                            ) : (
                              used && <small>In {used}</small>
                            )}
                          </li>
                        );
                      })}
                      {!matches.length && (
                        <li
                          className="repository-picker-note"
                          role="presentation"
                        >
                          {availableError ||
                            (!available
                              ? `Loading repositories for ${github.login}…`
                              : remote.trim()
                                ? "No matching repository. Press Enter to add it as owner/repository or a URL."
                                : `${github.login} has no repositories yet.`)}
                        </li>
                      )}
                    </ul>
                  </>
                ) : (
                  <p className="hint">
                    Connect GitHub in Settings to pick from your repositories.
                  </p>
                )}
              </>
            )}
          </>
        )}
        <fieldset disabled={provisioning} className="project-setup-fields">
          <details open={workspace}>
            <summary>Instructions and documents</summary>
            <label>
              {workspace ? "Workspace instructions" : "Project instructions"}
              <SnippetTextarea
                rows={5}
                value={instructions}
                onChange={setInstructions}
              />
            </label>
            {docs.map((d) => (
              <div className="document-edit" key={d.id}>
                <input
                  aria-label="Document name"
                  value={d.name}
                  onChange={(e) =>
                    setDocs(
                      docs.map((x) =>
                        x.id === d.id
                          ? {
                              ...x,
                              name: e.target.value,
                              version: x.version + 1,
                            }
                          : x,
                      ),
                    )
                  }
                />
                <textarea
                  aria-label={d.name + " content"}
                  rows={4}
                  value={d.content}
                  onChange={(e) =>
                    setDocs(
                      docs.map((x) =>
                        x.id === d.id
                          ? {
                              ...x,
                              content: e.target.value,
                              version: x.version + 1,
                            }
                          : x,
                      ),
                    )
                  }
                />
                {project && (
                  <button
                    type="button"
                    onClick={() =>
                      void api(
                        `/projects/${project.id}/documents/${d.id}/revisions`,
                      )
                        .then((v) => setHistory(JSON.stringify(v, null, 2)))
                        .catch((e) => setError(e.message))
                    }
                  >
                    Document history
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDocs(docs.filter((x) => x.id !== d.id))}
                >
                  Remove document
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={() =>
                setDocs([
                  ...docs,
                  {
                    id: uuid(),
                    name: "Project notes",
                    content: "",
                    version: 1,
                  },
                ])
              }
            >
              <Icon icon={Plus} /> Add document
            </button>
            {history && (
              <div className="document-history">
                <button type="button" onClick={() => setHistory("")}>
                  Hide document history
                </button>
                <pre>{history}</pre>
              </div>
            )}
          </details>
          {!workspace && (
            <>
              <details>
                <summary>Environment definition</summary>
                <p className="hint">
                  Setup is inferred from the repository when commands are empty,
                  and the project’s first Build turn tunes it. Changes apply to
                  new sessions. Services and data volumes are isolated per
                  session.
                </p>
                {project && (
                  <div className="inline tuning">
                    <span>
                      {!project.tuned
                        ? "Not tuned yet: the next Build turn tunes it."
                        : `${project.tuned.by === "agent" ? "Tuned by the agent" : "Edited by you"} ${new Date(project.tuned.at).toLocaleString()}${project.tuned.revision ? ` at ${project.tuned.revision.slice(0, 7)}` : ""}. ${
                            project.tuned.validation?.status === "passed"
                              ? "Setup, start and the test command passed."
                              : project.tuned.validation?.status === "flagged"
                                ? ""
                                : "Not validated yet."
                          }`}
                    </span>
                    {project.tuned?.validation?.status === "flagged" && (
                      <span className="hint warning">
                        Flagged
                        {project.tuned.validation.exitCode !== undefined &&
                          `: the test command exits with ${project.tuned.validation.exitCode}`}
                        . {project.tuned.validation.reason} The next Build turn
                        tries to fix it.
                      </span>
                    )}
                    {project.tuned && (
                      <button
                        type="button"
                        title="Let the next Build turn tune this definition again"
                        onClick={() =>
                          void api(
                            `/projects/${project.id}/retune`,
                            "POST",
                          ).catch((e) => setError(e.message))
                        }
                      >
                        Re-tune environment
                      </button>
                    )}
                  </div>
                )}
                <label>
                  Versioned environment configuration
                  <textarea
                    className="code-input"
                    rows={16}
                    value={definition}
                    onChange={(e) => setDefinition(e.target.value)}
                  />
                </label>
                <div className="inline">
                  <button
                    type="button"
                    onClick={() =>
                      setDefinition(
                        JSON.stringify(
                          {
                            ...defaultDefinition(),
                            services: [
                              {
                                name: "db",
                                image: "postgres:17-alpine",
                                port: 5432,
                                user: "postgres",
                                environment: {
                                  POSTGRES_USER: "workbench",
                                  POSTGRES_PASSWORD: "development",
                                  POSTGRES_DB: "app",
                                },
                                volume: "postgres",
                                mount: "/var/lib/postgresql/data",
                                health: [
                                  "pg_isready -h 127.0.0.1 -U workbench -d app",
                                ],
                              },
                            ],
                            variables: {
                              DATABASE_URL:
                                "postgres://workbench:development@db:5432/app",
                            },
                          },
                          null,
                          2,
                        ),
                      )
                    }
                  >
                    Use PostgreSQL example
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setDefinition(
                        JSON.stringify(
                          {
                            ...defaultDefinition(),
                            services: [
                              {
                                name: "cache",
                                image: "redis:8-alpine",
                                port: 6379,
                                user: "redis",
                                environment: {},
                                volume: "redis",
                                mount: "/data/store",
                                health: ["redis-cli ping"],
                              },
                            ],
                            variables: { REDIS_URL: "redis://cache:6379" },
                          },
                          null,
                          2,
                        ),
                      )
                    }
                  >
                    Use Redis example
                  </button>
                </div>
              </details>
              <details>
                <summary>Delivery</summary>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={review}
                    onChange={(e) => setReview(e.target.checked)}
                  />
                  Review before merging to main
                </label>
                <p className="hint">
                  Merge to main runs an independent review, and repairs its
                  findings, before pushing. Without it, the merge integrates and
                  pushes directly.
                </p>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={autoMerge}
                    onChange={(e) => setAutoMerge(e.target.checked)}
                  />
                  Merge to main automatically
                </label>
                <p className="hint">
                  After a Build turn you asked for succeeds, the session
                  requests Merge to main for all its work, as if you pressed it.
                  Automations and Workspace turns still wait for you.
                </p>
              </details>
              <details>
                <summary>Data and container engine</summary>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={promote}
                    onChange={(e) => setPromote(e.target.checked)}
                  />
                  Update project data when a session merges to main
                </label>
                <p className="hint">
                  New sessions start from the project data. Without this, it
                  changes only when you choose Save as project data in a
                  session.
                </p>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={engine}
                    onChange={(e) => setEngine(e.target.checked)}
                  />
                  Allow a container engine in sessions
                </label>
                <p className="hint warning">
                  An environment with <code>"engine": true</code> gets its own
                  Docker engine, so the application can run containers as it
                  would locally. Locally that engine is a privileged container:
                  code in the session effectively gets access to this computer.
                  Allow it only for projects you trust.
                </p>
              </details>
            </>
          )}
        </fieldset>
      </fieldset>
      {creation && creation.status !== "succeeded" && (
        <div role={creation.status === "failed" ? "alert" : "status"}>
          <p>
            {creation.status === "failed"
              ? creation.error
              : creation.step === "initializing"
                ? "Preparing the main branch…"
                : "Creating GitHub repository…"}
          </p>
          {(creation.repository || creation.step === "creating") && (
            <p>
              <a
                href={
                  creation.repository?.remote ||
                  `https://github.com/${creation.owner}/${creation.name}`
                }
                target="_blank"
                rel="noreferrer"
              >
                Open repository on GitHub
              </a>
            </p>
          )}
          {creation.status === "failed" && creation.step === "creating" && (
            <button
              type="button"
              disabled={busy || !connected}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  setCreated(
                    await api<Project>(
                      `/projects/${created!.id}/repository-creation/retry`,
                      "POST",
                      { useExisting: true },
                    ),
                  );
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Use this repository
            </button>
          )}
          {creation.status === "failed" && (
            <>
              {(creation.repository || creation.step === "creating") && (
                <p className="hint">
                  Choosing another repository keeps any repository already
                  created on GitHub.
                </p>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError("");
                  try {
                    setCreated(
                      await api<Project>(
                        `/projects/${created!.id}/repository-creation/cancel`,
                        "POST",
                      ),
                    );
                    setRepositoryMode("existing");
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Choose another repository
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        {project && !workspace && (
          <button
            type="button"
            className="archive-project"
            disabled={busy}
            title="Hide this project and its sessions. Restore it from the overview."
            onClick={async () => {
              setError("");
              setBusy(true);
              try {
                await archive();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <Icon icon={Archive} /> Archive project
          </button>
        )}
        {page ? (
          <>
            <span className="save-state" role="status">
              {dirty ? "Unsaved changes" : saved ? "Saved" : ""}
            </span>
            <button
              type="button"
              disabled={!dirty || busy}
              onClick={() => {
                if (!project) return;
                reset(project);
                setSaved(false);
              }}
            >
              Discard changes
            </button>
          </>
        ) : (
          <button type="button" onClick={onClose}>
            Cancel
          </button>
        )}
        <button
          className="primary"
          disabled={
            busy ||
            waiting ||
            (page && !dirty && !provisioning) ||
            (repositoryMode === "new" &&
              (!connected || creation?.step === "creating"))
          }
        >
          {waiting
            ? "Creating repository…"
            : busy
              ? "Saving…"
              : provisioning
                ? "Retry repository setup"
                : !project && repositoryMode === "new"
                  ? "Create project and repository"
                  : "Save project"}
        </button>
      </div>
    </form>
  );
  return page ? (
    <div className="project-settings">{form}</div>
  ) : (
    <Modal
      title={project ? "Project setup" : "Create a project"}
      onClose={onClose}
    >
      {form}
    </Modal>
  );
}
/** Settings, grouped so each category shows only what belongs together. */
const settingsCategories = [
  { id: "accounts", name: "Accounts" },
  { id: "agents", name: "Agents" },
  { id: "automations", name: "Automations" },
  { id: "snippets", name: "Snippets" },
  { id: "notifications", name: "Notifications" },
  { id: "appearance", name: "Appearance" },
  { id: "system", name: "System" },
] as const;
type SettingsCategory = (typeof settingsCategories)[number]["id"];
/**
 * On a phone a swipe right anywhere in Settings goes back, following the
 * finger: a category page, header and all, slides off the list of categories
 * beneath, which comes in from a little to the left and brightens as it
 * does, and the list slides off the dimmed page. Runs before paint, so a
 * finished swipe's page stays where the finger left it until the next one
 * replaces it.
 */
function useSettingsSwipe(
  form: RefObject<HTMLFormElement | null>,
  category: SettingsCategory | undefined,
  setCategory: (category: SettingsCategory | undefined) => void,
  onClose: () => void,
) {
  // The page refreshing mid-swipe gives a new close, which mustn't restart it.
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const node = form.current,
      dialog = node?.closest("dialog"),
      panel = node?.querySelector<HTMLElement>(".settings-panel");
    if (!node || !dialog || !panel) return;
    // What slides: the category over the list, or Settings over the page.
    const page = category ? panel : dialog;
    // What a category uncovers: Settings' header and its list, shaded.
    const beneath = category
      ? [
          dialog.querySelector<HTMLElement>(":scope > header"),
          node.querySelector<HTMLElement>(".settings-nav"),
        ].filter((el): el is HTMLElement => !!el)
      : [];
    const shade = category
      ? node.querySelector<HTMLElement>(".settings-dim")
      : null;
    const moving = [page, ...beneath, ...(shade ? [shade] : [])];
    const width = () => page.getBoundingClientRect().width;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timer);
      node.classList.remove("swiping-back");
      for (const el of moving) {
        el.style.transform = "";
        el.style.opacity = "";
        el.style.transition = "";
      }
    };
    /** The page x from where it rests, which is part of the way back. */
    const slide = (x: number) => {
      page.style.transform = x ? `translateX(${x}px)` : "";
      if (!category) return;
      const left = 1 - x / width();
      for (const el of beneath)
        el.style.transform = left
          ? `translateX(${-0.3 * left * width()}px)`
          : "";
      if (shade) shade.style.opacity = String(left);
    };
    const swipe = swipeTracker({
      side: () => (narrowScreen.matches ? 1 : undefined),
      width,
      follow: (dx) => {
        clearTimeout(timer);
        if (category) node.classList.add("swiping-back");
        for (const el of moving) el.style.transition = "none";
        slide(Math.max(0, dx));
      },
      release: (done) => {
        const finish = () =>
          done
            ? category
              ? setCategory(undefined)
              : close.current()
            : settle();
        if (reducedMotion()) return finish();
        for (const el of moving)
          el.style.transition = "transform 0.2s ease, opacity 0.2s ease";
        slide(done ? width() : 0);
        timer = setTimeout(finish, 200);
      },
    });
    dialog.addEventListener("touchstart", swipe.start, { passive: true });
    dialog.addEventListener("touchmove", swipe.move, { passive: false });
    dialog.addEventListener("touchend", swipe.end);
    dialog.addEventListener("touchcancel", swipe.cancel);
    return () => {
      settle();
      dialog.removeEventListener("touchstart", swipe.start);
      dialog.removeEventListener("touchmove", swipe.move);
      dialog.removeEventListener("touchend", swipe.end);
      dialog.removeEventListener("touchcancel", swipe.cancel);
    };
  }, [form, category, setCategory]);
}
function SettingsDialog({
  state,
  accessFocus,
  onClose,
  action,
}: {
  state: State;
  /** Opens on Accounts, at this access to sign. */
  accessFocus?: Extract<ApprovalPlace, { kind: "access" }>;
  onClose: () => void;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const fixUpdates = state.automations?.find(
    (a) => a.builtIn === "fix-failed-updates",
  );
  const [settings, setSettings] = useState(state.settings),
    [fixing, setFixing] = useState(fixUpdates?.enabled !== false),
    [githubPending, setGithubPending] = useState<
      "connect" | "cancel" | "disconnect"
    >(),
    [githubError, setGithubError] = useState(""),
    // A phone starts on the list of categories; a wider screen on the first.
    [category, setCategory] = useState<SettingsCategory | undefined>(() =>
      accessFocus || !narrowScreen.matches ? "accounts" : undefined,
    );
  const form = useRef<HTMLFormElement>(null);
  useSettingsSwipe(form, category, setCategory, onClose);
  const tabsId = useId();
  const githubInProgress = [
    "connecting",
    "awaiting_authorization",
    "verifying",
  ].includes(state.github.status);
  const githubProgress =
    githubPending === "disconnect"
      ? "Disconnecting GitHub…"
      : githubPending === "cancel"
        ? "Cancelling connection…"
        : state.github.status === "connected"
          ? state.github.missingScopes?.includes("workflow")
            ? `Connected as ${state.github.login}. Reconnect GitHub (Disconnect, then Connect) to allow pushing changes to workflow files under .github/workflows/.`
            : `Connected as ${state.github.login}`
          : state.github.status === "verifying"
            ? "Verifying GitHub connection…"
            : state.github.status === "awaiting_authorization"
              ? "Waiting for authorization on GitHub…"
              : state.github.status === "connecting" || githubPending
                ? "Requesting authorization code…"
                : state.github.message ||
                  "Connect to clone private repositories and deliver requested pull requests.";
  return (
    <Modal
      title="Settings"
      onClose={onClose}
      // A phone's Back goes from a category to the list before closing.
      onBack={() => {
        if (!narrowScreen.matches || !category) return false;
        setCategory(undefined);
        return true;
      }}
      className="settings-dialog"
      focusField={false}
    >
      <form
        ref={form}
        className={`settings-form ${category ? "showing-category" : ""}`}
        onSubmit={(e) => {
          e.preventDefault();
          void action(async () => {
            await api("/settings", "PATCH", {
              providers: settings.providers,
              review: settings.review,
              automation: settings.automation,
              defaultProvider: settings.defaultProvider,
              capacity: settings.capacity,
              automationsPaused: !!settings.automationsPaused,
            });
            // The switch edits the built-in automation that does it.
            if (fixUpdates && fixUpdates.enabled !== fixing)
              await api(`/automations/${fixUpdates.id}`, "PATCH", {
                enabled: fixing,
              });
            onClose();
          });
        }}
      >
        <nav
          className="settings-nav"
          role="tablist"
          aria-label="Settings categories"
          aria-orientation="vertical"
          onKeyDown={(event) => {
            const at = settingsCategories.findIndex((c) => c.id === category);
            const n = settingsCategories.length;
            const next =
              event.key === "ArrowDown"
                ? (at + 1) % n
                : event.key === "ArrowUp"
                  ? (at - 1 + n) % n
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? n - 1
                      : -1;
            if (next < 0) return;
            event.preventDefault();
            const id = settingsCategories[next].id;
            setCategory(id);
            document.getElementById(`${tabsId}-${id}`)?.focus();
          }}
        >
          {settingsCategories.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              id={`${tabsId}-${c.id}`}
              aria-selected={category === c.id}
              aria-controls={`${tabsId}-panel`}
              tabIndex={
                category === c.id || (!category && c === settingsCategories[0])
                  ? 0
                  : -1
              }
              onClick={() => setCategory(c.id)}
            >
              {c.name}
            </button>
          ))}
        </nav>
        <div className="settings-dim" aria-hidden="true" />
        <div
          className="settings-panel"
          role="tabpanel"
          id={`${tabsId}-panel`}
          aria-labelledby={category && `${tabsId}-${category}`}
        >
          {/* A phone shows one category at a time as a page of its own, whose
              header goes with it when it slides back to the list. */}
          <header className="settings-page-header">
            <button
              type="button"
              className="settings-back"
              onClick={() => setCategory(undefined)}
            >
              <Icon icon={ChevronLeft} /> Settings
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Close dialog"
              onClick={onClose}
            >
              <Icon icon={X} />
            </button>
          </header>
          {/* Every category stays mounted, so edits survive a look at another. */}
          <div hidden={category !== "accounts"}>
            <SubscriptionSettings state={state} action={action} />
            <section className="settings-section github-settings">
              <h3>GitHub</h3>
              <p
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className={
                  state.github.status === "error" && !githubPending
                    ? "error-text"
                    : undefined
                }
              >
                {githubProgress}
              </p>
              {state.github.status === "awaiting_authorization" && (
                <div className="github-authorization">
                  <label>
                    Authorization code
                    <input
                      className="github-code"
                      aria-label="GitHub authorization code"
                      value={state.github.userCode || ""}
                      readOnly
                      spellCheck={false}
                      autoComplete="off"
                      onFocus={(e) => e.currentTarget.select()}
                      onClick={(e) => e.currentTarget.select()}
                    />
                  </label>
                  <a
                    href="https://github.com/login/device"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Authorize on GitHub <Icon icon={ArrowUpRight} />
                  </a>
                </div>
              )}
              <button
                type="button"
                disabled={!!githubPending}
                onClick={() => {
                  setGithubPending(
                    state.github.status === "connected"
                      ? "disconnect"
                      : githubInProgress
                        ? "cancel"
                        : "connect",
                  );
                  setGithubError("");
                  void action(async () => {
                    try {
                      await api(
                        "/github/connect",
                        state.github.status === "connected" || githubInProgress
                          ? "DELETE"
                          : "POST",
                      );
                    } catch (error) {
                      setGithubError((error as Error).message);
                      throw error;
                    }
                  }).finally(() => setGithubPending(undefined));
                }}
              >
                {githubPending
                  ? "Please wait…"
                  : state.github.status === "connected"
                    ? "Disconnect GitHub"
                    : githubInProgress
                      ? "Cancel connection"
                      : "Connect GitHub"}
              </button>
              {githubError && (
                <p role="alert" className="error-text">
                  {githubError}
                </p>
              )}
            </section>
            <ConnectionSettings projects={state.projects} />
            <AccessSettings projects={state.projects} focus={accessFocus} />
            <PasskeySettings />
          </div>
          <div hidden={category !== "agents"}>
            <div className="settings-section">
              <h3>Models</h3>
              <p className="hint">
                Choose from the models available to your subscriptions.
              </p>
              <label>
                New sessions start with
                <Select
                  value={settings.defaultProvider}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      defaultProvider: e.target.value as Model["harness"],
                    })
                  }
                >
                  {harnessIds.map((id) => (
                    <option key={id} value={id}>
                      {harnessInfo[id].name} default
                    </option>
                  ))}
                </Select>
              </label>
              {harnessIds.map((provider) => (
                <section key={provider} className="settings-group">
                  <h4>{harnessInfo[provider].name} default</h4>
                  <ModelFields
                    fixedProvider
                    catalogs={state.harnesses}
                    value={settings.providers[provider]}
                    onChange={(m) =>
                      setSettings({
                        ...settings,
                        providers: { ...settings.providers, [provider]: m },
                      })
                    }
                  />
                </section>
              ))}
              <section className="settings-group">
                <h4>Independent review</h4>
                <p className="hint">
                  New sessions start with this review model. Existing sessions
                  keep their selection.
                </p>
                <ModelFields
                  catalogs={state.harnesses}
                  value={settings.review}
                  onChange={(m) => setSettings({ ...settings, review: m })}
                />
              </section>
              <label className="capacity">
                Concurrent agent turns
                <input
                  type="number"
                  min={1}
                  max={16}
                  value={settings.capacity}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      capacity: Number(e.target.value),
                    })
                  }
                />
              </label>
            </div>
          </div>
          <div hidden={category !== "automations"}>
            <div className="settings-section">
              <h3>Automations</h3>
              <p className="hint">
                Automations start work by themselves; each project lists its own
                under Operations. The Workspace's, under its Operations, run on
                a schedule and maintain your projects.
              </p>
              <section
                className="settings-group"
                aria-label="Default automation model"
              >
                <h4>Default automation model</h4>
                <p className="hint">
                  Automations without an override use this model. Existing
                  sessions keep their selection.
                </p>
                <ModelFields
                  catalogs={state.harnesses}
                  defaults={settings.providers}
                  value={settings.automation}
                  onChange={(automation) =>
                    setSettings({ ...settings, automation })
                  }
                />
              </section>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={fixing}
                  onChange={(e) => setFixing(e.target.checked)}
                />
                Start a session to fix a failed workbench update
              </label>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={!!settings.automationsPaused}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      automationsPaused: e.target.checked,
                    })
                  }
                />
                Pause automations (runs in progress continue)
              </label>
            </div>
          </div>
          <div hidden={category !== "snippets"}>
            <SnippetSettings />
          </div>
          <div hidden={category !== "notifications"}>
            <NotificationSettings />
          </div>
          <div hidden={category !== "appearance"}>
            <AppearanceSettings />
          </div>
          <div hidden={category !== "system"}>
            <SystemSettings state={state} />
          </div>
          {/* Only these fields wait for Save; everything else saves at once. */}
          {(category === "agents" || category === "automations") && (
            <div className="dialog-actions">
              <button type="button" onClick={onClose}>
                Cancel
              </button>
              <button className="primary">Save settings</button>
            </div>
          )}
        </div>
      </form>
    </Modal>
  );
}
/**
 * Signs in to the subscriptions agents run on. The worker
 * runs each harness's own sign-in and keeps the login; this shows only the
 * page to open and the code to enter or paste back.
 */
function SubscriptionSettings({
  state,
  action,
}: {
  state: State;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  return (
    <section className="settings-section subscription-settings">
      <h3>Subscriptions</h3>
      <p>
        Agents run on your {namesList(subscriptionOrder)} subscriptions. The
        login stays with the agent worker.
      </p>
      {subscriptionOrder.map((harness) => (
        <SubscriptionLogin
          key={harness}
          harness={harness}
          state={state}
          action={action}
        />
      ))}
    </section>
  );
}
function SubscriptionLogin({
  harness,
  state,
  action,
}: {
  harness: Model["harness"];
  state: State;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const [code, setCode] = useState(""),
    [pending, setPending] = useState(false);
  const login = state.logins?.find((l) => l.harness === harness);
  const name = harnessInfo[harness].name;
  const active =
    !!login &&
    ["starting", "awaiting_user", "verifying"].includes(login.status);
  const offline = state.worker.status === "offline";
  const signedIn =
    login?.status === "succeeded" || !!state.worker.subscriptions?.[harness];
  const status =
    login?.status === "starting"
      ? "Starting sign-in…"
      : login?.status === "awaiting_user"
        ? login.needsCode
          ? `Sign in on ${name}'s page, then paste the code it shows you.`
          : "Open the sign-in page and enter this one-time code."
        : login?.status === "verifying"
          ? "Checking the code…"
          : offline
            ? "The agent worker is offline."
            : login?.status === "failed"
              ? login.message || "Sign-in failed."
              : signedIn
                ? "Signed in."
                : "Not signed in.";
  const run = (fn: () => Promise<unknown>) => {
    setPending(true);
    void action(fn).finally(() => setPending(false));
  };
  const submit = () =>
    run(async () => {
      await api(`/subscriptions/${harness}/login/code`, "POST", {
        code: code.trim(),
      });
      setCode("");
    });
  return (
    <div className="subscription-login">
      <div className="subscription-row">
        <strong>{name}</strong>
        <span
          aria-live="polite"
          className={
            login?.status === "failed" && !offline
              ? "error-text"
              : signedIn && !active
                ? "signed-in"
                : ""
          }
        >
          {status}
        </span>
        <button
          type="button"
          disabled={pending || (offline && !active)}
          onClick={() =>
            run(() =>
              api(
                `/subscriptions/${harness}/login`,
                active ? "DELETE" : "POST",
              ),
            )
          }
        >
          {active
            ? "Cancel"
            : signedIn
              ? "Sign in again"
              : `Sign in to ${name}`}
        </button>
      </div>
      {login?.status === "awaiting_user" && login.url && (
        <div className="github-authorization">
          {login.userCode && (
            <label>
              One-time code
              <input
                className="github-code"
                aria-label={`${name} one-time code`}
                value={login.userCode}
                readOnly
                spellCheck={false}
                autoComplete="off"
                onFocus={(e) => e.currentTarget.select()}
                onClick={(e) => e.currentTarget.select()}
              />
            </label>
          )}
          <a href={login.url} target="_blank" rel="noreferrer">
            Open {name} sign-in <Icon icon={ArrowUpRight} />
          </a>
        </div>
      )}
      {login?.status === "awaiting_user" && login.needsCode && (
        <div className="subscription-code">
          <label>
            Code from the sign-in page
            <input
              aria-label={`${name} sign-in code`}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => {
                // Enter here submits the code, not the settings form.
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (code.trim()) submit();
                }
              }}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button
            type="button"
            className="primary"
            disabled={pending || !code.trim()}
            onClick={submit}
          >
            Submit code
          </button>
        </div>
      )}
    </div>
  );
}
/** Runs the installation's updater now rather than at its next scheduled check. */
function HostUpdateButton({ host }: { host: NonNullable<State["host"]> }) {
  const [pressing, setPressing] = useState(false),
    [error, setError] = useState("");
  return (
    <div className="host-update-action">
      <button
        disabled={pressing || host.paused || host.requested}
        onClick={async () => {
          setPressing(true);
          setError("");
          try {
            await api("/host/update", "POST");
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setPressing(false);
          }
        }}
      >
        {host.requested ? "Update requested" : "Update now"}
      </button>
      {host.paused ? (
        <span className="hint">Updates are paused on this installation.</span>
      ) : (
        <span className="hint">
          Tests main, waits for running agent turns, then restarts.
        </span>
      )}
      {error && <span className="error-text">{error}</span>}
    </div>
  );
}
/** Subscriptions in a stable order the owner can scan: by name. */
const subscriptionOrder: HarnessId[] = [...harnessIds].sort((a, b) =>
  harnessInfo[a].name.localeCompare(harnessInfo[b].name),
);
/** "A and B", or "A, B and C". */
const namesList = (ids: HarnessId[]) => {
  const names = ids.map((id) => harnessInfo[id].name);
  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
    : names.join("");
};
/** What keeps this installation running and current, at a glance. */
function SystemSettings({ state }: { state: State }) {
  const versions = subscriptionOrder
    .map((h) => {
      const catalog = state.harnesses.find((c) => c.harness === h);
      return catalog && `${harnessInfo[h].product} ${catalog.version}`;
    })
    .filter(Boolean)
    .join(", ");
  const image = state.worker.agentImage;
  const when = (at: string) => new Date(at).toLocaleString();
  return (
    <section className="settings-section system-settings">
      <h3>System</h3>
      <dl>
        <dt>Agent worker</dt>
        <dd>
          {state.worker.status === "offline"
            ? "Offline"
            : state.worker.status === "ready"
              ? "Online"
              : state.worker.status[0].toUpperCase() +
                state.worker.status.slice(1)}
        </dd>
        <dt>Agent harnesses</dt>
        <dd>
          {versions || "Not reported yet"}
          {image?.error ? (
            <span className="error-text">
              {" "}
              Update check failed {when(image.checkedAt)}: {image.error}
            </span>
          ) : (
            image && (
              <span className="hint">
                {" "}
                Checked for updates {when(image.checkedAt)}.
              </span>
            )
          )}
        </dd>
        {(state.hostUpdate || state.host) && (
          <>
            <dt>Workbench</dt>
            <dd>
              {state.host?.revision && (
                <div>Running {state.host.revision.slice(0, 7)}.</div>
              )}
              {state.hostUpdate && (
                <div role="status">
                  {state.hostUpdate.message}{" "}
                  <span className="hint">{when(state.hostUpdate.at)}</span>
                </div>
              )}
              {state.host && <HostUpdateButton host={state.host} />}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}
/** Saved in this browser immediately, like Appearance. */
function NotificationSettings() {
  const status = useTurnNotifications();
  return (
    <section className="settings-section notification-settings">
      <h3>Notifications</h3>
      <p className="hint">
        Notifies you in this browser when an agent turn ends while you are not
        looking at its session.
      </p>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={status === "on"}
          disabled={status === "unsupported" || status === "blocked"}
          onChange={(e) => void setTurnNotifications(e.target.checked)}
        />
        Notify when a turn finishes, asks a question or stops
      </label>
      {status === "blocked" && (
        <p className="hint warning">
          This browser blocks notifications for this site. Allow them in the
          browser's site settings, then turn this on.
        </p>
      )}
      {status === "unsupported" && (
        <p className="hint">
          This browser cannot show notifications here. They need HTTPS or
          localhost.
        </p>
      )}
      <PushSettings />
    </section>
  );
}
/** Push notifications for the same turns, even with no workspace tab open. */
function PushSettings() {
  const status = usePush(),
    [push, setPushState] = useState<{
      publicKey: string;
      devices: PushDevice[];
    }>(),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [tested, setTested] = useState<Record<string, string>>({});
  const reload = () =>
    api<{ publicKey: string; devices: PushDevice[] }>("/push").then((next) => {
      const own = pushDevice();
      if (own && !next.devices.some((d) => d.id === own)) forgetPushDevice();
      setPushState(next);
    });
  useEffect(() => {
    void reload().catch((e: Error) => setError(e.message));
  }, [status]);
  const run = (fn: () => Promise<unknown>) => {
    setPending(true);
    setError("");
    void fn()
      .then(reload)
      .catch((e: Error) => setError(e.message))
      .finally(() => setPending(false));
  };
  const own = pushDevice();
  return (
    <div className="push-settings">
      <label className="checkbox">
        <input
          type="checkbox"
          checked={status === "on"}
          disabled={
            pending ||
            !push ||
            status === "unsupported" ||
            status === "install" ||
            status === "blocked"
          }
          onChange={(e) =>
            run(() => setPush(e.target.checked, push!.publicKey, api))
          }
        />
        Push to this device, even when the workspace is closed
      </label>
      {status === "on" && (
        <p className="hint">
          Push replaces the notifications above in this browser.
        </p>
      )}
      {status === "install" && (
        <p className="hint">
          On iPhone and iPad, push needs the installed app: tap Share, then Add
          to Home Screen, open Workbench from the Home Screen and turn this on
          there.
        </p>
      )}
      {status === "unsupported" && (
        <p className="hint">This browser cannot receive push notifications.</p>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {!!push?.devices.length && (
        <ul className="push-devices" aria-label="Push devices">
          {push.devices.map((d) => (
            <li key={d.id} className="subscription-row">
              <strong>{d.label}</strong>
              <span className={d.lastError ? "error-text" : ""}>
                {d.id === own ? "This device · " : ""}
                {tested[d.id] ??
                  d.lastError ??
                  (d.lastSentAt
                    ? `Last sent ${new Date(d.lastSentAt).toLocaleString()}`
                    : `Added ${new Date(d.createdAt).toLocaleDateString()}`)}
              </span>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    const result = await api<{
                      status: string;
                      error?: string;
                    }>(`/push/subscriptions/${d.id}/test`, "POST");
                    setTested((t) => ({
                      ...t,
                      [d.id]:
                        result.status === "sent"
                          ? "Test sent"
                          : (result.error ?? "Test failed"),
                    }));
                  })
                }
              >
                Send test
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  run(() =>
                    d.id === own
                      ? setPush(false, push.publicKey, api)
                      : api(`/push/subscriptions/${d.id}`, "DELETE"),
                  )
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
// Keep draft updates local: typing must not render the history or supporting panels.
type EmptyHeight = { current?: { key: string; height: number } };
/** Grows a message box with its draft, from one line up to its CSS max-height. */
function fitMessage(
  node: HTMLTextAreaElement,
  empty: EmptyHeight,
  placeholder: string,
) {
  // Measuring empties the box for a moment. Hold the space around it, or the
  // conversation above grows meanwhile and the browser clamps its scroll.
  const outer = node.parentElement!;
  outer.style.minHeight = `${outer.offsetHeight}px`;
  node.style.height = "";
  if (node.scrollHeight) {
    // A placeholder wrapping onto more lines sizes the empty message; the
    // first keystroke must not shrink it under the owner's thumb.
    const key = `${node.clientWidth}:${placeholder}`;
    if (empty.current?.key !== key) {
      const probe = node.cloneNode() as HTMLTextAreaElement;
      probe.value = "";
      probe.style.cssText = `position: absolute; visibility: hidden; width: ${node.clientWidth}px`;
      node.after(probe);
      empty.current = { key, height: probe.scrollHeight };
      probe.remove();
    }
    const height = Math.max(node.scrollHeight, empty.current.height);
    node.style.height = `${height + 1}px`;
  }
  outer.style.minHeight = "";
}
/**
 * A message box's keys: Shift+Tab switches the turn mode, Ctrl+Enter adds a
 * line, and Enter sends unless a touch keyboard's Return is adding one.
 */
function messageKey(
  ev: ReactKeyboardEvent<HTMLTextAreaElement>,
  toggleMode: (() => void) | undefined,
  newline: (draft: string, caret: number) => void,
) {
  if (ev.key === "Tab" && ev.shiftKey && toggleMode) {
    ev.preventDefault();
    toggleMode();
    return;
  }
  if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
  if (ev.ctrlKey) {
    ev.preventDefault();
    const input = ev.currentTarget,
      start = input.selectionStart,
      end = input.selectionEnd;
    newline(
      input.value.slice(0, start) + "\n" + input.value.slice(end),
      start + 1,
    );
  } else if (!ev.shiftKey && !ev.altKey) {
    if (touchKeyboard() && !ev.metaKey) return;
    ev.preventDefault();
    ev.currentTarget.form?.requestSubmit();
  }
}
function Composer({
  session: s,
  action,
  workspace = false,
  reviewModelSaving = false,
  onAccepted,
  onSent,
}: {
  session: Session;
  action: (fn: () => Promise<unknown>) => Promise<void>;
  workspace?: boolean;
  reviewModelSaving?: boolean;
  /** The server took the message, which may already be showing or not yet. */
  onAccepted?: () => void;
  /** Takes focus on a phone once a message from the open composer is sent. */
  onSent?: () => void;
}) {
  const [memory, setMemory] = useState<ComposerMemory>(() => {
    const { draft, mode } = readMemory(s.id);
    return { draft, mode: mode ?? defaultMode(workspace) };
  });
  const [attachments, setAttachments] = useState<ViewArtifact[]>([]),
    [sending, setSending] = useState(false);
  // Phones give the conversation more room: while the owner is not typing,
  // the composer shrinks to one line beside its main button.
  const [phone, setPhone] = useState(() => narrowScreen.matches),
    [typing, setTyping] = useState(false),
    [width, setWidth] = useState(0);
  const collapsed = phone && !typing;
  const form = useRef<HTMLFormElement>(null),
    composer = useRef<HTMLTextAreaElement>(null),
    nextCaret = useRef<number | undefined>(undefined),
    fileUpload = useRef<HTMLInputElement>(null),
    emptyHeight = useRef<{ key: string; height: number }>(undefined),
    // A press that starts on the collapsed bar opens it with the caret at the end.
    opening = useRef(false);
  // Escape once in the message box while a turn runs asks for a second press.
  const [stopArmed, setStopArmed] = useState(false);
  const path = `/sessions/${s.id}`;
  const running = !!s.activeExecutionId || s.status === "queued";
  const update = (value: Partial<ComposerMemory>) =>
    setMemory((m) => ({ ...m, ...value }));
  const complete = useSnippetCompletion({
    value: memory.draft,
    onChange: (draft) => update({ draft }),
    input: composer,
    placement: "above",
  });
  const stop = () => void action(() => api(path + "/interrupt", "POST"));
  useEffect(() => {
    // On a desktop a session opens with the cursor in its message, after the draft.
    const node = composer.current;
    if (!node || !desktop() || document.querySelector("dialog[open]")) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
    node.scrollTop = node.scrollHeight;
  }, []);
  useEffect(() => {
    // Escape elsewhere in the session returns to the message; the shell
    // keeps it, and menus and fields that use it prevent its default.
    const key = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.defaultPrevented ||
        e.isComposing ||
        !desktop() ||
        document.querySelector("dialog[open]") ||
        (e.target instanceof Element &&
          e.target.closest(".xterm, [data-escape-clears]"))
      )
        return;
      composer.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    if (!running) setStopArmed(false);
    if (!stopArmed || !running) return;
    const timer = setTimeout(() => setStopArmed(false), 2000);
    return () => clearTimeout(timer);
  }, [stopArmed, running]);
  useLayoutEffect(() => {
    if (nextCaret.current !== undefined) {
      composer.current?.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = undefined;
    }
  }, [memory.draft]);
  useEffect(() => {
    const change = () => setPhone(narrowScreen.matches);
    narrowScreen.addEventListener("change", change);
    return () => narrowScreen.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    // Text rewraps when the composer's width changes, so measure again.
    const node = form.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.round(entry.contentRect.width)),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const placeholder = s.activeExecutionId
    ? "Add a follow-up while work continues…"
    : workspace
      ? "Ask about any project, or ask for something to be done…"
      : "Discuss an idea or ask for a change…";
  useLayoutEffect(() => {
    // Grow with the draft from one line up to the CSS max-height, then scroll.
    const node = composer.current;
    if (!node) return;
    if (collapsed) {
      node.style.height = "";
      node.scrollTop = 0;
      return;
    }
    fitMessage(node, emptyHeight, placeholder);
  }, [memory.draft, collapsed, width, placeholder]);
  useEffect(() => {
    // Merge only the fields this component owns, preserving panel preferences.
    localStorage.setItem(
      `session:${s.id}`,
      JSON.stringify({ ...readMemory(s.id), ...memory }),
    );
  }, [memory, s.id]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!memory.draft.trim() || sending || reviewModelSaving) return;
    setSending(true);
    const draft = memory.draft;
    const key = `pending-message:${s.id}`;
    const mode = s.readOnly ? "plan" : memory.mode;
    let saved:
      { draft: string; mode?: TurnMode; requestId: string } | undefined;
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) || "null");
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as { draft?: unknown }).draft === "string" &&
        typeof (parsed as { requestId?: unknown }).requestId === "string"
      )
        saved = parsed as { draft: string; mode?: TurnMode; requestId: string };
    } catch {
      /* Ignore corrupt or unavailable localStorage; generate a fresh requestId. */
    }
    const requestId =
      saved?.draft === draft && saved.mode === mode ? saved.requestId : uuid();
    localStorage.setItem(key, JSON.stringify({ draft, mode, requestId }));
    let sent = false;
    await action(async () => {
      await api(path + "/messages", "POST", {
        content: draft,
        mode,
        attachments: attachments.map((a) => a.id),
        requestId,
        // Writing to an archived session means continuing it.
        ...(s.archivedAt && { restore: true }),
      });
      localStorage.removeItem(key);
      update({ draft: "" });
      setAttachments([]);
      sent = true;
      onAccepted?.();
    });
    setSending(false);
    // A phone then collapses the composer and closes its keyboard so the reply
    // has the screen; a failed send keeps the draft in hand to retry.
    if (sent && phone && form.current?.contains(document.activeElement))
      onSent?.();
  }
  async function attach(files: FileList | null) {
    if (!files) return;
    await action(async () => {
      for (const file of Array.from(files)) {
        if (file.size > 4_000_000)
          throw new Error("Attachments must be smaller than 4 MB.");
        // The file travels as itself and comes back without its content.
        const a = await api<ViewArtifact>(
          `${path}/attachments?name=${encodeURIComponent(file.name)}`,
          "POST",
          file,
        );
        setAttachments((v) => [...v, a]);
      }
    });
  }
  return (
    <form
      ref={form}
      className={collapsed ? "composer collapsed" : "composer"}
      onSubmit={submit}
      onBlur={(ev) => {
        if (!ev.currentTarget.contains(ev.relatedTarget)) setTyping(false);
      }}
      onMouseDown={(ev) => {
        // Pressing a composer button keeps the cursor (and a touch keyboard)
        // in the message instead of collapsing the composer mid-tap.
        if (
          document.activeElement === composer.current &&
          ev.target !== composer.current
        )
          ev.preventDefault();
      }}
      onPointerDown={() => (opening.current = collapsed)}
      onClick={(ev) => {
        const node = composer.current;
        if (
          !opening.current ||
          !node ||
          (ev.target as Element).closest("button")
        )
          return;
        opening.current = false;
        node.focus();
        node.setSelectionRange(node.value.length, node.value.length);
        node.scrollTop = node.scrollHeight;
      }}
    >
      {stopArmed && running && (
        <p className="stop-hint" role="status">
          Press <kbd>Esc</kbd> again to stop
        </p>
      )}
      {attachments.length > 0 && (
        <div className="attachment-list">
          {attachments.map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() =>
                setAttachments(attachments.filter((x) => x.id !== a.id))
              }
            >
              {a.name} <Icon icon={X} />
            </button>
          ))}
        </div>
      )}
      <div className="composer-input">
        <textarea
          aria-label="Message"
          ref={composer}
          rows={1}
          onFocus={() => setTyping(true)}
          placeholder={placeholder}
          value={memory.draft}
          onChange={(ev) => update({ draft: ev.target.value })}
          {...complete.field}
          onKeyDown={(ev) => {
            if (complete.keyDown(ev)) return;
            // Escape twice stops the running turn; the draft stays.
            if (ev.key === "Escape" && running && !ev.nativeEvent.isComposing) {
              ev.preventDefault();
              // A held key repeats; stopping takes a second, separate press.
              if (ev.repeat) return;
              setStopArmed(!stopArmed);
              if (stopArmed) stop();
              return;
            }
            messageKey(
              ev,
              s.readOnly
                ? undefined
                : () =>
                    update({ mode: memory.mode === "plan" ? "build" : "plan" }),
              (draft, caret) => {
                nextCaret.current = caret;
                update({ draft });
              },
            );
          }}
        />
        {collapsed && (
          // One line of the draft that ends in an ellipsis when there is more;
          // taps pass through to the message underneath.
          <div
            className={
              memory.draft.trim()
                ? "composer-preview"
                : "composer-preview composer-placeholder"
            }
            aria-hidden="true"
          >
            {memory.draft.trim().replace(/\s+/g, " ") || placeholder}
          </div>
        )}
        {complete.menu}
      </div>
      <div className="composer-footer">
        <div>
          <input
            type="file"
            ref={fileUpload}
            hidden
            multiple
            accept="text/plain,text/markdown,application/pdf,image/png,image/jpeg,image/webp"
            onChange={(e) => void attach(e.target.files)}
          />
          <button
            type="button"
            aria-label="Attach files"
            onClick={() => fileUpload.current?.click()}
          >
            <Icon icon={Plus} />
          </button>
          <ModeToggle
            mode={s.readOnly ? "plan" : memory.mode}
            locked={s.readOnly}
            onChange={(mode) => update({ mode })}
          />
        </div>
        <div>
          {s.activeExecutionId || s.status === "queued" ? (
            <button
              type="button"
              title={
                s.activeExecutionId
                  ? "Stop the running turn (Esc Esc)"
                  : "Hold the queued turn; Resume starts it later (Esc Esc)"
              }
              onClick={stop}
            >
              <Icon icon={Square} /> Stop
            </button>
          ) : s.status === "paused" && s.writer !== "owner" && !s.archivedAt ? (
            <button
              type="button"
              disabled={reviewModelSaving}
              onClick={() => void action(() => api(path + "/resume", "POST"))}
            >
              Resume
            </button>
          ) : null}
          <button
            className="primary send"
            disabled={!memory.draft.trim() || sending || reviewModelSaving}
          >
            {s.activeExecutionId ? "Queue" : "Send"} <Icon icon={ArrowUp} />
          </button>
        </div>
      </div>
    </form>
  );
}

/** What a workspace agent did in a turn; the owner can undo each while nothing changed since. */
function WorkspaceActions({
  actions,
  open,
  action,
}: {
  actions: WorkspaceAction[];
  open: (id: string) => void;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  if (!actions.length) return null;
  return (
    <ul className="workspace-actions" aria-label="Workspace actions">
      {actions.map((a) => (
        <li key={a.id} className={a.undoneAt ? "undone" : ""}>
          <span>{a.title}</span>
          {a.target.sessionId && (
            <button
              type="button"
              className="text-button"
              aria-label={`Open the session of: ${a.title}`}
              onClick={() => open(a.target.sessionId!)}
            >
              Open
            </button>
          )}
          {a.undoneAt ? (
            <small>Undone</small>
          ) : a.undo ? (
            <button
              type="button"
              className="text-button"
              aria-label={`Undo: ${a.title}`}
              onClick={() =>
                void action(() => api(`/actions/${a.id}/undo`, "POST"))
              }
            >
              <Icon icon={Undo2} /> Undo
            </button>
          ) : (
            <small title="Sent messages, requested deliveries and the turns they start stay in that session.">
              Can’t be undone
            </small>
          )}
        </li>
      ))}
    </ul>
  );
}
/** An owner-only change a workspace agent proposed: published as JSON in the action format. */
const isProposal = (a: Artifact) => a.mime === proposalMime;
function Proposal({
  artifact,
  state,
  action,
}: {
  artifact: Artifact;
  state: State;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const [proposal, setProposal] = useState<{
    status: string;
    action?: string;
    title?: string;
    warning?: string;
    before?: unknown;
    after?: unknown;
    message?: string;
  }>();
  useEffect(() => {
    let current = true;
    api<typeof proposal>(`/artifacts/${artifact.id}/proposal`)
      .then((value) => {
        if (current) setProposal(value);
      })
      .catch(() => {
        if (current) setProposal({ status: "unavailable" });
      });
    return () => {
      current = false;
    };
  }, [artifact.id, artifact.appliedAt, state.cursor]);
  let reason: string | undefined;
  try {
    reason = JSON.parse(artifact.content).reason;
  } catch {
    /* Invalid proposals stay view-only. */
  }
  return (
    <div className="proposal">
      <p className="eyebrow">Proposed by Workspace</p>
      <p>
        <strong>
          {proposal?.title ??
            proposal?.action?.replaceAll("_", " ") ??
            artifact.name}
        </strong>
      </p>
      {typeof reason === "string" && <Markdown content={reason} />}
      {proposal?.warning && <p className="hint warning">{proposal.warning}</p>}
      {proposal?.after !== undefined && (
        <>
          <details>
            <summary>Current values</summary>
            <pre>{JSON.stringify(proposal.before, null, 2)}</pre>
          </details>
          <details open>
            <summary>Proposed values (exact changes)</summary>
            <pre>{JSON.stringify(proposal.after, null, 2)}</pre>
          </details>
        </>
      )}
      {proposal?.status === "pending" ? (
        <button
          type="button"
          className="primary"
          onClick={() =>
            void action(async () => {
              await api(`/artifacts/${artifact.id}/apply`, "POST", {
                requestId: crypto.randomUUID(),
                expectedVersionId: artifact.id,
              });
              setProposal((value) => value && { ...value, status: "applied" });
            })
          }
        >
          Apply
        </button>
      ) : (
        <p role="status" className="hint">
          {!proposal
            ? "Loading proposal…"
            : proposal.status === "applied"
              ? "Applied."
              : proposal.status === "in_effect"
                ? "Already in effect: the project already holds these values."
                : proposal.status === "stale"
                  ? "The target changed. Ask Workspace for an updated proposal."
                  : proposal.status === "superseded"
                    ? "A newer version replaces this proposal."
                    : proposal.status === "discarded"
                      ? "Discarded from Approvals. Ask Workspace again if you want it."
                      : proposal.status === "expired"
                        ? "This proposal expired after a week. Ask Workspace again if you still want it."
                        : (proposal.message ??
                          "This proposal needs a new validated version before it can be applied.")}
        </p>
      )}
    </div>
  );
}
function Workbench({
  view,
  project,
  state,
  action,
  setup,
  open,
  pendingReviewModel,
  onChangeReviewModel,
  nav,
}: {
  view: SessionView;
  project: Project;
  state: State;
  action: (fn: () => Promise<unknown>) => Promise<void>;
  setup: () => void;
  /** Opens another session, such as the workspace session that sent a message. */
  open: (id: string) => void;
  pendingReviewModel?: Model;
  onChangeReviewModel: (next: Model) => void;
  nav: ReactNode;
}) {
  const { session: s, environment: e } = view;
  const parent = s.parentId
    ? state.sessions.find((x) => x.id === s.parentId)
    : undefined;
  const recovery = deliveryRecovery(view);
  // The worker resumes the session's current run once its provider limit resets.
  const started = view.executions.filter((x) => x.status !== "queued");
  const resumeAt = [
    started.at(-1),
    view.delivery &&
      started.filter((x) => x.deliveryId === view.delivery!.id).at(-1),
  ].find((x) => x?.status === "paused" && x.retryAt)?.retryAt;
  // Workspace sessions have no repository or application of their own.
  const isWorkspace = !!project.scope;
  const sessionReview = s.reviewModel ?? state.settings.review;
  const reviewModel = pendingReviewModel ?? sessionReview;
  const reviewModelSaving = !!pendingReviewModel;
  const [memory, setMemory] = useState<WorkbenchMemory>(() => {
      const { draft, mode, ...panels } = readMemory(
        s.id,
        isWorkspace || !e.definition.ports.length ? "artifacts" : "preview",
      );
      return panels;
    }),
    [olderMessages, setOlderMessages] = useState<typeof view.messages>([]),
    [olderOffset, setOlderOffset] = useState(view.messageOffset),
    [modelOpen, setModelOpen] = useState(false),
    [modelSaving, setModelSaving] = useState(false),
    [model, setModel] = useState(s.model),
    [preview, setPreview] = useState(""),
    [shared, setShared] = useState(""),
    [chosenPort, setPort] = useState(e.definition.ports[0]),
    [diagnostics, setDiagnostics] = useState(""),
    [tabbed, setTabbed] = useState(() => tabbedSession.matches);
  useEffect(() => {
    const change = () => setTabbed(tabbedSession.matches);
    tabbedSession.addEventListener("change", change);
    return () => tabbedSession.removeEventListener("change", change);
  }, []);
  // A changed definition may no longer declare the chosen port.
  const port = e.definition.ports.includes(chosenPort)
    ? chosenPort
    : e.definition.ports[0];
  const conversation = useRef<HTMLDivElement>(null),
    mobileTabs = useRef<HTMLDivElement>(null),
    savedScroll = useRef(memory.scroll),
    isInitial = useRef(true),
    // Whether the reader is at the bottom of the conversation. Set from their
    // own scrolling, so refreshes only follow new content when they were there.
    following = useRef(true),
    // Where the conversation was after the last update, while it had a layout.
    measured = useRef<{ top: number; height: number }>(undefined);
  const dividerDrag = useRef<{
    x: number;
    width: number;
    available: number;
  } | null>(null);
  const tabsId = useId();
  const update = (value: Partial<WorkbenchMemory>) =>
    setMemory((m) => ({ ...m, ...value }));
  // What the session shows is a place to come back to.
  useEffect(
    () =>
      visit({
        session: s.id,
        panel: memory.panel,
        artifactKey: memory.artifactKey,
        artifactVersionId: memory.artifactVersionId,
        file: memory.file,
        mobile: memory.mobile,
      }),
    [
      memory.panel,
      memory.artifactKey,
      memory.artifactVersionId,
      memory.file,
      memory.mobile,
    ],
  );
  useEffect(
    () =>
      onPlace((place) => {
        if (place.session !== s.id || place.panel === undefined) return;
        update({
          panel: place.panel as Panel,
          artifactKey: place.artifactKey,
          artifactVersionId: place.artifactVersionId,
          file: place.file,
          mobile: place.mobile || "conversation",
        });
      }),
    [],
  );
  useEffect(() => {
    // Preserve the draft and mode owned by Composer during panel/scroll updates.
    localStorage.setItem(
      `session:${s.id}`,
      JSON.stringify({ ...readMemory(s.id), ...memory }),
    );
  }, [memory, s.id]);
  useEffect(() => {
    if (!modelSaving) setModel(s.model);
  }, [s.model.harness, s.model.model, s.model.effort, modelSaving]);
  function changeModel(next: Model) {
    setModel(next);
    setModelSaving(true);
    void action(async () => {
      try {
        await api(`/sessions/${s.id}`, "PATCH", { model: next });
      } catch (error) {
        setModel(s.model);
        throw error;
      }
    }).finally(() => setModelSaving(false));
  }
  useLayoutEffect(() => {
    const node = conversation.current;
    // A hidden conversation (another tab on narrow screens) has no layout to
    // measure; keep the reader's position and follow state for their return.
    if (!node?.clientHeight) {
      measured.current = undefined;
      return;
    }
    if (isInitial.current) {
      node.scrollTop = savedScroll.current || node.scrollHeight;
      isInitial.current = false;
    } else {
      // A scroll whose event has not arrived yet still counts: the reader's
      // new position is judged against the content before this update.
      const before = measured.current;
      if (before && node.scrollTop !== before.top)
        following.current =
          before.height - node.scrollTop - node.clientHeight < 40;
      if (following.current) node.scrollTop = node.scrollHeight;
    }
    following.current = atBottom(node);
    measured.current = { top: node.scrollTop, height: node.scrollHeight };
  }, [view]);
  function showNewest() {
    const node = conversation.current;
    if (!node?.clientHeight) return;
    node.scrollTop = node.scrollHeight;
    measured.current = { top: node.scrollTop, height: node.scrollHeight };
  }
  useEffect(() => {
    // The composer growing, collapsing or a touch keyboard opening shortens
    // the conversation; a reader following the newest message keeps it.
    const node = conversation.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (following.current) showNewest();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // A phone shows one side at a time: behind its conversation the preview
  // would keep loading and running, spending the phone's data.
  const previewShown =
    memory.panel === "preview" && (!tabbed || memory.mobile === "panel");
  // The latest request for a preview address: an older answer, arriving
  // after the owner left the preview or asked again, is ignored.
  const previewAsked = useRef(0);
  // Why Reload last failed; the page it meant to replace stays meanwhile.
  const [previewError, setPreviewError] = useState("");
  /**
   * Asks for a preview address. Reloading keeps the page already shown,
   * with its in-page state, until a replacement address arrives, and says
   * why it could not; opening it shows the placeholder instead.
   */
  const askPreview = ({ reload = false } = {}) => {
    const asked = ++previewAsked.current;
    return api<{ url: string }>(`/sessions/${s.id}/preview`, "POST", {
      port,
    }).then(
      (v) => {
        if (asked !== previewAsked.current) return;
        setPreviewError("");
        setPreview(v.url);
      },
      (error) => {
        if (asked !== previewAsked.current) return;
        if (reload)
          setPreviewError(
            `Could not reload the preview: ${(error as Error).message}`,
          );
        else setPreview("");
      },
    );
  };
  // Each preview address is good for one visit, so showing the panel again
  // asks for a new one.
  useEffect(() => {
    setShared("");
    setPreviewError("");
    if (
      previewShown &&
      e.status === "ready" &&
      (!e.preview || e.preview.status === "ready") &&
      port
    )
      void askPreview();
    else {
      previewAsked.current++;
      setPreview("");
    }
  }, [
    previewShown,
    e.status,
    e.preview?.status,
    e.generation,
    e.previewRevision,
    port,
  ]);
  const messages = useMemo(() => {
    const seen = new Set<string>();
    return [...olderMessages, ...view.messages].filter((message) => {
      if (seen.has(message.id)) return false;
      seen.add(message.id);
      return true;
    });
  }, [olderMessages, view.messages]);
  const path = `/sessions/${s.id}`;
  const active = view.executions.find((x) => x.id === s.activeExecutionId);
  const pending = view.messages.filter(
    (m) => m.state === "queued" && m.role === "user",
  ).length;
  const listed = view.artifacts.filter(isResult);
  const artifact =
    listed.find((a) => artifactKey(a) === memory.artifactKey) || listed.at(-1);
  // Opens a result in the panel; an older version stays chosen until changed.
  function show(v: ArtifactVersion) {
    const latest = listed.find((a) => artifactKey(a) === artifactKey(v));
    update({
      panel: "artifacts",
      artifactKey: artifactKey(v),
      artifactVersionId: latest && latest.id !== v.id ? v.id : undefined,
      mobile: "panel",
    });
  }
  const tabs: { id: Panel; name: string }[] = [
    { id: "preview" as const, name: "Preview" },
    { id: "artifacts" as const, name: "Artifacts" },
    { id: "changes" as const, name: "Changes" },
    { id: "files" as const, name: "Files" },
    { id: "terminal" as const, name: "Terminal" },
    { id: "activity" as const, name: "Activity" },
    { id: "context" as const, name: "Context" },
  ].filter(
    (t) => !isWorkspace || ["artifacts", "activity", "context"].includes(t.id),
  );
  // A project without preview ports (a CLI or library) has nothing to show there.
  const noPreview = !isWorkspace && !e.definition.ports.length;
  const panel = tabs.some((t) => t.id === memory.panel)
    ? memory.panel
    : "artifacts";
  // Actions the workspace agent took, shown with the reply of their turn.
  const actions = view.actions || [];
  const replied = new Set(messages.map((m) => m.executionId));
  function select(panel: Panel) {
    update({ panel, mobile: "panel" });
  }
  function archive(archived: boolean) {
    return action(() => api(path + "/archive", archived ? "POST" : "DELETE"));
  }
  const modelName =
    state.harnesses
      .find((catalog) => catalog.harness === s.model.harness)
      ?.models.find((model) => model.id === s.model.model)?.name ||
    modelDisplayName(s.model.model) ||
    "Choose model";
  // What the header and the phone menu show of the session's state.
  const headerStatus = { status: s.status, delivery: view.delivery };
  const shown = shownStatus(headerStatus);
  const status = shown === "working" ? "Working" : shown;
  useEffect(() => {
    // The narrow-screen tab row scrolls; keep the chosen panel's tab in it.
    const strip = mobileTabs.current;
    const tab = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!strip?.clientWidth || !tab) return;
    const end = tab.offsetLeft + tab.offsetWidth;
    if (tab.offsetLeft < strip.scrollLeft) strip.scrollLeft = tab.offsetLeft;
    else if (end > strip.scrollLeft + strip.clientWidth)
      strip.scrollLeft = end - strip.clientWidth;
  }, [panel, memory.mobile]);
  return (
    <div className="workbench">
      <header className="session-header">
        {nav}
        <div className="session-heading">
          <span className="breadcrumb">
            {project?.name}
            {s.parentId && (
              <>
                {" · "}
                <button
                  className="parent-link"
                  title="Open the session this is a sub-session of"
                  onClick={() => open(s.parentId!)}
                >
                  ↳ {parent?.title ?? "Parent session"}
                </button>
              </>
            )}
          </span>
          <div className="session-title">
            <span className="heading-status">
              <StatusDot session={headerStatus} state={state} />
            </span>
            <h1>{s.title}</h1>
          </div>
        </div>
        <div className="session-tools">
          <span className={`status-pill ${shown}`}>
            <StatusDot session={headerStatus} state={state} />
            {status}
          </span>
          {!isWorkspace && <MainChip environment={view.environment} />}
          {!isWorkspace && (
            <DeliveryActions
              path={path}
              view={view}
              project={project}
              reviewModel={sessionReview}
              reviewModelSaving={reviewModelSaving}
              catalogs={state.harnesses}
              onChangeReviewModel={() => setModelOpen(true)}
              action={action}
            />
          )}
          <button
            className="model-button"
            onClick={() => setModelOpen(!modelOpen)}
            disabled={!!s.activeExecutionId}
          >
            {s.model.harness} <span className="model-name">{modelName}</span>
            <Icon icon={ChevronDown} />
          </button>
          <button
            className="icon-only"
            aria-label={s.archivedAt ? "Restore session" : "Archive session"}
            aria-keyshortcuts={
              s.archivedAt
                ? undefined
                : mac
                  ? "Meta+Alt+Backspace"
                  : "Control+Alt+Backspace"
            }
            title={
              s.archivedAt
                ? "Restore session"
                : s.activeExecutionId || s.writer
                  ? archiveBlocked
                  : `${s.status === "queued" ? "Archive session; its queued turn waits until you restore and resume it" : "Archive session"} (${archiveKey})`
            }
            disabled={!s.archivedAt && (!!s.activeExecutionId || !!s.writer)}
            onClick={() => void archive(!s.archivedAt)}
          >
            <Icon icon={s.archivedAt ? ArchiveRestore : Archive} />
          </button>
          <button
            className="icon-only settings-button"
            aria-label="Project settings"
            onClick={setup}
          >
            <Icon icon={MoreHorizontal} />
          </button>
          {/* Compact screens keep Merge and Archive in the header and move
              the rest here. */}
          <PopoverMenu
            className="menu session-menu"
            label="Session actions"
            summary={<Icon icon={MoreHorizontal} />}
          >
            <p className="session-menu-status">
              <StatusDot session={headerStatus} state={state} />
              {status}
            </p>
            <button
              disabled={!!s.activeExecutionId}
              onClick={(event) => {
                closeMenu(event);
                setModelOpen(!modelOpen);
              }}
            >
              Model: {s.model.harness} {modelName}
            </button>
            <button
              onClick={(event) => {
                closeMenu(event);
                setup();
              }}
            >
              Project settings
            </button>
            {!isWorkspace && (
              <ReviewActions
                path={path}
                view={view}
                project={project}
                reviewModel={sessionReview}
                reviewModelSaving={reviewModelSaving}
                catalogs={state.harnesses}
                onChangeReviewModel={() => setModelOpen(true)}
                action={action}
              />
            )}
          </PopoverMenu>
        </div>
      </header>
      {modelOpen && (
        <div className="session-model">
          {isWorkspace ? (
            <ModelFields
              value={model}
              onChange={changeModel}
              disabled={modelSaving || !!s.activeExecutionId}
              catalogs={state.harnesses}
            />
          ) : (
            <div className="session-model-groups">
              <section className="model-group" aria-label="Coding model">
                <h4>Coding</h4>
                <ModelFields
                  value={model}
                  onChange={changeModel}
                  disabled={modelSaving || !!s.activeExecutionId}
                  catalogs={state.harnesses}
                />
              </section>
              <section className="model-group" aria-label="Review model">
                <h4>Independent review</h4>
                <ModelFields
                  value={reviewModel}
                  onChange={onChangeReviewModel}
                  disabled={reviewModelSaving || !!s.activeExecutionId}
                  catalogs={state.harnesses}
                />
              </section>
            </div>
          )}
        </div>
      )}
      {((s.status === "blocked" && !recovery.ownsFailure) ||
        (s.status === "paused" && !s.writer)) && (
        <div className="notice inline-notice">
          <span>
            {view.executions.filter((x) => x.error).at(-1)?.error ||
              (s.status === "paused"
                ? "Work is paused."
                : "Work needs attention.")}
            {s.status === "paused" &&
              resumeAt &&
              ` · Resumes automatically ${new Date(resumeAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`}
          </span>
          {s.status === "blocked" && (
            <button
              disabled={reviewModelSaving}
              onClick={() => void action(() => api(path + "/resume", "POST"))}
            >
              Retry turn
            </button>
          )}
        </div>
      )}
      {/* Narrow screens show one view at a time: the conversation, fixed at
          the start, or a supporting panel from the tabs scrolling beside it. */}
      <div className="mobile-tabs">
        <div role="tablist" aria-label="Session views">
          <button
            role="tab"
            aria-selected={memory.mobile === "conversation"}
            onClick={() => update({ mobile: "conversation" })}
          >
            Conversation
          </button>
          <div className="mobile-panel-tabs" ref={mobileTabs}>
            {tabs.map((t) => (
              <button
                role="tab"
                aria-selected={memory.mobile === "panel" && panel === t.id}
                key={t.id}
                onClick={() => select(t.id)}
              >
                {t.name}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div
        className="workbench-body"
        style={{
          gridTemplateColumns: `minmax(320px,${100 - memory.width}fr) 12px minmax(300px,${memory.width}fr)`,
        }}
      >
        <section
          className={`conversation ${memory.mobile === "conversation" ? "mobile-active" : ""}`}
          aria-label="Conversation"
        >
          <div
            className="conversation-scroll"
            ref={conversation}
            tabIndex={-1}
            onScroll={(ev) => {
              const node = ev.currentTarget;
              // The event for a scroll to the newest message arrives a frame
              // later, possibly after the composer grew again: at the position
              // last measured, a reader following it still is. Anyone else
              // following is judged by where they are now.
              following.current =
                (following.current &&
                  node.scrollTop === measured.current?.top) ||
                atBottom(node);
              update({ scroll: node.scrollTop });
            }}
          >
            {olderOffset > 0 && (
              <button
                className="load-earlier"
                onClick={() =>
                  void action(async () => {
                    const offset = Math.max(0, olderOffset - 100);
                    const older = await api<typeof view.messages>(
                      path +
                        `/messages?offset=${offset}&limit=${olderOffset - offset}`,
                    );
                    setOlderMessages((v) => [...older, ...v]);
                    setOlderOffset(offset);
                  })
                }
              >
                Load earlier messages
              </button>
            )}
            {messages.map((m, index) => {
              const execution = view.executions.find(
                (execution) => execution.id === m.executionId,
              );
              const updates = mainUpdates(
                view.checkpoints,
                messages[index - 1]?.createdAt,
                m.createdAt,
              );
              return (
                <Fragment key={m.id}>
                  {updates.map((cp) => (
                    <MainUpdateLine key={cp.id} checkpoint={cp} />
                  ))}
                  <article
                    className={`message ${m.role}${m.role === "user" && !m.origin && !m.report && !m.fromSession ? " own" : ""}`}
                    key={m.id}
                  >
                    <div className="message-label">
                      <span>
                        {m.report
                          ? "Awaited sub-sessions"
                          : m.fromSession
                            ? "Parent session"
                            : m.origin?.kind === "workspace"
                              ? "Workspace"
                              : m.origin?.kind === "report"
                                ? "Report back"
                                : m.origin?.kind === "automation"
                                  ? "Automation"
                                  : m.role === "user"
                                    ? "You"
                                    : m.role === "assistant"
                                      ? harnessInfo[
                                          execution?.harness ?? s.model.harness
                                        ].name
                                      : "Session"}
                      </span>
                      {m.fromSession && (
                        <button
                          type="button"
                          className="text-button origin-link"
                          onClick={() => open(m.fromSession!.sessionId)}
                        >
                          “
                          {state.sessions.find(
                            (x) => x.id === m.fromSession!.sessionId,
                          )?.title || "the parent session"}
                          ”
                        </button>
                      )}
                      {m.origin?.kind === "workspace" &&
                        !m.report &&
                        !m.fromSession && (
                          <button
                            type="button"
                            className="text-button origin-link"
                            onClick={() =>
                              m.origin?.kind === "workspace" &&
                              open(m.origin.sessionId)
                            }
                          >
                            from “
                            {state.sessions.find(
                              (x) =>
                                m.origin?.kind === "workspace" &&
                                x.id === m.origin.sessionId,
                            )?.title || "a workspace session"}
                            ”
                          </button>
                        )}
                      {m.origin?.kind === "automation" && !m.report && (
                        <span className="origin-link">
                          {(() => {
                            const automationId = m.origin.automationId;
                            return `run of “${state.automations?.find((a) => a.id === automationId)?.name ?? "an automation"}”`;
                          })()}
                        </span>
                      )}
                      {m.focus && (
                        <button
                          type="button"
                          className="text-button origin-link"
                          onClick={() => open(m.focus!.sessionId)}
                        >
                          while viewing “
                          {state.sessions.find(
                            (x) => x.id === m.focus!.sessionId,
                          )?.title || "a session"}
                          ”
                        </button>
                      )}
                      {m.role === "assistant" && execution?.actualModel && (
                        <small
                          className="message-model"
                          title="Model used for this response"
                        >
                          {modelDisplayName(execution.actualModel)}
                        </small>
                      )}
                      {m.state === "queued" && <small>Queued</small>}
                      {m.state === "streaming" && (
                        <span className="streaming-dot" />
                      )}
                    </div>
                    <div className="message-content">
                      {m.role === "assistant" &&
                      execution?.kind === "review" ? (
                        <Review content={m.content} />
                      ) : m.reports?.length ? (
                        <SubSessionReports
                          reports={m.reports}
                          sessions={state.sessions}
                          open={open}
                        />
                      ) : (
                        <Markdown content={m.content} />
                      )}
                    </div>
                    {!!m.untrusted?.length && (
                      <div className="message-untrusted">
                        {m.untrusted.map((part, i) => (
                          <details key={i} open>
                            <summary>
                              {part.label} (outside text, given to the agent as
                              untrusted data)
                            </summary>
                            <pre>{part.text}</pre>
                          </details>
                        ))}
                      </div>
                    )}
                    {m.attachments.length > 0 && (
                      <div className="message-attachments">
                        {m.attachments.map((id) => (
                          <span key={id}>
                            ⌕{" "}
                            {view.artifacts.find((a) => a.id === id)?.name ||
                              "Attachment"}
                          </span>
                        ))}
                      </div>
                    )}
                    {m.role === "assistant" && m.executionId && (
                      <Published
                        versions={(view.artifactIndex ?? []).filter(
                          (v) => v.executionId === m.executionId,
                        )}
                        show={show}
                      />
                    )}
                    {m.role === "assistant" && m.executionId && (
                      <WorkspaceActions
                        actions={actions.filter(
                          (a) => a.executionId === m.executionId,
                        )}
                        open={open}
                        action={action}
                      />
                    )}
                  </article>
                </Fragment>
              );
            })}
            {mainUpdates(view.checkpoints, messages.at(-1)?.createdAt).map(
              (cp) => (
                <MainUpdateLine key={cp.id} checkpoint={cp} />
              ),
            )}
            <WorkspaceActions
              actions={actions.filter((a) => !replied.has(a.executionId))}
              open={open}
              action={action}
            />
            {active && (
              <div className="agent-progress" role="status">
                <span className="pulse" />
                <span>
                  {view.delivery?.autoRetry === "running" &&
                    active.deliveryId === view.delivery.id &&
                    "Retrying automatically: "}
                  {active.progress}
                </span>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => select("activity")}
                >
                  Show activity
                </button>
              </div>
            )}
            {!active && s.status === "queued" && (
              <div className="agent-progress queued" role="status">
                <span>
                  {heldBy(state.worker) ||
                    (view.delivery?.autoRetry === "running" &&
                    recovery.step?.status === "queued"
                      ? "Retrying automatically: waiting to start."
                      : "Waiting to start.")}
                </span>
              </div>
            )}
            {pending > 1 && (
              <p className="hint">
                {pending - 1} follow-up {pending === 2 ? "message" : "messages"}{" "}
                queued
              </p>
            )}
          </div>
          {s.archivedAt && (
            <div className="archived-bar">
              <div>
                <span>This session is archived.</span>{" "}
                <small>Sending a message restores it.</small>
              </div>
              <button type="button" onClick={() => void archive(false)}>
                <Icon icon={ArchiveRestore} /> Restore
              </button>
            </div>
          )}
          {view.delivery && recovery.stopped && (
            <StoppedDelivery
              path={path}
              view={view}
              delivery={view.delivery}
              project={project}
              reviewModelSaving={reviewModelSaving}
              action={action}
            />
          )}
          <Composer
            session={s}
            action={action}
            workspace={isWorkspace}
            reviewModelSaving={reviewModelSaving}
            onAccepted={() => {
              // Sending returns to the newest message from wherever the
              // owner was reading, and stays with it as the message arrives.
              following.current = true;
              showNewest();
            }}
            onSent={() => conversation.current?.focus({ preventScroll: true })}
          />
        </section>
        <div
          className="resize"
          role="separator"
          tabIndex={0}
          aria-label="Resize workbench panels"
          aria-orientation="vertical"
          aria-valuemin={30}
          aria-valuemax={65}
          aria-valuenow={memory.width}
          aria-valuetext={`${memory.width}% supporting panel`}
          onPointerDown={(event) => {
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            dividerDrag.current = {
              x: event.clientX,
              width: memory.width,
              available: Math.max(
                1,
                event.currentTarget.parentElement!.clientWidth - 12,
              ),
            };
          }}
          onPointerMove={(event) => {
            const drag = dividerDrag.current;
            if (!drag) return;
            update({
              width: Math.max(
                30,
                Math.min(
                  65,
                  drag.width -
                    ((event.clientX - drag.x) / drag.available) * 100,
                ),
              ),
            });
          }}
          onPointerUp={(event) => {
            dividerDrag.current = null;
            event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onPointerCancel={() => {
            dividerDrag.current = null;
          }}
          onKeyDown={(event) => {
            if (
              ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
            ) {
              event.preventDefault();
              update({
                width:
                  event.key === "Home"
                    ? 65
                    : event.key === "End"
                      ? 30
                      : Math.max(
                          30,
                          Math.min(
                            65,
                            memory.width + (event.key === "ArrowLeft" ? 2 : -2),
                          ),
                        ),
              });
            }
          }}
        />
        <section
          className={`support ${memory.mobile === "panel" ? "mobile-active" : ""}`}
          aria-label="Supporting panel"
        >
          <header className="panel-tabs">
            <div
              role="tablist"
              aria-label="Supporting tools"
              onKeyDown={(event) => {
                const at = tabs.findIndex((t) => t.id === panel);
                const next =
                  event.key === "ArrowRight"
                    ? (at + 1) % tabs.length
                    : event.key === "ArrowLeft"
                      ? (at - 1 + tabs.length) % tabs.length
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? tabs.length - 1
                          : -1;
                if (next < 0) return;
                event.preventDefault();
                select(tabs[next].id);
                document.getElementById(`${tabsId}-${tabs[next].id}`)?.focus();
              }}
            >
              {tabs.map((t) => (
                <button
                  role="tab"
                  id={`${tabsId}-${t.id}`}
                  aria-selected={panel === t.id}
                  aria-controls={`${tabsId}-panel`}
                  tabIndex={panel === t.id ? 0 : -1}
                  key={t.id}
                  onClick={() => select(t.id)}
                >
                  {t.name}
                </button>
              ))}
            </div>
          </header>
          <div
            className="panel-content"
            role="tabpanel"
            id={`${tabsId}-panel`}
            aria-labelledby={`${tabsId}-${panel}`}
          >
            <Suspense fallback={<div className="loading">Opening tool…</div>}>
              {panel === "preview" && (
                <div className="preview-panel">
                  <div className="panel-toolbar">
                    <span>
                      <span
                        className={`status-dot ${e.status === "ready" ? "idle" : "paused"}`}
                      />
                      {e.status === "ready"
                        ? e.preview?.status === "starting"
                          ? "Preview starting"
                          : e.preview?.status === "failed"
                            ? "Preview unavailable"
                            : "Environment running"
                        : e.status}
                    </span>
                    {e.status === "ready" ? (
                      <>
                        <Select
                          aria-label="Preview port"
                          value={port}
                          onChange={(ev) => setPort(Number(ev.target.value))}
                        >
                          {e.definition.ports.map((p) => (
                            <option key={p} value={p}>
                              Port {p}
                            </option>
                          ))}
                        </Select>
                        <button
                          aria-label="Reload preview"
                          disabled={!!e.preview && e.preview.status !== "ready"}
                          title="Reload preview page"
                          onClick={() => void askPreview({ reload: true })}
                        >
                          <Icon icon={RotateCw} />
                        </button>
                        {(!e.preview || e.preview.status === "ready") &&
                          (e.services.find((x) => x.port === port)?.url ||
                            preview) && (
                            <a
                              className="open-tab"
                              // Entered through the workbench, which knows the
                              // owner, so no sign-in link is involved.
                              href={`/api${path}/preview/open?port=${port}`}
                              target="_blank"
                              rel="noreferrer"
                              title="Open the running application in its own tab, as when it runs locally"
                            >
                              Open in tab <Icon icon={ArrowUpRight} />
                            </a>
                          )}
                        <PopoverMenu
                          className="preview-actions"
                          popover="preview-actions-popover"
                          label="Preview actions"
                          summary={<Icon icon={MoreHorizontal} />}
                        >
                          {e.definition.refresh && (
                            <>
                              <button
                                disabled={
                                  !!s.activeExecutionId ||
                                  operationOpen(e) ||
                                  (s.writer !== null && s.writer !== "owner")
                                }
                                onClick={(event) => {
                                  closeMenu(event);
                                  void action(() =>
                                    api(path + "/environment/refresh", "POST"),
                                  );
                                }}
                              >
                                Rebuild preview
                              </button>
                              <p>
                                Build and restart the preview server. Changes
                                rebuild automatically.
                              </p>
                            </>
                          )}
                          <button
                            disabled={
                              !!e.preview && e.preview.status !== "ready"
                            }
                            onClick={() =>
                              void action(async () => {
                                const v = await api<{ url: string }>(
                                  path + "/preview/share",
                                  "POST",
                                  { port },
                                );
                                setShared(v.url);
                                await navigator.clipboard
                                  ?.writeText(v.url)
                                  .catch(() => undefined);
                              })
                            }
                          >
                            Copy share link
                          </button>
                          {shared ? (
                            <input
                              aria-label="Share link"
                              readOnly
                              value={shared}
                              onFocus={(event) => event.target.select()}
                            />
                          ) : null}
                          <p>
                            Anyone with the link can view this preview for 7
                            days, without your identity.
                          </p>
                        </PopoverMenu>
                      </>
                    ) : (
                      <button
                        onClick={() =>
                          void action(() =>
                            api(path + "/environment/prepare", "POST"),
                          )
                        }
                      >
                        {e.status === "sleeping" && e.startup
                          ? "Wake environment"
                          : "Start environment"}
                      </button>
                    )}
                  </div>
                  {previewError && (
                    <p role="alert" className="error-text preview-error">
                      {previewError}
                    </p>
                  )}
                  {previewShown &&
                  preview &&
                  (!e.preview || e.preview.status === "ready") ? (
                    <iframe
                      title="Live application preview"
                      src={preview}
                      sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
                    />
                  ) : noPreview ? (
                    <div className="empty preview-empty">
                      <div className="preview-symbol">
                        <Icon icon={Monitor} className="illustration-icon" />
                      </div>
                      <h3>No preview for this project.</h3>
                      <p>
                        {e.error ||
                          "It has no server to preview. Test results appear in Artifacts after each turn, and the terminal runs it directly."}
                      </p>
                      <div className="inline">
                        <button onClick={() => select("artifacts")}>
                          Show artifacts
                        </button>
                        <button onClick={() => select("terminal")}>
                          Open terminal
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="empty preview-empty">
                      <div className="preview-symbol">
                        <Icon icon={Monitor} className="illustration-icon" />
                      </div>
                      <h3>
                        {e.preview?.status === "starting"
                          ? "Your preview is starting."
                          : "Your application, right here."}
                      </h3>
                      <p>
                        {e.preview?.error ||
                          e.error ||
                          (e.preview?.status === "starting"
                            ? "You can keep working while the application starts."
                            : "") ||
                          "Keep a preview open while you discuss, experiment, and make changes."}
                      </p>
                      {!e.definition.start && (
                        <button onClick={setup}>Configure start command</button>
                      )}
                    </div>
                  )}
                  <footer className="preview-footer">
                    {operationOpen(e) || e.operation?.status === "failed" ? (
                      <span
                        role="status"
                        className={
                          e.operation?.status === "failed" ? "error-text" : ""
                        }
                        title={e.operation?.error}
                      >
                        {operationLine(e.operation!)}
                      </span>
                    ) : (
                      <span>
                        {e.definition.services.length
                          ? `${e.definition.services.length} backing services`
                          : "Session environment"}
                      </span>
                    )}
                    <button
                      disabled={!!s.writer || !!s.activeExecutionId}
                      onClick={() =>
                        void action(() =>
                          api(path + "/environment/sleep", "POST"),
                        )
                      }
                    >
                      Sleep
                    </button>
                  </footer>
                </div>
              )}
              {panel === "artifacts" && (
                <div className="artifacts-panel">
                  <div className="artifact-list">
                    {artifactGroups(listed).map(([group, items]) => (
                      <div
                        key={group}
                        className="artifact-group"
                        role="group"
                        aria-label={group}
                      >
                        <span className="artifact-group-name">{group}</span>
                        {items.map((a) => (
                          <button
                            key={a.id}
                            className={artifact?.id === a.id ? "active" : ""}
                            onClick={() =>
                              update({
                                artifactKey: artifactKey(a),
                                artifactVersionId: undefined,
                              })
                            }
                          >
                            <small>
                              {a.kind}
                              {a.version > 1 && ` · v${a.version}`}
                              <TestStatus artifact={a} />
                            </small>
                            {a.name}
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                  {artifact ? (
                    <ArtifactView
                      key={artifactKey(artifact)}
                      latest={artifact}
                      versions={(view.artifactIndex ?? []).filter(
                        (v) => artifactKey(v) === artifactKey(artifact),
                      )}
                      versionId={memory.artifactVersionId}
                      pick={(id) =>
                        update({
                          artifactVersionId:
                            id === artifact.id ? undefined : id,
                        })
                      }
                      state={state}
                      action={action}
                    />
                  ) : (
                    <div className="empty">
                      <h3>Results stay with the session.</h3>
                      <p>
                        Plans, documents, screenshots, reviews and test results
                        will appear here.
                      </p>
                    </div>
                  )}
                </div>
              )}
              {panel === "changes" && (
                <Changes path={path} view={view} action={action} />
              )}
              {panel === "activity" && (
                <ActivityPanel path={path} view={view} />
              )}
              {panel === "files" && (
                <Files
                  path={path}
                  session={s}
                  prepared={
                    e.status !== "new" &&
                    !(e.status === "preparing" && !e.revision)
                  }
                  memory={memory}
                  update={update}
                  action={action}
                  reviewModelSaving={reviewModelSaving}
                />
              )}
              {panel === "terminal" && (
                <div className="terminal-panel">
                  {s.writer === "owner" ? (
                    <>
                      <div className="panel-toolbar">
                        <span>Manual control · persistent shell</span>
                        <button
                          disabled={reviewModelSaving}
                          onClick={() =>
                            void action(() => api(path + "/control", "DELETE"))
                          }
                        >
                          Release control
                        </button>
                      </div>
                      {s.readOnly ? (
                        <div className="empty">
                          <h3>The read-only lock is on.</h3>
                          <p>
                            Turn off the read-only lock in Context → Advanced
                            settings to open the shell.
                          </p>
                        </div>
                      ) : (
                        <Shell sessionId={s.id} />
                      )}
                    </>
                  ) : (
                    <div className="empty">
                      <h3>Take the keyboard.</h3>
                      <p>
                        Taking control pauses the agent and creates a code
                        checkpoint before your shell opens.
                      </p>
                      <button
                        disabled={s.readOnly}
                        onClick={() =>
                          void action(() => api(path + "/control", "POST"))
                        }
                      >
                        Take manual control
                      </button>
                    </div>
                  )}
                </div>
              )}
              {panel === "context" && (
                <div className="context-panel">
                  <h3>Session context</h3>
                  <p className="hint">
                    Conversation and artifacts are retained between turns.
                    Document selection controls what is supplied next;
                    deselecting a document doesn’t erase earlier conversation
                    context.
                  </p>
                  {!isWorkspace && (
                    <>
                      <details>
                        <summary>Session environment</summary>
                        <p className="hint">
                          {e.localDefinition
                            ? `Own definition · tuned in this session by the ${e.localDefinition.by}. It keeps it when the project’s changes.`
                            : "Uses the project’s definition, and follows it when the project’s changes."}
                        </p>
                        <EnvironmentForm
                          path={path}
                          definition={e.definition}
                          validation={e.validation}
                          disabled={
                            !!s.activeExecutionId || s.writer === "delivery"
                          }
                          action={action}
                        />
                      </details>
                      {e.startup && (
                        <details>
                          <summary>Startup timings</summary>
                          <p>
                            Workspace ready after{" "}
                            {((e.startup.workspaceMs ?? 0) / 1000).toFixed(1)}{" "}
                            seconds.
                            {e.startup.previewMs !== undefined &&
                              ` Preview checked after ${(e.startup.previewMs / 1000).toFixed(1)} seconds.`}
                          </p>
                          <table>
                            <thead>
                              <tr>
                                <th>Step</th>
                                <th>Started after</th>
                              </tr>
                            </thead>
                            <tbody>
                              {e.startup.steps.map((step, index) => (
                                <tr key={index}>
                                  <td>{step.name}</td>
                                  <td>
                                    {(step.elapsedMs / 1000).toFixed(1)} s
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </details>
                      )}
                      <p className="hint">
                        {s.sourceId
                          ? project.sources.find((r) => r.id === s.sourceId)
                              ?.name
                          : "Workspace without a repository"}
                      </p>
                    </>
                  )}
                  {!isWorkspace && <ResourcePanel path={path} />}
                  <TokenUsagePanel view={view} />
                  <details>
                    <summary>Advanced settings</summary>
                    <label className="checkbox">
                      <input
                        type="checkbox"
                        disabled={
                          !!s.activeExecutionId || s.writer === "delivery"
                        }
                        checked={s.readOnly}
                        onChange={(event) =>
                          void action(() =>
                            api(path, "PATCH", {
                              readOnly: event.target.checked,
                            }),
                          )
                        }
                      />{" "}
                      Read-only lock
                    </label>
                    <p className="hint">
                      Prevent code changes, manual editing, and delivery for
                      this session across clients. Unlock it to use Build mode
                      again.
                    </p>
                  </details>
                  <details>
                    <summary>
                      {isWorkspace
                        ? "Workspace instructions"
                        : "Project instructions"}
                    </summary>
                    <Markdown
                      content={
                        project.instructions ||
                        (isWorkspace
                          ? "No Workspace instructions yet."
                          : "No project instructions yet.")
                      }
                    />
                  </details>
                  <details>
                    <summary>Documents</summary>
                    {project.documents.map((d) => (
                      <label className="checkbox" key={d.id}>
                        <input
                          type="checkbox"
                          checked={s.contextDocumentIds.includes(d.id)}
                          disabled={!!s.activeExecutionId}
                          onChange={(ev) =>
                            void action(() =>
                              api(path, "PATCH", {
                                contextDocumentIds: ev.target.checked
                                  ? [...s.contextDocumentIds, d.id]
                                  : s.contextDocumentIds.filter(
                                      (id) => id !== d.id,
                                    ),
                              }),
                            )
                          }
                        />
                        {d.name}
                      </label>
                    ))}
                  </details>
                  <details>
                    <summary>Diagnostics and logs</summary>
                    <button
                      onClick={() =>
                        void action(async () => {
                          const v = await api(path + "/diagnostics");
                          setDiagnostics(JSON.stringify(v, null, 2));
                        })
                      }
                    >
                      Refresh diagnostics
                    </button>
                    <button
                      onClick={() =>
                        void action(async () => {
                          const v = await api(path + "/logs");
                          setDiagnostics(JSON.stringify(v, null, 2));
                        })
                      }
                    >
                      Read service logs
                    </button>
                    <pre>{diagnostics}</pre>
                  </details>
                  {!isWorkspace && (
                    <details className="project-data">
                      <summary>Project data</summary>
                      <p>
                        {project.data?.savedAt
                          ? `New sessions start from data saved ${new Date(project.data.savedAt).toLocaleString()}${project.data.savedFrom === s.id ? " from this session" : ""}.`
                          : e.definition.seed
                            ? "New sessions start with empty data volumes and run the seed command."
                            : "New sessions start with empty data volumes."}{" "}
                        Sign-ins and records you set up here can become the
                        starting point for every new session.
                      </p>
                      <button
                        disabled={
                          e.status === "new" ||
                          e.status === "preparing" ||
                          (!e.definition.volumes?.length &&
                            !e.definition.services.some((x) => x.volume))
                        }
                        title="Copy this session’s data volumes as the project’s default data"
                        onClick={() => {
                          if (
                            !project.data?.savedAt ||
                            window.confirm(
                              "Replace the project’s saved data with this session’s data?",
                            )
                          )
                            void action(() =>
                              api(path + "/data/save-default", "POST"),
                            );
                        }}
                      >
                        Save as project data
                      </button>
                      <p>
                        Resetting data does not restore code. It replaces this
                        session’s database and file volumes with
                        {project.data?.savedAt
                          ? " the project data"
                          : " empty volumes"}
                        .
                      </p>
                      <button
                        className="danger"
                        disabled={!!s.writer || !!s.activeExecutionId}
                        onClick={() => {
                          if (
                            window.confirm(
                              "Replace this session’s data? Code and checkpoints are preserved.",
                            )
                          )
                            void action(() =>
                              api(path + "/data/reset", "POST"),
                            );
                        }}
                      >
                        {project.data?.savedAt
                          ? "Reset to project data"
                          : "Reset development data"}
                      </button>
                    </details>
                  )}
                  <button onClick={setup}>
                    {isWorkspace ? "Workspace setup" : "Project setup"}
                  </button>
                </div>
              )}
            </Suspense>
          </div>
          {view.delivery && (
            <div className="delivery-bar">
              <div>
                <strong>
                  {view.delivery.mode === "merge_main"
                    ? `Merge to ${baseBranch(project, s, view.delivery)}`
                    : "Requested delivery"}
                </strong>
                <span>{view.delivery.status.replaceAll("_", " ")}</span>
              </div>
              {view.delivery.prUrl && (
                <a href={view.delivery.prUrl} target="_blank" rel="noreferrer">
                  Draft PR <Icon icon={ArrowUpRight} />
                </a>
              )}
              {view.delivery.commitUrl && (
                <a
                  href={view.delivery.commitUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  View merge <Icon icon={ArrowUpRight} />
                </a>
              )}
              {mergedToMain(view) === "changed" && (
                <small>New changes since this merge.</small>
              )}
              {view.delivery.unreviewed && (
                <small>This project merges without independent review.</small>
              )}
              {view.delivery.reviewReused && (
                <small>
                  Previous independent review reused; code is unchanged.
                </small>
              )}
              {view.delivery.prNumber && (
                <PRSummary
                  path={path}
                  delivery={view.delivery}
                  action={action}
                />
              )}
              {view.delivery.checks?.map((c) => (
                <small key={c.name}>
                  {c.name}: {c.conclusion || c.status}
                </small>
              ))}
              {view.delivery.ci && <CiAfterMerge ci={view.delivery.ci} />}
            </div>
          )}
        </section>
      </div>
    </div>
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
  action: (fn: () => Promise<unknown>) => Promise<void>;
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
const percent = (rate: number | undefined) =>
  rate === undefined ? "–" : `${Math.round(rate * 100)}%`;
/** How a turn began: a fresh conversation, or how much of a resumed one the cache served. */
function turnStart(e: Pick<Execution, "usage" | "context">) {
  const opening = e.usage?.opening;
  const served =
    opening && opening.prompt
      ? percent(opening.cacheRead / opening.prompt)
      : undefined;
  const start = e.context && (e.context.resumed ? "Resumed" : "Fresh");
  const fresh = e.context?.freshStart && freshStartLabels[e.context.freshStart];
  const compacted = e.context?.conversation?.compaction && "compacted";
  return [start, fresh, served, compacted].filter(Boolean).join(" · ") || "–";
}
const formatBytes = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${Math.round(bytes / 1024 ** 2)} MB`;
// The worker samples container CPU and memory about once a minute.
function ResourcePanel({ path }: { path: string }) {
  const [report, setReport] = useState<{
    checkedAt: string;
    host: {
      cpus: number;
      load: number[];
      memoryTotalBytes: number;
      memoryAvailableBytes: number;
      swapTotalBytes?: number;
      swapFreeBytes?: number;
    };
    sessions: {
      cpuPercent: number;
      memoryBytes: number;
      containers: {
        role: string;
        cpuPercent: number;
        memoryBytes: number;
        memoryLimitBytes?: number;
      }[];
    }[];
  } | null>();
  const [error, setError] = useState("");
  function load() {
    api<{ worker?: { resources?: typeof report } }>(path + "/diagnostics")
      .then((d) => {
        setReport(d.worker?.resources ?? null);
        setError("");
      })
      .catch((e) => setError(e.message));
  }
  const own = report?.sessions[0];
  return (
    <details
      className="resource-usage"
      onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && load()}
    >
      <summary>Resource use</summary>
      {error ? (
        <p className="hint">{error}</p>
      ) : report === undefined ? (
        <p className="hint">Loading…</p>
      ) : !report ? (
        <p className="hint">
          The worker reports resource use about once a minute.
        </p>
      ) : (
        <>
          <p>
            {own
              ? `This session: ${own.cpuPercent.toFixed(1)}% CPU · ${formatBytes(own.memoryBytes)} memory.`
              : "Nothing runs for this session right now."}
          </p>
          {own && (
            <table>
              <thead>
                <tr>
                  <th>Container</th>
                  <th>CPU</th>
                  <th>Memory</th>
                </tr>
              </thead>
              <tbody>
                {own.containers.map((c, i) => (
                  <tr key={i}>
                    <td>{c.role}</td>
                    <td>{c.cpuPercent.toFixed(1)}%</td>
                    <td>
                      {formatBytes(c.memoryBytes)}
                      {c.memoryLimitBytes
                        ? ` of ${formatBytes(c.memoryLimitBytes)}`
                        : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="hint">
            Host: {report.host.cpus} CPUs, load {report.host.load.join(" / ")},{" "}
            {formatBytes(report.host.memoryAvailableBytes)} of{" "}
            {formatBytes(report.host.memoryTotalBytes)} memory available
            {report.host.swapTotalBytes
              ? `, ${formatBytes(report.host.swapFreeBytes ?? 0)} of ${formatBytes(report.host.swapTotalBytes)} swap free`
              : ", no swap"}
            . Sampled {new Date(report.checkedAt).toLocaleTimeString()}.
          </p>
          <button type="button" onClick={load}>
            Refresh
          </button>
        </>
      )}
    </details>
  );
}
function TokenUsagePanel({ view }: { view: SessionView }) {
  const runs = view.executions.filter((x) => x.usage);
  const title = view.session.titleUsage;
  const total = runs.reduce<TokenUsage | undefined>(
    (sum, x) => addUsage(sum, x.usage),
    title,
  );
  const overhead = runs
    .filter((x) => x.kind !== "turn")
    .reduce<TokenUsage | undefined>(
      (sum, x) => addUsage(sum, x.usage),
      undefined,
    );
  return (
    <details className="token-usage">
      <summary>Token usage</summary>
      {!total ? (
        <p className="hint">
          Tokens appear here after the agent finishes a turn.
        </p>
      ) : (
        <>
          <p>
            {usageLine(total)}
            {overhead &&
              ` · reviews, repairs and integrations ${percent(promptTokens(overhead) / promptTokens(total))} of input`}
            {title && ` · naming ${formatTokens(promptTokens(title))} in`}
          </p>
          <p className="hint">
            “In” counts every prompt token, including those the cache served.
            Start shows whether a turn resumed its conversation and how much of
            its first request the cache served; a resumed turn that starts with
            little cached rebuilt its conversation. Peak is the largest single
            request.
          </p>
          <table className="usage-table">
            <thead>
              <tr>
                <th>Turn</th>
                <th>Start</th>
                <th>In</th>
                <th>Cached</th>
                <th>Out</th>
                <th>Calls</th>
                <th>Peak</th>
                <th>Context</th>
              </tr>
            </thead>
            <tbody>
              {view.executions.map((x, i) =>
                x.usage ? (
                  <tr key={x.id}>
                    <td title={`${x.harness} · ${x.actualModel || x.model}`}>
                      {i + 1}. {x.kind}
                      {x.attempt > 1 ? ` ×${x.attempt}` : ""}
                    </td>
                    <td>{turnStart(x)}</td>
                    <td>{formatTokens(promptTokens(x.usage))}</td>
                    <td>{percent(cacheHitRate(x.usage))}</td>
                    <td>{formatTokens(x.usage.output)}</td>
                    <td>{x.usage.calls ?? "–"}</td>
                    <td>
                      {x.usage.peakContext === undefined
                        ? "–"
                        : formatTokens(x.usage.peakContext)}
                    </td>
                    <td>
                      {x.context
                        ? `${Math.ceil(x.context.bytes / 1024)} KB`
                        : "–"}
                    </td>
                  </tr>
                ) : null,
              )}
            </tbody>
          </table>
          <ContextBreakdown executions={view.executions} />
        </>
      )}
    </details>
  );
}
function Breakdown({
  label,
  parts,
  total = parts.reduce((sum, part) => sum + part.tokens, 0) || 1,
}: {
  label: string;
  parts: { name: string; tokens: number; estimated?: boolean }[];
  /** What the bars are a share of; by default the parts' sum. */
  total?: number;
}) {
  return (
    <ul className="breakdown" aria-label={label}>
      {parts.map((part, i) => (
        <li key={i}>
          <span className="breakdown-name" title={part.name}>
            {part.name}
          </span>
          <span className="breakdown-bar">
            <span style={{ width: `${(100 * part.tokens) / total}%` }} />
          </span>
          <span className="breakdown-tokens">
            {part.estimated ? "≈" : ""}
            {formatTokens(part.tokens)}
          </span>
        </li>
      ))}
    </ul>
  );
}
/** What one turn's context consisted of, to see where tokens go. */
function ContextBreakdown({
  executions,
}: {
  executions: SessionView["executions"];
}) {
  const turns = executions
    .map((x, i) => ({ x, label: `${i + 1}. ${x.kind}` }))
    .filter(({ x }) => x.context?.sections);
  const [chosen, setChosen] = useState<string>();
  const turn = turns.find(({ x }) => x.id === chosen) ?? turns.at(-1);
  if (!turn) return null;
  const { x } = turn;
  const log = x.context!.conversation;
  const request = conversationBreakdown(x);
  // Every turn adds one workbench prompt to the conversation.
  const earlierTurns =
    log?.parts.find(
      (p) => p.when === "earlier" && p.name === "Workbench instructions",
    )?.items ?? 0;
  const groups: [BreakdownPart["group"], string][] = [
    ["harness", "Sent with every request"],
    [
      "earlier",
      `Earlier in this conversation${earlierTurns ? `: ${earlierTurns} ${earlierTurns === 1 ? "turn" : "turns"}` : ""}${log?.compacted ? ", since the harness compacted it" : ""}`,
    ],
    ["current", "This turn"],
    ["rest", "Not in the conversation log"],
  ];
  const counted = (part: BreakdownPart) =>
    part.items && /results$|^Workbench instructions$/.test(part.name)
      ? { ...part, name: `${part.name} (×${part.items})` }
      : part;
  const file = (parts: { name: string; bytes: number }[] = []) =>
    parts.map((part) => ({
      name: part.name,
      tokens: estimateTokens(part.bytes),
      estimated: true,
    }));
  return (
    <div className="context-breakdown">
      <div className="breakdown-heading">
        <h4>Context breakdown</h4>
        <Select
          aria-label="Breakdown turn"
          value={x.id}
          onChange={(e) => setChosen(e.target.value)}
        >
          {turns
            .map((t) => (
              <option key={t.x.id} value={t.x.id}>
                {t.label}
              </option>
            ))
            .reverse()}
        </Select>
      </div>
      {request ? (
        <>
          <p>Largest request: {formatTokens(x.usage!.peakContext!)} tokens.</p>
          {groups.map(([group, heading]) => {
            const parts = request.filter((p) => p.group === group).map(counted);
            return parts.length ? (
              <div key={group} className="breakdown-group">
                <h5>{heading}</h5>
                <Breakdown
                  label={heading}
                  parts={parts}
                  total={x.usage!.peakContext!}
                />
              </div>
            ) : null;
          })}
          {!!log?.largest.length && (
            <div className="breakdown-group">
              <h5>Largest items in the conversation</h5>
              <Breakdown
                label="Largest items in the conversation"
                parts={log.largest.map((item) => ({
                  name: `${item.name}${item.when === "current" ? " · this turn" : ""}`,
                  tokens: item.tokens,
                  estimated: true,
                }))}
                total={x.usage!.peakContext!}
              />
            </div>
          )}
        </>
      ) : (
        <p className="hint">
          The harness kept no conversation log for this turn.
        </p>
      )}
      <p>
        context.json: ≈{formatTokens(estimateTokens(x.context!.bytes))} tokens
        if read in full
        {log?.parts.some(
          (p) => p.when === "current" && p.name === "Context files results",
        )
          ? ""
          : "; this turn did not read it"}
        .
      </p>
      <Breakdown
        label="context.json sections"
        parts={file(x.context!.sections)}
      />
      {!!x.context!.largest?.length && (
        <>
          <p>Largest items</p>
          <Breakdown label="Largest items" parts={file(x.context!.largest)} />
        </>
      )}
      <p className="hint">
        Read from the conversation log the harness keeps. Bars are shares of the
        largest request; ≈ marks sizes estimated at four bytes per token.
        Context files results are the agent reading /context, which holds the
        conversation, artifacts and diagnostics. Agent tool calls are the
        commands, edits and other input the agent wrote. The log has no tool
        definitions, which stay in the last part.
      </p>
    </div>
  );
}
const activityLabels: Record<Activity["kind"], string> = {
  thinking: "Thinking",
  message: "Message",
  tool: "Tool",
  output: "Output",
  error: "Error",
  event: "Event",
};
function atBottom(el: HTMLElement) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}
function ActivityPanel({ path, view }: { path: string; view: SessionView }) {
  const runs = view.executions.filter((x) => x.status !== "queued");
  const [chosen, setChosen] = useState<string>(),
    [loaded, setLoaded] = useState<{ id?: string; entries: Activity[] }>({
      entries: [],
    }),
    [expanded, setExpanded] = useState(false),
    [error, setError] = useState("");
  const run =
    runs.find((x) => x.id === chosen) ??
    runs.find((x) => x.id === view.session.activeExecutionId) ??
    runs.at(-1);
  const list = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  const entries = loaded.id === run?.id ? loaded.entries : [];
  useEffect(() => {
    if (!run) return;
    const have = loaded.id === run.id ? loaded.entries.length : 0;
    if (loaded.id === run.id && have >= (run.activityCount ?? 0)) return;
    let cancelled = false;
    api<Activity[]>(`${path}/executions/${run.id}/activity?after=${have}`).then(
      (next) => {
        if (cancelled) return;
        setError("");
        if (!next.length && loaded.id === run.id) return;
        setLoaded((current) =>
          current.id === run.id
            ? {
                id: run.id,
                entries: [
                  ...current.entries,
                  ...next.filter((a) => a.seq >= current.entries.length),
                ],
              }
            : { id: run.id, entries: next },
        );
      },
      (e) => !cancelled && setError((e as Error).message),
    );
    return () => {
      cancelled = true;
    };
  }, [path, run?.id, run?.activityCount, loaded]);
  useLayoutEffect(() => {
    if (follow.current && list.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [entries.length, run?.id]);
  return (
    <div className="activity-panel">
      <div className="panel-toolbar">
        <span>
          {run?.status === "running" && <span className="pulse" />}
          Harness activity
        </span>
        {runs.length > 0 && (
          <Select
            aria-label="Turn"
            value={run?.id}
            onChange={(e) => {
              follow.current = true;
              setChosen(e.target.value);
            }}
          >
            {runs
              .map((x, i) => (
                <option key={x.id} value={x.id}>
                  {`${i + 1}. ${x.kind} · ${x.harness} · ${x.status} · ${new Date(
                    x.createdAt,
                  ).toLocaleTimeString(undefined, {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}`}
                </option>
              ))
              .reverse()}
          </Select>
        )}
        <button type="button" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Collapse all" : "Expand all"}
        </button>
      </div>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {run?.usage && (
        <p className="activity-usage">
          {usageLine(run.usage)} · start {turnStart(run)}
        </p>
      )}
      <div
        className="activity-list"
        ref={list}
        onScroll={(e) => {
          follow.current = atBottom(e.currentTarget);
        }}
      >
        {!run ? (
          <p className="hint">
            Everything the agent reports while it works appears here: its
            reasoning, tool calls, command output and errors.
          </p>
        ) : !entries.length ? (
          <p className="hint">
            {run.status === "running"
              ? "Waiting for the harness to report activity…"
              : "No activity was recorded for this turn."}
          </p>
        ) : (
          entries.map((a) => {
            const heading = (
              <>
                <span className="activity-kind">{activityLabels[a.kind]}</span>
                <span className="activity-title">{a.title}</span>
                <time dateTime={a.createdAt}>
                  {new Date(a.createdAt).toLocaleTimeString()}
                </time>
              </>
            );
            return a.detail && a.detail !== a.title ? (
              <details
                key={`${a.id}-${expanded}`}
                open={expanded}
                className={`activity-entry activity-${a.kind}`}
              >
                <summary>{heading}</summary>
                <pre>{a.detail}</pre>
              </details>
            ) : (
              <div key={a.id} className={`activity-entry activity-${a.kind}`}>
                <div className="activity-summary">{heading}</div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
type ViewCheckpoint = SessionView["checkpoints"][number];
/** Checkpoints where the session followed its default branch, between two times. */
function mainUpdates(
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
function MainUpdateLine({ checkpoint }: { checkpoint: ViewCheckpoint }) {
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
function MainChip({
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
function ChangeSummary({ view }: { view: SessionView }) {
  const summary = view.summary;
  if (!summary)
    return (
      <section className="change-summary empty" aria-label="Change summary">
        <p>No summary yet. The agent writes one after its first code change.</p>
      </section>
    );
  const latest = view.checkpoints.at(-1);
  const label = view.checkpoints.findLast(
    (cp) => cp.revision === summary.revision,
  )?.label;
  return (
    <section className="change-summary" aria-label="Change summary">
      <header>
        <span>Summary</span>
        <small>
          {label ? `Updated after “${label}” · ` : ""}
          {new Date(summary.createdAt).toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}{" "}
          · v{summary.version}
        </small>
      </header>
      {latest && latest.revision !== summary.revision && (
        <p className="stale">
          Summary may be out of date — code changed since it was written.
        </p>
      )}
      <div className="artifact-content">
        <Markdown content={summary.content} />
      </div>
    </section>
  );
}
/**
 * How an open delivery can be recovered once the step it waits on has stopped:
 * an interrupted step resumes, and a stopped delivery retries or is cancelled.
 */
function deliveryRecovery(view: SessionView) {
  const d = view.delivery;
  if (!d || ["merged", "closed"].includes(d.status)) return {};
  const steps = view.executions.filter((e) => e.deliveryId === d.id);
  const step = steps.at(-1);
  // The server blocks such a delivery once the worker reconciles it.
  const stalled =
    ["integrating", "reviewing", "repairing"].includes(d.status) &&
    !steps.some((e) => e.status === "queued" || e.status === "running");
  const stopped =
    stalled || d.status === "blocked" || d.status === "awaiting_input";
  return {
    step,
    stalled,
    stopped,
    interrupted: stopped && step?.status === "paused" ? step : undefined,
    cancellable: stopped && !d.prNumber && !d.conflictPaths?.length,
    // The failure the session shows is the delivery's: its card speaks for it.
    ownsFailure:
      stopped &&
      view.executions.filter((e) => e.status !== "queued").at(-1)
        ?.deliveryId === d.id,
  };
}
/** Whether the owner can retry the session's stopped delivery right now. */
function canRetryDelivery(view: SessionView) {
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
function StoppedDelivery({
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
  action: (fn: () => Promise<unknown>) => Promise<void>;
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
              Resume {recovery.interrupted.kind}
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
function mergedToMain(view: SessionView) {
  const d = view.delivery;
  if (d?.mode !== "merge_main" || d.status !== "merged" || !d.revision) return;
  return view.environment.revision === d.revision ? "current" : "changed";
}
/** A menu that closes on Escape, a press or focus outside it, or a choice. */
function PopoverMenu({
  label,
  summary,
  className,
  popover = "menu-popover",
  children,
}: {
  label: string;
  summary: ReactNode;
  className: string;
  popover?: string;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null),
    [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => {
      if (menu.current) menu.current.open = false;
    };
    const press = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) close();
    };
    // A press in the preview frame reaches only the window, as a blur.
    document.addEventListener("pointerdown", press);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", press);
      window.removeEventListener("blur", close);
    };
  }, [open]);
  return (
    <details
      ref={menu}
      className={className}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onBlur={(event) => {
        // Safari does not focus a pressed button, so a press on a choice blurs
        // the menu towards nothing; only focus moving elsewhere closes it.
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && event.currentTarget.open) {
          // Handled here, so it does not also move focus to the message.
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary aria-label={label} title={label}>
        {summary}
      </summary>
      <div className={popover}>{children}</div>
    </details>
  );
}
const closeMenu = (event: { currentTarget: HTMLElement }) => {
  event.currentTarget.closest("details")!.open = false;
};
/** Whether the session can be reviewed, delivered or merged right now. */
function deliveryState(view: SessionView, project: Project) {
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
function ReviewActions({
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
  action: (fn: () => Promise<unknown>) => Promise<void>;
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
const archiveBlocked =
  "Stop the running turn and release control before archiving";
/** Whether the session can merge to its base branch now, and if not, why. */
function mergeAvailability(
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
function DeliveryActions({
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
  action: (fn: () => Promise<unknown>) => Promise<void>;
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
// Kinds the panel lists. Attachments belong to messages, the summary to
// Changes, and diffs are read live there.
const isResult = (a: Pick<Artifact, "kind">) =>
  !["attachment", "summary", "diff"].includes(a.kind);
const artifactKey = (a: Pick<Artifact, "artifactId">) => a.artifactId;
const isDeliverable = (a: Pick<Artifact, "kind">) =>
  ["plan", "document", "screenshot"].includes(a.kind);
/** The exit code a recorded test run reports, if it reports one. */
function exitCode(a: Pick<ViewArtifact, "kind" | "content" | "exitCode">) {
  if (a.kind !== "test") return undefined;
  return (
    a.exitCode ??
    (a.content === undefined ? undefined : testExitCode(a.content))
  );
}
/** Deliverables and evidence, newest first. */
function artifactGroups(listed: ViewArtifact[]) {
  const newest = listed.slice().reverse();
  return (
    [
      ["Deliverables", newest.filter(isDeliverable)],
      ["Evidence", newest.filter((a) => !isDeliverable(a))],
    ] as const
  ).filter(([, items]) => items.length);
}
function TestStatus({
  artifact,
}: {
  artifact: Pick<ViewArtifact, "kind" | "content" | "exitCode">;
}) {
  const code = exitCode(artifact);
  if (code === undefined) return null;
  return code === 0 ? (
    <span className="test-status passed"> · Passed</span>
  ) : (
    <span className="test-status failed"> · Failed</span>
  );
}
/** Results a turn published, linked from its reply. */
function Published({
  versions,
  show,
}: {
  versions: ArtifactVersion[];
  show: (v: ArtifactVersion) => void;
}) {
  const latest = [
    ...new Map(versions.map((v) => [artifactKey(v), v])).values(),
  ];
  if (!latest.length) return null;
  return (
    <div className="message-artifacts" aria-label="Published results">
      {latest.map((v) => (
        <button key={v.id} type="button" onClick={() => show(v)}>
          {v.name}
          {v.version > 1 && ` v${v.version}`}
        </button>
      ))}
    </div>
  );
}
/** The bytes of one artifact version; images load from here, not the view. */
const artifactContentUrl = (id: string) =>
  `/api/artifacts/${encodeURIComponent(id)}/content`;
// Recently read versions. Content never changes for a version id, so going
// back to a result shows it at once; only a few stay, since they may be long.
const readVersions = new Map<string, Artifact>();
function rememberVersion(a: Artifact) {
  readVersions.delete(a.id);
  readVersions.set(a.id, a);
  for (const id of readVersions.keys())
    if (readVersions.size > 12) readVersions.delete(id);
  return a;
}
/**
 * One result with its version picker. The view carries only small text, so
 * other content (long documents, older versions) loads when shown, and images
 * load straight from their content URL.
 */
function ArtifactView({
  latest,
  versions,
  versionId,
  pick,
  state,
  action,
}: {
  latest: ViewArtifact;
  versions: ArtifactVersion[];
  versionId?: string;
  pick: (id: string) => void;
  state: State;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const chosen =
    versionId &&
    versionId !== latest.id &&
    versions.some((v) => v.id === versionId)
      ? versionId
      : latest.id;
  const shown = versions.find((v) => v.id === chosen) ?? latest;
  const image = binaryArtifact(shown);
  const inline =
    chosen === latest.id && latest.content !== undefined
      ? (latest as Artifact)
      : undefined;
  const [read, setRead] = useState<Artifact | null>();
  useEffect(() => {
    if (image || inline) return setRead(undefined);
    let current = true;
    const known = readVersions.get(chosen);
    setRead(known);
    if (!known)
      api<Artifact>(`/artifacts/${chosen}`).then(
        (a) => current && setRead(rememberVersion(a)),
        () => current && setRead(null),
      );
    return () => {
      current = false;
    };
  }, [chosen, image, !!inline]);
  // The latest version's record can change (a proposal gets applied), so the
  // view's copy of it wins over what was read; only its content is taken.
  const artifact: Artifact | null | undefined =
    inline ??
    (read && chosen === latest.id
      ? { ...read, ...latest, content: read.content }
      : read);
  const listedVersions = versions.some((v) => v.id === latest.id)
    ? versions
    : [...versions, latest];
  return (
    <div className="artifact-content">
      <header className="artifact-header">
        <h3>{artifact?.name ?? shown.name}</h3>
        {listedVersions.length > 1 ? (
          <select
            aria-label="Version"
            value={chosen}
            onChange={(ev) => pick(ev.target.value)}
          >
            {listedVersions
              .slice()
              .reverse()
              .map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.version}
                  {v.id === latest.id ? " (latest)" : ""} ·{" "}
                  {shortDate(v.createdAt)}
                </option>
              ))}
          </select>
        ) : (
          <small>
            v{latest.version} · {shortDate(latest.createdAt)}
          </small>
        )}
        {chosen === latest.id ? (
          <TestStatus artifact={latest} />
        ) : (
          artifact && <TestStatus artifact={artifact} />
        )}
      </header>
      {image ? (
        <img key={chosen} alt={shown.name} src={artifactContentUrl(chosen)} />
      ) : artifact === undefined ? (
        <p className="artifact-note">Loading this version…</p>
      ) : artifact === null ? (
        <p className="artifact-note">This version couldn’t be loaded.</p>
      ) : (
        <ArtifactBody
          key={artifact.id}
          artifact={artifact}
          state={state}
          action={action}
        />
      )}
    </div>
  );
}
function ArtifactBody({
  artifact,
  state,
  action,
}: {
  artifact: Artifact;
  state: State;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  return binaryArtifact(artifact) ? (
    <img alt={artifact.name} src={artifactContentUrl(artifact.id)} />
  ) : artifact.kind === "review" ? (
    <Review content={artifact.content} />
  ) : isThemeArtifact(artifact) ? (
    <ThemeArtifact content={artifact.content} />
  ) : isProposal(artifact) ? (
    <Proposal artifact={artifact} state={state} action={action} />
  ) : artifact.mime === "text/markdown" ? (
    <Markdown content={artifact.content} />
  ) : (
    <pre>{artifact.content}</pre>
  );
}
const shortDate = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
function Changes({
  path,
  view,
  action,
}: {
  path: string;
  view: SessionView;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  // The live diff, read again whenever a turn ends or the code moves.
  const [diff, setDiff] = useState<string | null>();
  useEffect(() => {
    let current = true;
    api<{ content: string }>(path + "/diff").then(
      (d) => current && setDiff(d.content),
      () => current && setDiff((d) => d ?? null),
    );
    return () => {
      current = false;
    };
  }, [
    path,
    view.session.activeExecutionId,
    view.environment.revision,
    view.checkpoints.at(-1)?.id,
  ]);
  return (
    <div className="changes-panel">
      <div className="panel-toolbar">
        <span>Session changes</span>
        <button
          onClick={() =>
            void action(async () => {
              const d = await api<{ content: string | null }>(path + "/diff");
              setDiff(d.content);
            })
          }
        >
          Refresh
        </button>
      </div>
      <ChangeSummary view={view} />
      {diff ? (
        <FileDiff content={diff} />
      ) : (
        <pre className="diff">
          {diff === undefined
            ? "Loading changes…"
            : diff === null
              ? "Couldn’t read the current changes. Refresh to try again."
              : "No changes captured yet."}
        </pre>
      )}
      <details className="checkpoints">
        <summary>Code checkpoints ({view.checkpoints.length})</summary>
        <button
          disabled={!!view.session.activeExecutionId}
          onClick={() =>
            void action(() =>
              api(path + "/checkpoints", "POST", { label: "Owner checkpoint" }),
            )
          }
        >
          Create checkpoint
        </button>
        {view.checkpoints
          .slice()
          .reverse()
          .map((cp) => (
            <div key={cp.id}>
              <span title={cp.label}>
                {cp.label}
                {cp.update && <em className="checkpoint-tag">main</em>}
                <small>
                  {new Date(cp.createdAt).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}{" "}
                  · {cp.revision.slice(0, 8)}
                </small>
              </span>
              <button
                disabled={view.session.writer !== "owner"}
                onClick={() =>
                  void action(() =>
                    api(path + `/checkpoints/${cp.id}/restore`, "POST"),
                  )
                }
              >
                Restore code
              </button>
            </div>
          ))}
      </details>
    </div>
  );
}
/** Results drawn at once: a checkout lists up to 3000 files, and a search
 *  narrows them. */
const fileResultLimit = 200;
/**
 * Finds and opens a session file. The field shows the open file until it is
 * focused; its results drop down beneath it, file name matches first, with
 * the ignored-files filter at their foot.
 */
function FilePicker({
  files,
  file,
  showIgnored,
  onShowIgnored,
  onPick,
}: {
  files: string[];
  file?: string;
  showIgnored: boolean;
  onShowIgnored: (show: boolean) => void;
  onPick: (file: string) => void;
}) {
  const listId = useId(),
    input = useRef<HTMLInputElement>(null),
    [open, setOpen] = useState(false),
    // Unset while the field shows the open file rather than a search.
    [query, setQuery] = useState<string>(),
    [active, setActive] = useState(0);
  const matches = useMemo(() => {
    const needle = (query || "").trim().toLowerCase();
    if (!needle) return files;
    const named: string[] = [],
      foldered: string[] = [];
    for (const f of files) {
      const lower = f.toLowerCase();
      if (!lower.includes(needle)) continue;
      (lower.slice(lower.lastIndexOf("/") + 1).includes(needle)
        ? named
        : foldered
      ).push(f);
    }
    return [...named, ...foldered];
  }, [files, query]);
  const shown = matches.slice(0, fileResultLimit),
    index = Math.min(active, shown.length - 1);
  useEffect(() => {
    if (open && index >= 0)
      document
        .getElementById(`${listId}-${index}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [listId, open, index]);
  // A long path shows its file name, which is at its end.
  useLayoutEffect(() => {
    if (!open && input.current) input.current.scrollLeft = 1e6;
  }, [open, file]);
  function close() {
    setOpen(false);
    setQuery(undefined);
    setActive(0);
  }
  function pick(f: string) {
    close();
    input.current?.blur();
    onPick(f);
  }
  return (
    <div
      className="file-picker"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) close();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        // While it holds a search, Escape clears it before closing the list.
        e.preventDefault();
        if (query) {
          setQuery("");
          setActive(0);
        } else setOpen(false);
        input.current?.focus();
      }}
    >
      <Icon icon={Search} />
      <input
        ref={input}
        role="combobox"
        aria-label="Find a file"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          open && index >= 0 ? `${listId}-${index}` : undefined
        }
        placeholder="Find a file…"
        spellCheck={false}
        autoComplete="off"
        value={query ?? file ?? ""}
        onFocus={(e) => {
          e.currentTarget.select();
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!open) return setOpen(true);
            if (!shown.length) return;
            setActive(
              (index + (e.key === "ArrowDown" ? 1 : -1) + shown.length) %
                shown.length,
            );
          } else if (e.key === "Enter" && open && shown[index]) {
            e.preventDefault();
            pick(shown[index]);
          }
        }}
      />
      {open && (
        <div
          className="file-picker-popover"
          // Keep focus in the search while clicking a row or the filter, so
          // the list stays open where clicks do not focus (Safari).
          onMouseDown={(e) => e.preventDefault()}
        >
          <ul id={listId} role="listbox" aria-label="Session files">
            {shown.map((f, i) => {
              const slash = f.lastIndexOf("/");
              return (
                <li
                  key={f}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-label={f}
                  aria-selected={i === index}
                  className={f === file ? "current" : undefined}
                  onMouseMove={() => i !== index && setActive(i)}
                  onClick={() => pick(f)}
                >
                  <span>{f.slice(slash + 1)}</span>
                  {slash > 0 && <small>{f.slice(0, slash)}</small>}
                </li>
              );
            })}
          </ul>
          {!shown.length && (
            <p className="file-picker-note">
              {files.length ? "No matching files." : "No files yet."}
            </p>
          )}
          {matches.length > shown.length && (
            <p className="file-picker-note">
              {matches.length - shown.length} more; keep typing to narrow them.
            </p>
          )}
          <label className="checkbox">
            <input
              type="checkbox"
              checked={showIgnored}
              onChange={(e) => onShowIgnored(e.target.checked)}
            />
            Show ignored files
          </label>
        </div>
      )}
    </div>
  );
}
function Files({
  path,
  session: s,
  prepared,
  memory,
  update,
  action,
  reviewModelSaving = false,
}: {
  path: string;
  session: Session;
  /** The session's checkout exists once its environment was first prepared. */
  prepared: boolean;
  memory: WorkbenchMemory;
  update: (v: Partial<WorkbenchMemory>) => void;
  action: (fn: () => Promise<unknown>) => Promise<void>;
  reviewModelSaving?: boolean;
}) {
  const [files, setFiles] = useState<string[]>([]),
    [file, setFile] = useState<{
      path: string;
      content: string;
      version: string;
    }>(),
    [content, setContent] = useState(""),
    [fileError, setFileError] = useState("");
  useEffect(() => {
    if (!prepared) return;
    void api<string[]>(
      path + "/files?includeIgnored=" + (memory.showIgnored === true),
    )
      .then((v) => {
        setFiles(v);
        setFileError("");
      })
      .catch((e) => setFileError(e.message));
  }, [path, s.writer, memory.showIgnored, prepared]);
  useEffect(() => {
    // Going back to no chosen file shows none, not the last one opened.
    if (!memory.file) {
      setFile(undefined);
      setContent("");
      return;
    }
    if (!prepared) return;
    if (file?.path === memory.file && file.version === "missing") return;
    // A file chosen meanwhile, or none, wins over this one arriving late.
    let chosen = true;
    void api<{ path: string; content: string; version: string }>(
      path + "/file?path=" + encodeURIComponent(memory.file),
    )
      .then((v) => {
        if (!chosen) return;
        setFile(v);
        setContent(localStorage.getItem(`file:${s.id}:${v.path}`) ?? v.content);
        setFileError("");
      })
      .catch((e) => chosen && setFileError(e.message));
    return () => {
      chosen = false;
    };
  }, [memory.file, prepared]);
  if (!prepared)
    return (
      <div className="files-panel">
        <p className="hint">
          This session is not prepared yet. Its files appear once its first turn
          starts.
        </p>
      </div>
    );
  return (
    <div className="files-panel">
      <div className="panel-toolbar">
        <FilePicker
          files={files}
          file={memory.file}
          showIgnored={memory.showIgnored || false}
          onShowIgnored={(showIgnored) => update({ showIgnored })}
          onPick={(file) => update({ file })}
        />
        <button
          aria-label="New file"
          onClick={() => {
            const name = window.prompt("New file path");
            if (name) {
              setFiles([...files, name]);
              setFile({ path: name, content: "", version: "missing" });
              setContent("");
              update({ file: name });
            }
          }}
          disabled={s.writer !== "owner"}
        >
          <Icon icon={Plus} />
        </button>
        {s.writer === "owner" ? (
          <button
            disabled={reviewModelSaving}
            onClick={() => void action(() => api(path + "/control", "DELETE"))}
          >
            Release
          </button>
        ) : (
          <button
            disabled={s.readOnly}
            onClick={() => void action(() => api(path + "/control", "POST"))}
          >
            Take control
          </button>
        )}
      </div>
      {fileError && <p className="error-text">{fileError}</p>}
      {file ? (
        <>
          <CodeEditor
            key={file.path + ":" + s.writer}
            content={content}
            readOnly={s.writer !== "owner"}
            onChange={(v) => {
              setContent(v);
              localStorage.setItem(`file:${s.id}:${file.path}`, v);
            }}
          />
          <div className="panel-toolbar">
            <span>
              {content !== file.content ? "Unsaved draft" : "Saved"} ·{" "}
              {file.path}
            </span>
            <button
              disabled={s.writer !== "owner"}
              onClick={() =>
                void action(async () => {
                  const v = await api<{
                    path: string;
                    content: string;
                    version: string;
                  }>(path + "/file", "PUT", {
                    path: file.path,
                    content,
                    version: file.version,
                  });
                  setFile(v);
                  // An edit typed during the save stays stored and unsaved.
                  const key = `file:${s.id}:${file.path}`;
                  if (localStorage.getItem(key) === content)
                    localStorage.removeItem(key);
                })
              }
            >
              Save file
            </button>
            <button
              onClick={() =>
                void action(async () => {
                  const v = await api<{
                    path: string;
                    content: string;
                    version: string;
                  }>(path + "/file?path=" + encodeURIComponent(file.path));
                  // Reload discards only the edit shown when it was asked
                  // for; one typed since, even in a later panel, stays on top.
                  const key = `file:${s.id}:${file.path}`;
                  if (localStorage.getItem(key) === content)
                    localStorage.removeItem(key);
                  setFile(v);
                  setContent(localStorage.getItem(key) ?? v.content);
                })
              }
            >
              Reload
            </button>
          </div>
        </>
      ) : (
        <div className="empty">
          <h3>Source, when you need it.</h3>
          <p>Find a file above to inspect it. Take control to edit.</p>
        </div>
      )}
    </div>
  );
}

/** What became of the owner's latest save of this definition to the project. */
function SaveValidation({
  validation,
  onFlag,
  disabled,
}: {
  validation?: DefinitionValidation;
  onFlag: () => void;
  disabled: boolean;
}) {
  if (!validation) return null;
  if (validation.status === "running")
    return (
      <p className="hint">
        Validating: setup, start and the test command run before the project
        default changes.
      </p>
    );
  if (validation.status === "passed")
    return (
      <p className="hint">
        Saved as the project default: setup, start and the test command passed.
      </p>
    );
  if (validation.status === "flagged")
    return (
      <p className="hint warning">
        Saved as the project default, flagged: {validation.reason}
      </p>
    );
  return (
    <div className="save-validation">
      <p className="hint warning">
        Not saved to the project:{" "}
        {validation.step ? `${validation.step} failed` : "validation failed"}
        {validation.exitCode !== undefined &&
          ` (exit code ${validation.exitCode})`}
        . The agent is fixing it in this session and saves it once it passes.
      </p>
      {validation.output && (
        <details>
          <summary>Failure output</summary>
          <pre className="code-input">{validation.output}</pre>
        </details>
      )}
      <button type="button" disabled={disabled} onClick={onFlag}>
        Save anyway (flagged)
      </button>
    </div>
  );
}

function EnvironmentForm({
  path,
  definition,
  validation,
  disabled,
  action,
}: {
  path: string;
  definition: EnvironmentDefinition;
  validation?: DefinitionValidation;
  disabled: boolean;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const [value, setValue] = useState(JSON.stringify(definition, null, 2));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        // The definition is proven in the session before the project saves it.
        void action(() =>
          api(path + "/environment", "PATCH", {
            definition: JSON.parse(value),
            saveProject: true,
          }),
        );
      }}
    >
      <label>
        Environment definition
        <textarea
          className="code-input"
          rows={14}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={disabled}
        />
      </label>
      <button disabled={disabled}>Save and prepare</button>
      <p className="hint">
        Prepares the session with this definition and runs its test command. It
        becomes the project default only when setup, start and the test pass;
        otherwise the agent fixes it. Code and data volumes remain available.
      </p>
      <SaveValidation
        validation={validation}
        disabled={disabled}
        onFlag={() =>
          void action(() =>
            api(path + "/environment", "PATCH", {
              definition: JSON.parse(value),
              saveProject: true,
              flag: {},
            }),
          )
        }
      />
      <p className="hint">
        Set <code>refresh</code> to a build command for applications without hot
        reload. Changes then rebuild and restart the preview while keeping
        services and data. Set <code>testOnTurn: true</code> to run the full
        test command after every edit; otherwise the agent chooses targeted
        checks. Watching development servers can set{" "}
        <code>refreshOnPrepare: false</code>
        to skip the initial build while retaining explicit rebuilds. To reuse
        installed dependencies across sessions, set <code>setupCache</code> with
        tracked input files and ignored directories, for example{" "}
        <code>
          {
            '{"inputs":["package.json","package-lock.json"],"directories":["node_modules"]}'
          }
        </code>
        . Cached setup must have no other required per-session side effects.
      </p>
    </form>
  );
}
