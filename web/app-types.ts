import type { OperationsHealth } from "../contract/operations.ts";
import type {
  AutomationView,
  GitHubConnectionState,
  HarnessCatalog,
  HarnessLoginState,
  ListedSession,
  Model,
  Project,
  ProviderQuota,
  LimitNotice,
  RecentMerge,
  SessionView,
  Settings,
  SnippetName,
  TurnMode,
} from "../shared/types.ts";

export type State = {
  projects: Project[];
  sessions: ListedSession[];
  merges?: RecentMerge[];
  /** What the owner was last told about each provider's limit. */
  limitNotices?: LimitNotice[];
  settings: Settings;
  /** What new sessions start with now: Settings' default, or the balanced one. */
  defaultModel: Model;
  /** What a first review now would run on in a session without a review model. */
  defaultReviewModel: Model;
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
  /** Enabled schedules that aren't running, and why. */
  automationsAttention?: {
    automationId: string;
    name: string;
    since: string;
    message: string;
  }[];
  /** The owner's snippets, by name, for completing {{ as it is typed. */
  snippets?: SnippetName[];
  /** An installation that updates itself, as its owner chooses. */
  host?: {
    /** The revision the application runs. */
    revision?: string;
    /** The release it is, when it follows releases. */
    version?: string;
    /** The local launcher updates it, rather than a host's updater. */
    local: boolean;
    follow: "releases" | "main";
    /** Installs updates by itself, not only on Update now. */
    automatic: boolean;
    paused: boolean;
    /** Update now was pressed and the updater has not picked it up yet. */
    requested: boolean;
  };
};

export type HostUpdate = {
  status:
    | "running"
    | "current"
    | "updated"
    | "skipped"
    | "failed"
    | "available"
    | "waiting";
  revision: string;
  message: string;
  at: string;
  /** The session started to fix a failed update. */
  sessionId?: string;
};

/**
 * The header only speaks when there is something to do: reload, install an
 * update or look at a failure. Settings → System shows everything else about an update.
 */
export function showsHostUpdate(
  update: HostUpdate,
  seen: string,
  /** The release this page loaded and the updater behind it, if hosted. */
  page: { revision?: string; hosted: boolean },
) {
  if (update.at === seen) return false;
  if (["running", "current", "waiting"].includes(update.status)) return false;
  // A local launcher's skip needs its checkout looked at.
  if (update.status === "skipped" && page.hosted) return false;
  // This page already loaded that release, so it has nothing to reload.
  if (update.status === "updated" && update.revision === page.revision)
    return false;
  return true;
}

export type Panel =
  | "preview"
  | "artifacts"
  | "changes"
  | "files"
  | "terminal"
  | "activity"
  | "context";

export type Memory = {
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

export type WorkbenchMemory = Omit<Memory, "draft" | "mode">;

export type ComposerMemory = { draft: string; mode: TurnMode };

export const defaults: Memory = {
  draft: "",
  panel: "preview",
  scroll: 0,
  width: 48,
  mobile: "conversation",
};

export const readMemory = (id: string, panel: Panel = "preview"): Memory => {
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

export const uuid = () => crypto.randomUUID();

// Unless the owner picks a mode, project work starts in Plan and the Workspace,
// whose actions need a Build turn, starts in Build.
export const defaultMode = (workspace: boolean): TurnMode =>
  workspace ? "build" : "plan";

// What the owner wrote and chose in the launcher survives closing it until it starts a session.
export type NewSessionDraft = {
  prompt?: string;
  mode?: TurnMode;
  model?: Model;
  reviewModel?: Model;
  projectId?: string;
  sourceId?: string;
};

export const draftKey = "new-session-draft";

export const readDraft = (): NewSessionDraft => {
  try {
    return JSON.parse(localStorage.getItem(draftKey) || "{}");
  } catch {
    return {};
  }
};

export type LaunchRequest = {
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
export const recentKey = "recent-sessions",
  lastProjectKey = "last-project";

export const readRecent = (): string[] => {
  try {
    const ids = JSON.parse(localStorage.getItem(recentKey) || "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
};

/** No snippets yet: one empty list, so completion keeps its identity. */
export const noSnippets: SnippetName[] = [];

export function isPlanOnlySession(
  view: SessionView,
  project: Project,
): boolean {
  const { session: s, environment: e } = view;
  const isWorkspace = !!project.scope;
  const isOrchestrate = !!s.orchestrate;
  const hasCodeChanges =
    (!!e.revision && e.revision !== e.baseRevision) ||
    view.checkpoints.some((cp) =>
      cp.baseRevision
        ? cp.revision !== cp.baseRevision
        : cp.revision !== e.baseRevision,
    );
  return (
    !isWorkspace &&
    !isOrchestrate &&
    !hasCodeChanges &&
    !view.executions.some(
      (x) => x.editable || x.kind !== "turn" || x.reviewAndFix,
    ) &&
    !view.delivery &&
    !s.writer &&
    e.status !== "ready" &&
    e.status !== "preparing" &&
    !e.services.length &&
    !(
      e.operation &&
      (e.operation.status === "queued" || e.operation.status === "running")
    )
  );
}

export type ActionRunner = (fn: () => Promise<unknown>) => Promise<void>;
