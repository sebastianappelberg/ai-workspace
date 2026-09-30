import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useId,
  cloneElement,
  type FormEvent,
  type ReactNode,
  type ReactElement,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  WorkspaceState,
  Project,
  WorkItem,
  Conversation,
  Document,
  Settings,
  Repository,
  Run,
  GitHubConnectionState,
  HarnessCatalog,
  Effort,
  SourceRef,
  Artifact,
  PlanQuestion,
  ModelChoice,
  ModelChoices,
  SettingsRole,
} from "../shared/types";
import {
  harnessModels,
  efforts,
  effortNames,
  settingsRole,
  type Harness,
} from "../shared/models";
import {
  workBlocker,
  continueProblem,
  outputTail,
  stopReason,
  type Blocker,
} from "../shared/blockers";
import { parseReport, reviewFindings, type Report } from "../shared/reports";
import { archiveProblem, associatedWorkRuns } from "../shared/work-archive";
import { checkingWait } from "../shared/pull-requests";

type View =
  | "overview"
  | "conversations"
  | "documents"
  | "work"
  | "operations"
  | "attention"
  | "settings";
type Modal =
  | "project"
  | "editProject"
  | "conversation"
  | "document"
  | "work"
  | "editWork"
  | "monitor"
  | "repository"
  | "wrap"
  | "revision"
  | null;
const label = (value: string) => value.replaceAll("_", " ");
const date = (value?: string) =>
  value
    ? new Date(value).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "No observation yet";
const conversationTurnLabel = (
  messages: WorkspaceState["messages"],
  conversationId: string,
) =>
  `Turn ${messages.filter((message) => message.conversationId === conversationId && message.role === "assistant").length}`;
function GitHubConnectionCard({
  connection,
  busy,
  submit,
}: {
  connection: GitHubConnectionState;
  busy: boolean;
  submit: (path: string, values: unknown) => Promise<unknown>;
}) {
  const [error, setError] = useState("");
  const connecting = ["connecting", "awaiting_authorization"].includes(
    connection.status,
  );
  const connected = connection.status === "connected";
  async function action(name: "connect" | "disconnect") {
    setError("");
    try {
      await submit(`/api/github/${name}`, {});
    } catch (failure) {
      setError((failure as Error).message);
    }
  }
  return (
    <section className="github-connection" aria-label="GitHub connection">
      <div className="github-connection-heading">
        <div>
          <h3>
            {connected
              ? `GitHub connected as ${connection.login}`
              : "GitHub access"}
          </h3>
          <p className="quiet">
            {connected
              ? "Private cloning and pull requests use this account. Retry any repository setup that was waiting for access."
              : "Connect your GitHub account for private repositories and pull requests."}
          </p>
        </div>
        <button
          className="secondary"
          disabled={busy}
          onClick={() =>
            void action(connected || connecting ? "disconnect" : "connect")
          }
        >
          {connected
            ? "Disconnect GitHub"
            : connecting
              ? "Cancel connection"
              : "Connect GitHub"}
        </button>
      </div>
      {connection.status === "connecting" && (
        <p role="status">Requesting a GitHub authorization code…</p>
      )}
      {connection.status === "awaiting_authorization" && (
        <div className="github-authorization">
          <p>Copy this one-time code, then authorize GitHub CLI on GitHub:</p>
          <code aria-label="GitHub authorization code">
            {connection.userCode}
          </code>
          <a
            className="button"
            href="https://github.com/login/device"
            target="_blank"
            rel="noreferrer"
          >
            Authorize on GitHub ↗
          </a>
          <p className="quiet">
            Waiting for your approval. This page updates automatically.
          </p>
        </div>
      )}
      {(connection.message || error) && (
        <p role="alert">{error || connection.message}</p>
      )}
    </section>
  );
}
function RepositoryCard({
  repository,
  run,
  workerOnline,
  busy,
  submit,
  sources,
}: {
  repository: Repository;
  run?: Run;
  workerOnline: boolean;
  busy: boolean;
  submit: (path: string, values: unknown) => Promise<unknown>;
  sources: SourceHandlers;
}) {
  const [error, setError] = useState("");
  const ready = repository.setupStatus === "ready";
  const resumable = run && ["paused", "failed"].includes(run.status);
  const status = ready ? "ready" : run?.status || "queued";
  async function action(path: string, values: unknown) {
    setError("");
    try {
      await submit(path, values);
    } catch (failure) {
      setError((failure as Error).message);
    }
  }
  return (
    <article className="repository-card">
      <div className="section-heading">
        <h3>{repository.name}</h3>
        <Badge value={status} />
      </div>
      <p>
        <a href={repository.remote} target="_blank" rel="noreferrer">
          {repository.remote}
        </a>
        {repository.defaultBranch ? ` · ${repository.defaultBranch}` : ""}
      </p>
      {!ready && run?.status === "queued" && (
        <p className="quiet">
          {!workerOnline
            ? "Waiting for the execution worker. Setup will start when it connects."
            : "Waiting for an execution slot."}
        </p>
      )}
      {run?.status === "running" && (
        <p role="status">
          Cloning the repository and detecting its default branch…
        </p>
      )}
      {resumable && (
        <>
          <p className="prose">
            {run.output ||
              "Setup was interrupted. The checkout has been preserved."}
          </p>
          <div className="button-row">
            <button
              className="secondary"
              disabled={busy}
              onClick={() => void action(`/api/runs/${run.id}/resume`, {})}
            >
              Retry setup
            </button>
            <SourceActions
              source={{ kind: "repository", id: repository.id }}
              busy={busy}
              handlers={sources}
            />
          </div>
        </>
      )}
      {run && (
        <details>
          <summary>Setup run details</summary>
          <p className="quiet">
            {run.harness === "system"
              ? "System clone · no model used"
              : `${run.harness} · model: ${run.actualModel || run.model}`}
          </p>
        </details>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}
function Badge({ value }: { value: string }) {
  return <span className={`badge badge-${value}`}>{label(value)}</span>;
}
type Source = Pick<SourceRef, "kind" | "id">;
type SourceHandlers = Record<"fix" | "ask" | "copy", (source: Source) => void>;
/** The same three ways to act on anything that failed, wherever it appears. */
function SourceActions({
  source,
  busy,
  handlers,
}: {
  source: Source;
  busy: boolean;
  handlers: SourceHandlers;
}) {
  return (
    <div className="source-actions">
      <button
        className="secondary"
        disabled={busy}
        title="Create a work item with this context and start planning"
        onClick={() => handlers.fix(source)}
      >
        Fix
      </button>
      <button
        className="text-button"
        disabled={busy}
        onClick={() => handlers.ask(source)}
      >
        Ask agent
      </button>
      <button
        className="text-button"
        disabled={busy}
        onClick={() => handlers.copy(source)}
      >
        Copy context
      </button>
    </div>
  );
}
function SourceList({ sources }: { sources?: SourceRef[] }) {
  if (!sources?.length) return null;
  return (
    <div className="source-list">
      <span className="eyebrow">FROM</span>
      {sources.map((source) => (
        <details key={`${source.kind}-${source.id}`}>
          <summary>
            {source.title}{" "}
            <small>
              {label(source.kind)} · captured {date(source.capturedAt)}
            </small>
          </summary>
          <pre>{source.evidence}</pre>
        </details>
      ))}
    </div>
  );
}
const elapsed = (since: string, until: number) => {
  const seconds = Math.max(0, Math.floor((until - Date.parse(since)) / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
};
function RunActivity({ run }: { run: Run }) {
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const steps = run.progress?.steps ?? [];
  const current = !run.agentStarted
    ? "Preparing the workspace"
    : steps.at(-1) || "Thinking";
  const earlier = steps.slice(-4, -1);
  const hidden = (run.progress?.total ?? 0) - earlier.length - 1;
  return (
    <div className="run-activity">
      {hidden > 0 && (
        <p className="run-activity-earlier">
          {hidden} earlier {hidden === 1 ? "step" : "steps"}
        </p>
      )}
      <ol>
        {earlier.map((step, index) => (
          <li key={`${index}-${step}`}>{step}</li>
        ))}
        <li className="run-activity-current" role="status">
          <span className="run-activity-pulse" aria-hidden="true" />
          {current}…
          {run.startedAt && <small>{elapsed(run.startedAt, clock)}</small>}
        </li>
      </ol>
    </div>
  );
}
function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-mark">◇</span>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}
function Field({
  label: title,
  children,
  hint,
}: {
  label: string;
  children: ReactElement<{ id?: string; "aria-describedby"?: string }>;
  hint?: string;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{title}</label>
      {cloneElement(children, {
        id,
        "aria-describedby": hint ? `${id}-hint` : undefined,
      })}
      {hint && <small id={`${id}-hint`}>{hint}</small>}
    </div>
  );
}
function Dialog({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button
          className="icon-button"
          aria-label="Close dialog"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function App() {
  const [state, setState] = useState<WorkspaceState>();
  const [authRequired, setAuthRequired] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [view, setView] = useState<View>("overview");
  const [selected, setSelected] = useState("");
  const [workFilter, setWorkFilter] = useState<"active" | "archived">("active");
  const [modal, setModal] = useState<Modal>(null);
  const [toast, setToast] = useState("");
  const [token, setToken] = useState("");
  const [notificationStatus, setNotificationStatus] = useState(
    typeof Notification === "undefined"
      ? "unsupported"
      : Notification.permission,
  );
  const observed = useRef<Set<string> | null>(null);
  // A GitHub authorization completes outside the workspace; check it often.
  const githubPending = useRef(false);
  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/state", {
        credentials: "same-origin",
      });
      if (response.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!response.ok)
        throw new Error(
          "The workspace could not be reached. Trying again shortly.",
        );
      const next = (await response.json()) as WorkspaceState;
      setState(next);
      githubPending.current = ["connecting", "awaiting_authorization"].includes(
        next.github?.status,
      );
      setAuthRequired(false);
      const unread = next.attention.filter(
        (item) => !item.readAt && !item.resolvedAt,
      );
      if (
        observed.current &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted"
      ) {
        for (const item of unread)
          if (!observed.current.has(`${item.id}:${item.updatedAt}`))
            new Notification(item.title, {
              body: item.detail.slice(0, 180),
              tag: item.id,
            });
      }
      observed.current = new Set(
        next.attention.map((item) => `${item.id}:${item.updatedAt}`),
      );
    } catch (failure) {
      setError(String((failure as Error).message));
    }
  }, []);
  useEffect(() => {
    void refresh();
    // The server nudges on every change; bursts collapse into one refresh.
    let pending: number | undefined;
    let last = Date.now();
    const nudge = () => {
      pending ??= window.setTimeout(() => {
        pending = undefined;
        last = Date.now();
        void refresh();
      }, 200);
    };
    const events =
      typeof EventSource === "undefined"
        ? undefined
        : new EventSource("/api/events");
    events?.addEventListener("changed", nudge);
    events?.addEventListener("open", nudge);
    // Polling covers a stream that is unavailable or reconnecting.
    const timer = window.setInterval(() => {
      const live = events?.readyState === EventSource.OPEN;
      if (!live || githubPending.current || Date.now() - last > 30_000) nudge();
    }, 5000);
    return () => {
      events?.close();
      clearInterval(timer);
      clearTimeout(pending);
    };
  }, [refresh]);
  useEffect(() => {
    if (state && !projectId) setProjectId(state.projects[0]?.id ?? "");
  }, [state, projectId]);
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(""), 4500);
      return () => clearTimeout(timer);
    }
  }, [toast]);
  async function mutate(
    path: string,
    body: unknown,
    method = "POST",
  ): Promise<any> {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(path, {
        method,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error || `Request failed (${response.status})`);
      await refresh();
      return result;
    } catch (failure) {
      setError((failure as Error).message);
      throw failure;
    } finally {
      setBusy(false);
    }
  }
  function go(next: View, id = "") {
    if (next === "work")
      setWorkFilter(
        id && state?.workItems.find((item) => item.id === id)?.archivedAt
          ? "archived"
          : "active",
      );
    setView(next);
    setSelected(id);
    setError("");
  }
  const sources: SourceHandlers = {
    fix: (source) =>
      void mutate("/api/work-items", { sources: [source], start: "plan" })
        .then((item) => {
          setProjectId(item.projectId);
          go("work", item.id);
          setToast(
            item.notice ||
              (!item.created
                ? "Opened the existing fix"
                : item.status === "planning"
                  ? "Fix created; planning started"
                  : "Fix drafted"),
          );
        })
        .catch(() => {}),
    ask: (source) =>
      void mutate("/api/conversations", { sources: [source] })
        .then((conversation) => {
          setProjectId(conversation.projectId);
          go("conversations", conversation.id);
        })
        .catch(() => {}),
    copy: (source) =>
      void fetch(
        `/api/sources/${source.kind}/${encodeURIComponent(source.id)}`,
        { credentials: "same-origin" },
      )
        .then(async (response) => {
          const result = await response.json();
          if (!response.ok) throw new Error(result.error);
          await navigator.clipboard.writeText(result.markdown);
          setToast("Context copied");
        })
        .catch((failure) =>
          setError(`Copy failed: ${(failure as Error).message}`),
        ),
  };
  const workAction = (id: string, action: string) =>
    void mutate(`/api/work-items/${id}/actions`, { action }).catch(() => {});
  const continueRun: ContinueHandler = async (runId, choice) => {
    const next = await mutate(`/api/runs/${runId}/continue-with`, choice);
    setToast(`Continuing with ${next.harness} · ${next.model}`);
  };
  const clearModel =
    (kind: "work-items" | "conversations", id: string): ClearModelHandler =>
    async (role) => {
      await mutate(`/api/${kind}/${id}/model-choices/${role}`, {}, "DELETE");
      setToast(`${label(role)} uses Settings again`);
    };
  function switchProject(id: string) {
    setProjectId(id);
    go("overview");
  }
  const project = state?.projects.find((item) => item.id === projectId);
  // Plan chats live in their work item, not in the conversation list.
  const conversations =
    state?.conversations.filter(
      (item) =>
        item.projectId === projectId &&
        !item.workItemId &&
        !state.workItems.some((work) => work.conversationId === item.id),
    ) ?? [];
  const documents =
    state?.documents.filter((item) => item.projectId === projectId) ?? [];
  const work =
    state?.workItems.filter(
      (item) => item.projectId === projectId && !item.archivedAt,
    ) ?? [];
  const visibleWork =
    state?.workItems.filter(
      (item) =>
        item.projectId === projectId &&
        !!item.archivedAt === (workFilter === "archived"),
    ) ?? [];
  const monitors =
    state?.monitors.filter((item) => item.projectId === projectId) ?? [];
  const attention = state?.attention.filter((item) => !item.resolvedAt) ?? [];
  const unread = attention.filter((item) => !item.readAt).length;
  const conversation = conversations.find((item) => item.id === selected);
  const replying = !!state?.runs.some(
    (r) =>
      r.conversationId === selected && ["queued", "running"].includes(r.status),
  );
  const document = documents.find((item) => item.id === selected);
  const workItem = visibleWork.find((item) => item.id === selected);
  const titles: Record<View, string> = {
    overview: project?.name ?? "Your workspace",
    conversations: "Conversations",
    documents: "Documents",
    work: workFilter === "archived" ? "Archived work" : "Work items",
    operations: "Operations",
    attention: "Needs your attention",
    settings: "Workspace settings",
  };
  const subtitles: Record<View, string> = {
    overview: "A little perspective. A clear next step.",
    conversations: "Room to think, explore, and make a decision.",
    documents: "The context worth carrying forward.",
    work: "From an agreed plan to a reviewed result.",
    operations: "What is running, what changed, and what needs care.",
    attention: "Decisions and changes across your projects.",
    settings: "Your models, review limits, and execution capacity.",
  };
  if (authRequired)
    return (
      <div className="login">
        <div className="brand-symbol">w.</div>
        <span className="eyebrow">YOUR PERSONAL WORKSPACE</span>
        <h1>
          A home for
          <br />
          work in progress.
        </h1>
        <p>Keep the conversation, the decisions, and the work together.</p>
        <a className="button" href="/auth/github">
          Continue with GitHub <span>↗</span>
        </a>
        <small>Private by design. One workspace, one account.</small>
      </div>
    );
  if (!state)
    return (
      <div className="loading">
        <div className="brand-symbol">w.</div>
        <p>{error || "Opening your workspace…"}</p>
        {error && (
          <button
            onClick={() => {
              setError("");
              void refresh();
            }}
          >
            Try again
          </button>
        )}
      </div>
    );
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a
          href="#"
          className="brand"
          onClick={(e) => {
            e.preventDefault();
            go("overview");
          }}
        >
          <span className="brand-symbol">w.</span>
          <span>
            workspace
            <span className="brand-subtitle">A PLACE FOR PROGRESS</span>
          </span>
        </a>
        <button
          className="capture"
          onClick={() => {
            setProjectId("everyday");
            setModal("conversation");
          }}
        >
          <span>＋</span> Capture a thought <kbd>↗</kbd>
        </button>
        <button
          className={`nav-item ${view === "attention" ? "active" : ""}`}
          onClick={() => go("attention")}
        >
          <span className="nav-icon">◉</span>Attention
          {unread > 0 && <span className="count">{unread}</span>}
        </button>
        <div className="nav-section">
          <span>YOUR PROJECTS</span>
          <button
            className="icon-button"
            aria-label="Create project"
            onClick={() => setModal("project")}
          >
            ＋
          </button>
        </div>
        <div className="project-list">
          {state.projects.map((item) => (
            <button
              key={item.id}
              className={`project-link ${item.id === projectId ? "selected" : ""}`}
              onClick={() => switchProject(item.id)}
            >
              <i style={{ background: item.color || "#638275" }} />
              {item.name}
            </button>
          ))}
        </div>
        <div className="sidebar-divider" />
        <nav aria-label="Project navigation">
          {(
            [
              ["overview", "⌂", "Overview"],
              ["conversations", "◌", "Conversations"],
              ["documents", "▤", "Documents"],
              ["work", "✓", "Work items"],
              ["operations", "⌁", "Operations"],
            ] as const
          ).map(([id, icon, title]) => (
            <button
              key={id}
              className={`nav-item ${view === id ? "active" : ""}`}
              onClick={() => go(id)}
            >
              <span className="nav-icon">{icon}</span>
              {title}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="worker-status">
            <i className={state.workerOnline ? "online" : ""} />
            {state.workerOnline
              ? "Execution worker online"
              : "Execution worker offline"}
          </div>
          <button
            className={`nav-item ${view === "settings" ? "active" : ""}`}
            onClick={() => go("settings")}
          >
            <span className="avatar">
              {state.user.login.slice(0, 1).toUpperCase()}
            </span>
            <span>{state.user.login}</span>
            <span className="settings-icon">⚙</span>
          </button>
        </div>
      </aside>
      <main>
        <div className="topbar">
          <span>
            PERSONAL WORKSPACE{" "}
            <span className="breadcrumb">
              /{" "}
              {view === "attention" || view === "settings"
                ? "Workspace"
                : project?.name}
            </span>
          </span>
          <span className="today">
            {new Date().toLocaleDateString(undefined, {
              weekday: "short",
              month: "short",
              day: "numeric",
            })}
          </span>
        </div>
        <div className="main-content">
          <header className="page-heading">
            <div>
              <span className="eyebrow">
                {view === "overview"
                  ? "PROJECT OVERVIEW"
                  : view === "attention"
                    ? "ACROSS YOUR WORKSPACE"
                    : (project?.name ?? "YOUR WORKSPACE")}
              </span>
              <h1>{titles[view]}</h1>
              <p>{subtitles[view]}</p>
            </div>
            <div className="heading-action">
              {view === "overview" && project && (
                <button
                  className="secondary"
                  onClick={() => setModal("editProject")}
                >
                  Edit project
                </button>
              )}
              {view === "conversations" && (
                <button onClick={() => setModal("conversation")}>
                  ＋ Conversation
                </button>
              )}
              {view === "documents" && (
                <button onClick={() => setModal("document")}>
                  ＋ Document
                </button>
              )}
              {view === "work" &&
                (workFilter === "archived" ? (
                  <button className="secondary" onClick={() => go("work")}>
                    Back to work items
                  </button>
                ) : (
                  <>
                    <details className="work-more">
                      <summary
                        aria-label="More work item options"
                        title="More work item options"
                      >
                        ⋯
                      </summary>
                      <div className="work-more-menu">
                        <button
                          onClick={(event) => {
                            event.currentTarget
                              .closest("details")
                              ?.removeAttribute("open");
                            setWorkFilter("archived");
                            setSelected("");
                          }}
                        >
                          View archived work
                        </button>
                      </div>
                    </details>
                    <button onClick={() => setModal("work")}>
                      ＋ Work item
                    </button>
                  </>
                ))}
              {view === "operations" && (
                <button onClick={() => setModal("monitor")}>＋ Monitor</button>
              )}
            </div>
          </header>
          {error && (
            <div className="error" role="alert">
              <span>{error}</span>
              <button
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => setError("")}
              >
                ×
              </button>
            </div>
          )}
          {view === "overview" && (
            <>
              <section className="direction">
                <div>
                  <span className="eyebrow">THE DIRECTION</span>
                  <h2>
                    {project?.direction || "Give this project a direction."}
                  </h2>
                  <p>
                    {project?.description ||
                      "A project holds your ideas, decisions, and the work that follows."}
                  </p>
                </div>
                <span className="direction-art" aria-hidden="true">
                  ↗
                </span>
              </section>
              <div className="stat-grid">
                <button onClick={() => go("work")}>
                  <span>Work in motion</span>
                  <strong>
                    {
                      work.filter(
                        (item) =>
                          !["draft", "delivered", "closed", "failed"].includes(
                            item.status,
                          ),
                      ).length
                    }
                  </strong>
                  <small>
                    {work.filter((item) => item.status === "delivered").length}{" "}
                    delivered
                  </small>
                </button>
                <button onClick={() => go("documents")}>
                  <span>Living documents</span>
                  <strong>{documents.length}</strong>
                  <small>Decisions with a history</small>
                </button>
                <button onClick={() => go("operations")}>
                  <span>Observed health</span>
                  <strong>
                    {monitors.length
                      ? `${monitors.filter((item) => item.status === "healthy").length}/${monitors.length}`
                      : "—"}
                  </strong>
                  <small>
                    {monitors.length
                      ? "Monitors reporting healthy"
                      : "No monitors registered"}
                  </small>
                </button>
              </div>
              <div className="overview-grid">
                <section className="panel">
                  <div className="section-heading">
                    <h2>Current work</h2>
                    <button className="text-button" onClick={() => go("work")}>
                      View all ↗
                    </button>
                  </div>
                  {work.length ? (
                    work
                      .slice()
                      .reverse()
                      .slice(0, 4)
                      .map((item) => (
                        <button
                          className="list-row"
                          key={item.id}
                          onClick={() => go("work", item.id)}
                        >
                          <div>
                            <h3>{item.title}</h3>
                            <p>{date(item.updatedAt)}</p>
                          </div>
                          <Badge value={item.status} />
                        </button>
                      ))
                  ) : (
                    <Empty title="A clear space to begin">
                      Create a work item when an idea is ready to become a plan.
                    </Empty>
                  )}
                </section>
                <section className="panel">
                  <div className="section-heading">
                    <h2>Recent conversations</h2>
                    <button
                      className="text-button"
                      onClick={() => go("conversations")}
                    >
                      View all ↗
                    </button>
                  </div>
                  {conversations.length ? (
                    conversations
                      .slice()
                      .reverse()
                      .slice(0, 4)
                      .map((item) => (
                        <button
                          className="list-row"
                          key={item.id}
                          onClick={() => go("conversations", item.id)}
                        >
                          <div>
                            <h3>{item.title}</h3>
                            <p>
                              {item.wrappedAt
                                ? "Wrapped into a document"
                                : date(item.updatedAt)}
                            </p>
                          </div>
                          <span>↗</span>
                        </button>
                      ))
                  ) : (
                    <Empty title="Start with a conversation">
                      Explore an idea, ask a question, or capture something for
                      later.
                    </Empty>
                  )}
                </section>
              </div>
              {!!project?.links.length && (
                <section className="panel resources">
                  <div className="section-heading">
                    <h2>Related resources</h2>
                  </div>
                  {project.links.map((link) => (
                    <a
                      className="artifact-link"
                      href={link.url}
                      key={link.url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {link.label} ↗
                    </a>
                  ))}
                </section>
              )}
              <section className="panel resources">
                <div className="section-heading">
                  <h2>Connected repositories</h2>
                  <button
                    className="text-button"
                    onClick={() => setModal("repository")}
                  >
                    ＋ Add repository
                  </button>
                </div>
                <GitHubConnectionCard
                  connection={state.github || { status: "disconnected" }}
                  busy={busy}
                  submit={mutate}
                />
                {state.repositories
                  .filter((item) => item.projectId === projectId)
                  .map((item) => (
                    <RepositoryCard
                      key={item.id}
                      repository={item}
                      run={state.runs
                        .filter((r) => r.repositoryId === item.id)
                        .at(-1)}
                      workerOnline={state.workerOnline}
                      busy={busy}
                      submit={mutate}
                      sources={sources}
                    />
                  ))}
                {!state.repositories.some(
                  (item) => item.projectId === projectId,
                ) && (
                  <p className="quiet">
                    Connect a repository to give approved work a place to
                    happen.
                  </p>
                )}
              </section>
            </>
          )}
          {view === "conversations" && (
            <div className="split-view">
              <section className="item-list">
                {conversations
                  .slice()
                  .reverse()
                  .map((item) => (
                    <button
                      className={`item-card ${item.id === selected ? "selected" : ""}`}
                      key={item.id}
                      onClick={() => setSelected(item.id)}
                    >
                      <h3>{item.title}</h3>
                      <p>
                        {item.wrappedAt
                          ? "↗ Document created"
                          : "Open conversation"}
                      </p>
                      <small>
                        {date(item.updatedAt)}
                        <span className="item-card-turn-count">
                          {" "}
                          · {conversationTurnLabel(state.messages, item.id)}
                        </span>
                      </small>
                    </button>
                  ))}
                {!conversations.length && (
                  <Empty title="Space to think">
                    Start your first conversation.
                  </Empty>
                )}
              </section>
              <section className="detail-panel">
                {conversation ? (
                  <>
                    <div className="detail-heading">
                      <div>
                        <h2>{conversation.title}</h2>
                        <small>
                          {conversation.wrappedAt
                            ? "Wrapped " + date(conversation.wrappedAt)
                            : "Project conversation"}{" "}
                          ·{" "}
                          {conversationTurnLabel(
                            state.messages,
                            conversation.id,
                          )}
                        </small>
                      </div>
                      <div className="heading-actions">
                        <button
                          className="secondary"
                          disabled={
                            busy || !!conversation.wrappedAt || replying
                          }
                          title="Ask the agent to draft a work item from this conversation"
                          onClick={() => {
                            void mutate(
                              `/api/conversations/${selected}/messages`,
                              { content: "Turn this into a work item." },
                            ).catch(() => {});
                          }}
                        >
                          Make work item
                        </button>
                        <button
                          className="secondary"
                          disabled={!!conversation.wrappedAt}
                          onClick={() => setModal("wrap")}
                        >
                          Wrap up ↗
                        </button>
                      </div>
                    </div>
                    <SourceList sources={conversation.sources} />
                    <ModelChoiceList
                      choices={conversation.modelChoices}
                      busy={busy}
                      onClear={clearModel("conversations", conversation.id)}
                    />
                    <p className="quiet conversation-diagnostics">
                      The agent can see this project's recent failures and
                      monitoring evidence.{" "}
                      <a
                        href={`/api/projects/${encodeURIComponent(projectId)}/diagnostics`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        View diagnostics ↗
                      </a>
                    </p>
                    <div className="messages">
                      {state.messages
                        .filter((item) => item.conversationId === selected)
                        .map((item) => (
                          <article
                            className={`message message-${item.role}`}
                            key={item.id}
                            id={`message-${item.id}`}
                          >
                            <span className="message-author">
                              {item.role === "user" ? "You" : "Workspace"}{" "}
                              <small>{date(item.createdAt)}</small>
                            </span>
                            <Markdown text={item.content} />
                            {item.workItemIds?.map((id) => {
                              const draft = state.workItems.find(
                                (work) => work.id === id,
                              );
                              return (
                                draft && (
                                  <div className="work-chip" key={id}>
                                    <button
                                      className="text-button"
                                      onClick={() => go("work", id)}
                                    >
                                      ◆ {draft.title}
                                    </button>
                                    <Badge
                                      value={
                                        draft.archivedAt
                                          ? "Archived"
                                          : draft.status
                                      }
                                    />
                                    {!draft.archivedAt &&
                                      draft.status === "draft" && (
                                        <>
                                          <button
                                            className="secondary"
                                            disabled={busy}
                                            onClick={() =>
                                              workAction(id, "plan")
                                            }
                                          >
                                            Plan
                                          </button>
                                          <button
                                            className="secondary"
                                            disabled={busy}
                                            onClick={() =>
                                              workAction(id, "implement")
                                            }
                                          >
                                            Implement directly
                                          </button>
                                        </>
                                      )}
                                  </div>
                                )
                              );
                            })}
                          </article>
                        ))}
                      {!state.messages.some(
                        (item) => item.conversationId === selected,
                      ) && (
                        <Empty title="What is on your mind?">
                          Explore the project’s direction or work through a
                          specific question.
                        </Empty>
                      )}
                      {state.runs
                        .filter(
                          (item) =>
                            item.conversationId === selected &&
                            ["queued", "running", "paused", "failed"].includes(
                              item.status,
                            ),
                        )
                        .slice(-1)
                        .map((run) =>
                          run.status === "running" ? (
                            <article
                              className="message message-assistant message-live"
                              key={run.id}
                            >
                              {run.progress?.reply && (
                                <Markdown text={run.progress.reply} />
                              )}
                              <RunActivity run={run} />
                            </article>
                          ) : (
                            <div className="run-notice" key={run.id}>
                              <Badge value={run.status} />{" "}
                              {run.status === "queued"
                                ? state.workerOnline
                                  ? "Waiting for an execution slot."
                                  : "Waiting for the execution worker."
                                : run.output ||
                                  run.checkpoint ||
                                  label(run.role)}
                              {["paused", "failed"].includes(run.status) && (
                                <button
                                  className="secondary"
                                  disabled={busy}
                                  onClick={() => {
                                    void mutate(
                                      `/api/runs/${run.id}/resume`,
                                      {},
                                    ).catch(() => {});
                                  }}
                                >
                                  Resume response
                                </button>
                              )}
                              {["paused", "failed"].includes(run.status) && (
                                <SourceActions
                                  source={{ kind: "run", id: run.id }}
                                  busy={busy}
                                  handlers={sources}
                                />
                              )}
                              {canContinueElsewhere(run, state) && (
                                <ContinueWith
                                  run={run}
                                  state={state}
                                  busy={busy}
                                  onContinue={continueRun}
                                />
                              )}
                            </div>
                          ),
                        )}
                    </div>
                    {!conversation.wrappedAt && (
                      <button
                        className="text-button respond-button"
                        disabled={busy}
                        onClick={() => {
                          void mutate(
                            `/api/conversations/${selected}/respond`,
                            {},
                          ).catch(() => {});
                        }}
                      >
                        Ask for a response
                      </button>
                    )}
                    <MessageComposer
                      busy={busy || !!conversation.wrappedAt || replying}
                      onSend={async (content) => {
                        await mutate(
                          `/api/conversations/${selected}/messages`,
                          { content },
                        );
                      }}
                    />
                  </>
                ) : (
                  <Empty title="Follow a thread">
                    Choose a conversation or start something new.
                  </Empty>
                )}
              </section>
            </div>
          )}
          {view === "documents" && (
            <div className="split-view">
              <section className="item-list">
                {documents
                  .slice()
                  .reverse()
                  .map((item) => (
                    <button
                      className={`item-card ${item.id === selected ? "selected" : ""}`}
                      key={item.id}
                      onClick={() => setSelected(item.id)}
                    >
                      <h3>{item.title}</h3>
                      <p>Revision {item.revision}</p>
                      <small>{date(item.updatedAt)}</small>
                    </button>
                  ))}
                {!documents.length && (
                  <Empty title="Keep what matters">
                    Write a document or wrap up a conversation.
                  </Empty>
                )}
              </section>
              <section className="detail-panel">
                {document ? (
                  <DocumentDetail
                    key={document.id}
                    document={document}
                    state={state}
                    onEdit={() => setModal("revision")}
                    onSource={(id) => {
                      const message = state.messages.find(
                        (item) => item.id === id,
                      );
                      if (message) {
                        go("conversations", message.conversationId);
                        setTimeout(
                          () =>
                            window.document
                              .getElementById(`message-${id}`)
                              ?.scrollIntoView({ behavior: "smooth" }),
                          100,
                        );
                      }
                    }}
                  />
                ) : (
                  <Empty title="Context that stays with you">
                    Choose a document to read its latest revision and sources.
                  </Empty>
                )}
              </section>
            </div>
          )}
          {view === "work" && (
            <div className="split-view">
              <section className="item-list">
                {visibleWork
                  .slice()
                  .reverse()
                  .map((item) => (
                    <button
                      className={`item-card ${item.id === selected ? "selected" : ""}`}
                      key={item.id}
                      onClick={() => setSelected(item.id)}
                    >
                      <Badge
                        value={item.archivedAt ? "Archived" : item.status}
                      />
                      <h3>{item.title}</h3>
                      <p>
                        {workHint(item, state) ||
                          item.description.slice(0, 100)}
                      </p>
                      <small>{date(item.updatedAt)}</small>
                    </button>
                  ))}
                {!visibleWork.length && (
                  <Empty
                    title={
                      workFilter === "archived"
                        ? "No archived work"
                        : "Make room for progress"
                    }
                  >
                    {workFilter === "archived"
                      ? "Archived items retain their plans, discussion and run history."
                      : "Describe an outcome and shape the plan with the planner before implementation begins."}
                  </Empty>
                )}
              </section>
              <section className="detail-panel">
                {workItem ? (
                  <WorkDetail
                    sources={sources}
                    key={workItem.id}
                    item={workItem}
                    onEdit={() => setModal("editWork")}
                    onPreview={async (id) => {
                      const result = await mutate(
                        `/api/artifacts/${id}/preview`,
                        {},
                      );
                      window.open(result.url, "_blank", "noopener,noreferrer");
                    }}
                    state={state}
                    busy={busy}
                    onContinue={continueRun}
                    onClearModel={clearModel("work-items", workItem.id)}
                    onArchive={async () => {
                      if (
                        !window.confirm(
                          `Archive “${workItem.title}”? Its plan, discussion, evidence and run history will remain available from Work items → More → View archived work.`,
                        )
                      )
                        return;
                      await mutate(`/api/work-items/${workItem.id}/actions`, {
                        action: "archive",
                      });
                      setSelected("");
                      setToast("Work item archived");
                    }}
                    onAction={async (action, feedback, options) => {
                      await mutate(`/api/work-items/${selected}/actions`, {
                        action,
                        feedback,
                        ...options,
                      });
                      if (!["message", "address_findings"].includes(action))
                        setToast("Work item updated");
                    }}
                  />
                ) : (
                  <Empty title="One thoughtful step at a time">
                    Choose a work item to see its plan, reviews and pull
                    request.
                  </Empty>
                )}
              </section>
            </div>
          )}
          {view === "operations" && (
            <>
              <div className="info-note">
                HTTP endpoints are checked every five minutes. Two consecutive
                failures open an incident. Process and job reports retain their
                output for review.
              </div>
              <div className="monitor-grid">
                {monitors.map((monitor) => (
                  <article className="panel monitor-card" key={monitor.id}>
                    <div className="section-heading">
                      <span className="eyebrow">
                        {monitor.kind === "http"
                          ? "HTTP ENDPOINT"
                          : monitor.kind === "job"
                            ? "SCHEDULED JOB"
                            : "PROCESS HEARTBEAT"}
                      </span>
                      <Badge value={monitor.status} />
                    </div>
                    <h2>{monitor.name}</h2>
                    <SourceActions
                      source={{ kind: "monitor", id: monitor.id }}
                      busy={busy}
                      handlers={sources}
                    />
                    <p className="mono overflow">
                      {monitor.url ||
                        (monitor.schedule
                          ? `${monitor.schedule} · ${monitor.timezone}`
                          : `Expected every ${monitor.intervalSeconds}s`)}
                    </p>
                    <dl>
                      <div>
                        <dt>Last observed</dt>
                        <dd>{date(monitor.lastObservedAt)}</dd>
                      </div>
                      <div>
                        <dt>Last success</dt>
                        <dd>{date(monitor.lastSuccessAt)}</dd>
                      </div>
                      {monitor.nextExpectedAt && (
                        <div>
                          <dt>Next expected</dt>
                          <dd>{date(monitor.nextExpectedAt)}</dd>
                        </div>
                      )}
                      <div>
                        <dt>Grace / maximum runtime</dt>
                        <dd>
                          {monitor.graceSeconds}s / {monitor.maxRuntimeSeconds}s
                        </dd>
                      </div>
                    </dl>
                    <details>
                      <summary>Observation history</summary>
                      {state.observations
                        .filter((item) => item.monitorId === monitor.id)
                        .slice()
                        .reverse()
                        .slice(0, 20)
                        .map((item) => (
                          <div className="observation" key={item.id}>
                            <strong>{label(item.event)}</strong>
                            <small>
                              {date(item.createdAt)}
                              {item.statusCode
                                ? ` · HTTP ${item.statusCode}`
                                : ""}
                            </small>
                            <pre>{item.output || "No output reported."}</pre>
                          </div>
                        ))}
                      {!state.observations.some(
                        (item) => item.monitorId === monitor.id,
                      ) && (
                        <p className="quiet">
                          Waiting for the first observation.
                        </p>
                      )}
                    </details>
                  </article>
                ))}
              </div>
              {!monitors.length && (
                <section className="panel">
                  <Empty title="Know how your project is doing">
                    Register a web endpoint, process heartbeat, or scheduled
                    job.
                  </Empty>
                </section>
              )}
              <section className="panel gap-panel">
                <div className="section-heading">
                  <h2>Observation gaps</h2>
                  <span className="quiet">Workspace-wide</span>
                </div>
                {state.gaps.length ? (
                  state.gaps
                    .slice()
                    .reverse()
                    .map((gap) => (
                      <div className="list-row" key={gap.id}>
                        <div>
                          <h3>{gap.reason}</h3>
                          <p>
                            {date(gap.start)} →{" "}
                            {gap.end ? date(gap.end) : "Ongoing"}
                          </p>
                        </div>
                        <Badge value={gap.end ? "resolved" : "unknown"} />
                      </div>
                    ))
                ) : (
                  <p className="quiet">
                    No recorded deployment gaps. Status during downtime cannot
                    be observed.
                  </p>
                )}
              </section>
            </>
          )}
          {view === "attention" && (
            <>
              <div className="attention-toolbar">
                <span>
                  {unread} unread · {attention.length} open
                </span>
                <button
                  className="secondary"
                  disabled={
                    notificationStatus === "unsupported" ||
                    notificationStatus === "granted"
                  }
                  onClick={async () => {
                    setNotificationStatus(
                      await Notification.requestPermission(),
                    );
                  }}
                >
                  {notificationStatus === "granted"
                    ? "Notifications enabled"
                    : notificationStatus === "denied"
                      ? "Notifications blocked in browser"
                      : notificationStatus === "unsupported"
                        ? "Notifications unavailable"
                        : "Enable browser notifications"}
                </button>
              </div>
              <section className="panel">
                {attention
                  .slice()
                  .reverse()
                  .map((item) => (
                    <article
                      className={`attention-row ${item.readAt ? "" : "unread"}`}
                      key={item.id}
                    >
                      <span className="attention-dot" />
                      <div>
                        <span className="eyebrow">
                          {
                            state.projects.find(
                              (project) => project.id === item.projectId,
                            )?.name
                          }{" "}
                          · {label(item.kind)}
                        </span>
                        <h3>{item.title}</h3>
                        <p className="prose">{item.detail}</p>
                        <small>{date(item.updatedAt)}</small>
                      </div>
                      <div className="attention-actions">
                        <button
                          className="secondary"
                          onClick={() => {
                            setProjectId(item.projectId);
                            go(
                              item.kind === "incident"
                                ? "operations"
                                : state.conversations.some(
                                      (c) => c.id === item.subjectId,
                                    )
                                  ? "conversations"
                                  : state.repositories.some(
                                        (r) => r.id === item.subjectId,
                                      )
                                    ? "overview"
                                    : "work",
                              item.subjectId,
                            );
                            void mutate(
                              `/api/attention/${item.id}/read`,
                              {},
                            ).catch(() => {});
                          }}
                        >
                          Review ↗
                        </button>
                        {["incident", "run"].includes(item.kind) &&
                          !state.workItems.find((w) => w.id === item.subjectId)
                            ?.question && (
                            <SourceActions
                              source={{ kind: "attention", id: item.id }}
                              busy={busy}
                              handlers={sources}
                            />
                          )}
                        {!item.readAt && (
                          <button
                            className="text-button"
                            disabled={busy}
                            onClick={() => {
                              void mutate(
                                `/api/attention/${item.id}/read`,
                                {},
                              ).catch(() => {});
                            }}
                          >
                            Mark read
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                {!attention.length && (
                  <Empty title="Nothing needs your attention">
                    New incidents and decisions will appear here.
                  </Empty>
                )}
              </section>
            </>
          )}
          {view === "settings" && (
            <div className="settings-view">
              <div className="panel">
                <GitHubConnectionCard
                  connection={state.github || { status: "disconnected" }}
                  busy={busy}
                  submit={mutate}
                />
              </div>
              <SettingsView
                settings={state.settings[0]}
                catalogs={state.harnesses || []}
                busy={busy}
                onSave={async (values) => {
                  await mutate("/api/settings", values, "PATCH");
                  setToast("Settings saved");
                }}
                onLogout={async () => {
                  await mutate("/auth/logout", {});
                  setAuthRequired(true);
                }}
              />
            </div>
          )}
          <footer>
            Workspace <span>Keep the context. Move the work forward.</span>
          </footer>
        </div>
      </main>
      {toast && (
        <div className="toast" role="status">
          ✓ {toast}
        </div>
      )}
      {modal && (
        <EditorDialog
          key={`${modal}-${selected}`}
          modal={modal}
          project={project}
          conversation={conversation}
          document={document}
          workItem={workItem}
          state={state}
          busy={busy}
          onDraft={async () => {
            await mutate(`/api/conversations/${selected}/distill`, {});
            setToast("Draft queued; it will appear here when ready");
          }}
          onClose={() => setModal(null)}
          onSubmit={async (path, values, method) => {
            const result = await mutate(path, values, method);
            if (result.token) setToken(result.token);
            setModal(null);
            setToast("Saved to your workspace");
            if (modal === "conversation") {
              const entity = result.conversation ?? result;
              setProjectId(entity.projectId || projectId);
              go("conversations", entity.id);
            }
            if (modal === "project") {
              const entity = result.project ?? result;
              switchProject(entity.id);
            }
            if (modal === "document" || modal === "wrap") {
              const entity = result.document ?? result;
              go("documents", entity.id);
            }
            if (modal === "work" || modal === "editWork") {
              const entity = result.workItem ?? result;
              go("work", entity.id);
              if (result.notice) setToast(result.notice);
            }
          }}
        />
      )}
      {token && (
        <Dialog title="Save your reporting token" onClose={() => setToken("")}>
          <p>
            This token is shown once. Store it securely and pass it as the
            reporter’s bearer token.
          </p>
          <pre className="token">{token}</pre>
          <button
            onClick={() => {
              void navigator.clipboard
                .writeText(token)
                .then(() => setToast("Token copied"))
                .catch(() =>
                  setError("Copy failed. Select and copy the token manually."),
                );
            }}
          >
            Copy token
          </button>
          <button className="secondary" onClick={() => setToken("")}>
            Done
          </button>
        </Dialog>
      )}
    </div>
  );
}

// Unsent drafts survive switching items; storage may be unavailable.
const readDraft = (key?: string) => {
  try {
    return (key && localStorage.getItem(key)) || "";
  } catch {
    return "";
  }
};
const saveDraft = (key: string | undefined, value: string) => {
  try {
    if (key)
      value ? localStorage.setItem(key, value) : localStorage.removeItem(key);
  } catch {
    /* A lost draft is an inconvenience, not an error. */
  }
};
function MessageComposer({
  busy,
  onSend,
  draftKey,
  placeholder = "Think out loud. Ask a question. Start somewhere.",
  hint = "Only this project’s selected context is shared with the agent.",
}: {
  busy: boolean;
  onSend: (content: string) => Promise<void>;
  draftKey?: string;
  placeholder?: string;
  hint?: string;
}) {
  const [content, setContent] = useState(() => readDraft(draftKey));
  const update = (value: string) => {
    setContent(value);
    saveDraft(draftKey, value);
  };
  const send = () => {
    if (content.trim() && !busy)
      void onSend(content.trim())
        .then(() => update(""))
        .catch(() => {});
  };
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <textarea
        aria-label="Your message"
        placeholder={placeholder}
        value={content}
        onChange={(e) => update(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            send();
          }
        }}
        required
        rows={3}
      />
      <div>
        <small>{hint}</small>
        <button disabled={busy || !content.trim()} title="⌘/Ctrl + Enter">
          Send ↗
        </button>
      </div>
    </form>
  );
}
function DocumentDetail({
  document,
  state,
  onEdit,
  onSource,
}: {
  document: Document;
  state: WorkspaceState;
  onEdit: () => void;
  onSource: (id: string) => void;
}) {
  const revisions = state.revisions
    .filter((item) => item.documentId === document.id)
    .sort((a, b) => b.number - a.number);
  const [number, setNumber] = useState<number | null>(null);
  const revision =
    revisions.find((item) => item.number === number) ?? revisions[0];
  return (
    <>
      <div className="detail-heading">
        <div>
          <h2>{document.title}</h2>
          <small>Updated {date(document.updatedAt)}</small>
        </div>
        <button className="secondary" onClick={onEdit}>
          New revision
        </button>
      </div>
      <div className="document-toolbar">
        <label>
          Revision{" "}
          <select
            aria-label="Document revision"
            value={revision?.number ?? ""}
            onChange={(e) => setNumber(Number(e.target.value))}
          >
            {revisions.map((item) => (
              <option key={item.id} value={item.number}>
                {item.number} · {date(item.createdAt)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <article className="document-content prose">
        {revision?.content || "This document has no content yet."}
      </article>
      {revision && (
        <div className="document-sources">
          <h3>Traceable sources</h3>
          {revision.sourceMessageIds.length ? (
            revision.sourceMessageIds.map((id, index) => (
              <button
                className="text-button"
                key={id}
                onClick={() => onSource(id)}
              >
                Message {index + 1} ↗
              </button>
            ))
          ) : (
            <p className="quiet">
              Written directly. No conversation sources attached.
            </p>
          )}
          {revision.commit && (
            <p className="mono">Linked commit: {revision.commit}</p>
          )}
        </div>
      )}
    </>
  );
}
/** Agent Markdown. Links into the agent's container are shown as paths. */
function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={`markdown${className ? ` ${className}` : ""}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href = "", children }) => {
            if (/^https?:\/\//.test(href))
              return (
                <a href={href} target="_blank" rel="noreferrer">
                  {children}
                </a>
              );
            const path = href.replace(/^\/(repo|context)\//, "");
            const shown =
              typeof children === "string"
                ? children.replace(/^\/(repo|context)\//, "")
                : undefined;
            return shown === path ? (
              <code>{path}</code>
            ) : (
              <span>
                {children} <code>{path}</code>
              </span>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
type WorkActionHandler = (
  action: string,
  feedback?: string,
  options?: { findings?: string[]; acknowledgeFindings?: boolean },
) => Promise<void>;
type ContinueHandler = (
  runId: string,
  choice: Settings["roles"]["planning"],
) => Promise<void>;
type ClearModelHandler = (role: SettingsRole) => Promise<void>;
/**
 * Roles that keep a model chosen when a run continued elsewhere, with the way
 * back to Settings.
 */
function ModelChoiceList({
  choices,
  busy,
  onClear,
}: {
  choices?: ModelChoices;
  busy: boolean;
  onClear: ClearModelHandler;
}) {
  const entries = Object.entries(choices || {}) as [
    SettingsRole,
    ModelChoice,
  ][];
  if (!entries.length) return null;
  return (
    <div className="model-choices">
      {entries.map(([role, choice]) => (
        <p className="quiet" key={role}>
          <span>
            {label(role)} uses {choice.harness} · {choice.model} ·{" "}
            {choice.effort}
            {choice.fallback
              ? ", its fallback after a usage limit or expired sign-in"
              : ""}
            .
          </span>{" "}
          <button
            className="text-button"
            disabled={busy}
            onClick={() => void onClear(role).catch(() => {})}
          >
            Use Settings
          </button>
        </p>
      ))}
    </div>
  );
}
/** A usage limit or expired sign-in is tied to one harness, not the task. */
const canContinueElsewhere = (run: Run, state: WorkspaceState) =>
  !continueProblem(
    run,
    state.runs,
    state.workItems.find((w) => w.id === run.workItemId),
  );
/** Continues a stopped run on another harness or model instead of waiting. */
function ContinueWith({
  run,
  state,
  busy,
  onContinue,
}: {
  run: Run;
  state: WorkspaceState;
  busy: boolean;
  onContinue: ContinueHandler;
}) {
  const other: Harness = run.harness === "claude" ? "codex" : "claude";
  const roles = state.settings[0]?.roles;
  // Start from how Settings already uses the other harness, if it does.
  const config = (roles &&
    Object.values(roles).find((role) => role.harness === other)) || {
    harness: other,
    model: "",
    effort: "high",
  };
  return (
    <details className="disclosure continue-with">
      <summary>Continue with another model</summary>
      <form
        className="feedback-form"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          void onContinue(run.id, {
            harness: form.get("continue.harness") as Harness,
            model: String(form.get("continue.model") || ""),
            effort: String(form.get("continue.effort") || ""),
          }).catch(() => {});
        }}
      >
        <p className="quiet">
          A fresh session picks up from the saved context and working checkout.
          Later {label(settingsRole(run.role))} runs here keep this model until
          you switch back to Settings.
        </p>
        <HarnessFields
          role="continue"
          config={config}
          catalogs={state.harnesses || []}
        />
        <button disabled={busy}>Continue now</button>
      </form>
    </details>
  );
}
const activeStatuses: Run["status"][] = ["queued", "running"];
const stopLabels: Record<string, string> = {
  quota: "Usage limit",
  auth: "Sign-in expired",
  interrupted: "Interrupted",
  session_reset: "Fresh session",
  no_verdict: "No verdict",
};
const reviewRoles: Run["role"][] = ["plan_review", "code_review"];
/** One line that says how a run went, without opening it. */
function runOutcome(run: Run, state: WorkspaceState) {
  if (run.status === "queued") return "Waiting to start";
  if (run.status === "running") return "In progress";
  if (run.supersededBy) {
    const reason = stopReason(run);
    const next = state.runs.find((r) => r.id === run.supersededBy);
    return `${reason ? stopLabels[reason] : "Stopped"} · continued with ${
      next ? `${next.harness} · ${next.model}` : "another model"
    }`;
  }
  if (run.status !== "succeeded") {
    const reason = stopReason(run);
    return reason
      ? stopLabels[reason]
      : run.status === "paused"
        ? "Paused"
        : "Failed";
  }
  if (reviewRoles.includes(run.role)) {
    const report = parseReport(run.output, true);
    // A recorded review verdict is authoritative.
    if (!report) return run.reviewPassed ? "Passed" : "No structured verdict";
    return report.passed && !report.findings.length
      ? "Passed"
      : `${report.findings.length} ${report.findings.length === 1 ? "finding" : "findings"}`;
  }
  if (run.role === "planning") {
    const reply = state.messages.find((m) => m.runId === run.id);
    if (reply?.questions?.length)
      return `Asked ${reply.questions.length} ${reply.questions.length === 1 ? "question" : "questions"}`;
    return reply?.planRevision ? "Plan updated" : "Replied";
  }
  if (run.role === "implementation" && run.headCommit)
    return `Committed ${run.headCommit.slice(0, 8)}`;
  return "Done";
}
function ReportView({ report }: { report: Report }) {
  const clean = report.passed && !report.findings.length;
  return (
    <div className="report">
      <p className={`verdict ${clean ? "verdict-passed" : "verdict-findings"}`}>
        {clean
          ? "✓ No findings"
          : `${report.findings.length} ${report.findings.length === 1 ? "finding" : "findings"}`}
      </p>
      {report.findings.length > 0 && (
        <ol className="findings">
          {report.findings.map((finding, index) => (
            <li key={index}>
              <Markdown text={finding} />
            </li>
          ))}
        </ol>
      )}
      {report.summary && <Markdown className="quiet" text={report.summary} />}
    </div>
  );
}
/** A text artifact, readable in place rather than only as a download. */
function ArtifactView({
  artifact,
  onPreview,
}: {
  artifact: Artifact;
  onPreview: (id: string) => Promise<void>;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [failed, setFailed] = useState("");
  const href = `/api/artifacts/${artifact.id}/download`;
  return (
    <details
      className="artifact"
      onToggle={(event) => {
        if (!event.currentTarget.open || content !== null) return;
        if (artifact.mime === "text/html") return;
        void fetch(href, { credentials: "same-origin" })
          .then((response) =>
            response.ok ? response.text() : Promise.reject(response.status),
          )
          .then(setContent)
          .catch(() => setFailed("This artifact could not be loaded."));
      }}
    >
      <summary>
        ▤ {artifact.name}
        <a
          className="text-button"
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => event.stopPropagation()}
        >
          Download ↗
        </a>
      </summary>
      {artifact.mime === "text/html" ? (
        <button
          className="text-button"
          onClick={() => {
            void onPreview(artifact.id).catch(() => {});
          }}
        >
          Open protected preview ↗
        </button>
      ) : failed ? (
        <p className="quiet">{failed}</p>
      ) : content === null ? (
        <p className="quiet">Loading…</p>
      ) : artifact.mime === "text/markdown" ? (
        <Markdown text={content} />
      ) : (
        <pre>{content}</pre>
      )}
    </details>
  );
}
function RunCard({
  run,
  state,
  open,
  busy,
  sources,
  onPreview,
}: {
  run: Run;
  state: WorkspaceState;
  open: boolean;
  busy: boolean;
  sources: SourceHandlers;
  onPreview: (id: string) => Promise<void>;
}) {
  const report = reviewRoles.includes(run.role)
    ? parseReport(run.output, true)
    : undefined;
  const took =
    run.startedAt && run.finishedAt
      ? elapsed(run.startedAt, Date.parse(run.finishedAt))
      : undefined;
  return (
    <details className="run-card" open={open}>
      <summary>
        <span className="run-card-title">
          {label(run.role)} <small>Attempt {run.attempt}</small>
        </span>
        <span className="run-card-outcome">{runOutcome(run, state)}</span>
        <Badge value={run.status} />
      </summary>
      <p className="run-card-meta">
        {run.harness === "system"
          ? "System · no model used"
          : `${run.harness} · ${run.actualModel || run.model} · ${run.effort}`}
        {took && ` · took ${took}`}
        {run.finishedAt && ` · ${date(run.finishedAt)}`}
      </p>
      {run.status === "running" ? (
        <RunActivity run={run} />
      ) : report ? (
        <ReportView report={report} />
      ) : run.status === "succeeded" ? (
        <Markdown text={run.output || "No output recorded."} />
      ) : (
        <pre className="output-tail">
          {outputTail(run.output) || "No output recorded yet."}
        </pre>
      )}
      {["failed", "paused"].includes(run.status) && (
        <SourceActions
          source={{ kind: "run", id: run.id }}
          busy={busy}
          handlers={sources}
        />
      )}
      {state.artifacts
        .filter((artifact) => artifact.runId === run.id)
        .map((artifact) => (
          <ArtifactView
            key={artifact.id}
            artifact={artifact}
            onPreview={onPreview}
          />
        ))}
      {run.output && (
        <details className="raw">
          <summary>Raw output</summary>
          <pre>{run.output}</pre>
        </details>
      )}
      {run.checkpoint && (
        <details className="raw">
          <summary>Handover it started from</summary>
          <pre>{run.checkpoint}</pre>
        </details>
      )}
    </details>
  );
}
/** Choices for a planner's questions; the answers go back as one reply. */
function QuestionPicker({
  questions,
  busy,
  onAnswer,
}: {
  questions: PlanQuestion[];
  busy: boolean;
  onAnswer: (answer: string) => Promise<void>;
}) {
  const [chosen, setChosen] = useState<string[][]>(questions.map(() => []));
  const [note, setNote] = useState("");
  const toggle = (index: number, option: string, multi?: boolean) =>
    setChosen((current) =>
      current.map((choice, i) =>
        i !== index
          ? choice
          : choice.includes(option)
            ? choice.filter((c) => c !== option)
            : multi
              ? [...choice, option]
              : [option],
      ),
    );
  const answered = chosen.some((choice) => choice.length) || note.trim();
  return (
    <form
      className="question-picker"
      onSubmit={(event) => {
        event.preventDefault();
        const answer = [
          ...questions.map(
            (question, index) =>
              `**${question.question}**\n${chosen[index].join(", ") || "No preference; use your judgement."}`,
          ),
          note.trim(),
        ]
          .filter(Boolean)
          .join("\n\n");
        void onAnswer(answer).catch(() => {});
      }}
    >
      {questions.map((question, index) => (
        <fieldset key={index}>
          <legend>{question.question}</legend>
          <div className="options">
            {question.options.map((option) => (
              <button
                type="button"
                key={option.label}
                className={`option ${chosen[index].includes(option.label) ? "chosen" : ""}`}
                aria-pressed={chosen[index].includes(option.label)}
                onClick={() =>
                  toggle(index, option.label, question.multiSelect)
                }
              >
                <strong>{option.label}</strong>
                {option.description && <small>{option.description}</small>}
              </button>
            ))}
          </div>
        </fieldset>
      ))}
      <input
        aria-label="Add a note"
        placeholder="Add a note, or answer in your own words"
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      <button disabled={busy || !answered}>Send answers</button>
    </form>
  );
}
/** The independent review as it appears in the plan chat. */
function ReviewMessage({
  run,
  canAct,
  busy,
  onAction,
}: {
  run: Run;
  canAct: boolean;
  busy: boolean;
  onAction: WorkActionHandler;
}) {
  const report = parseReport(run.output, true);
  const findings = reviewFindings(run);
  const [selected, setSelected] = useState<boolean[]>(findings.map(() => true));
  if (!findings.length)
    return (
      <p className="verdict verdict-passed">
        ✓ Passed with no findings. {report?.summary}
      </p>
    );
  return (
    <div className="review-message">
      <p className="verdict verdict-findings">
        {findings.length} {findings.length === 1 ? "finding" : "findings"}
      </p>
      {report?.summary && <Markdown className="quiet" text={report.summary} />}
      <ol className="findings">
        {findings.map((finding, index) => (
          <li key={index}>
            {canAct ? (
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={selected[index]}
                  onChange={(event) =>
                    setSelected((current) =>
                      current.map((value, i) =>
                        i === index ? event.target.checked : value,
                      ),
                    )
                  }
                />
                <Markdown text={finding} />
              </label>
            ) : (
              <Markdown text={finding} />
            )}
          </li>
        ))}
      </ol>
      {canAct && (
        <button
          className="secondary"
          disabled={busy || !selected.some(Boolean)}
          onClick={() => {
            void onAction("address_findings", undefined, {
              findings: findings.filter((_, index) => selected[index]),
            }).catch(() => {});
          }}
        >
          Ask the planner to address selected
        </button>
      )}
    </div>
  );
}
/** The planner's turn while it is still being written. */
function LiveTurn({ run, workerOnline }: { run: Run; workerOnline: boolean }) {
  const author = run.role === "plan_review" ? "Independent review" : "Planner";
  return (
    <article className="message message-assistant message-live">
      <span className="message-author">{author}</span>
      {run.status === "queued" ? (
        <p className="quiet">
          {workerOnline
            ? "Waiting for an execution slot…"
            : "Waiting for the execution worker…"}
        </p>
      ) : (
        <>
          {run.progress?.reply && run.role === "planning" && (
            <Markdown text={run.progress.reply} />
          )}
          <RunActivity run={run} />
        </>
      )}
    </article>
  );
}
function PlanChat({
  item,
  state,
  busy,
  readOnly,
  onAction,
}: {
  item: WorkItem;
  state: WorkspaceState;
  busy: boolean;
  readOnly?: boolean;
  onAction: WorkActionHandler;
}) {
  const messages = item.conversationId
    ? state.messages.filter((m) => m.conversationId === item.conversationId)
    : [];
  const runs = associatedWorkRuns(item, state.runs);
  const active = readOnly
    ? undefined
    : runs.find(
        (run) =>
          activeStatuses.includes(run.status) &&
          ["planning", "plan_review"].includes(run.role),
      );
  const end = useRef<HTMLDivElement>(null);
  const latest = `${messages.length}:${active?.id}:${active?.progress?.updatedAt}`;
  useEffect(() => {
    if (!readOnly) end.current?.scrollIntoView?.({ block: "nearest" });
  }, [latest, readOnly]);
  return (
    <div className="messages plan-messages">
      {!messages.length && (
        <article className="message message-user">
          <span className="message-author">You</span>
          <Markdown text={item.description} />
        </article>
      )}
      {messages.map((message, index) => {
        const run = message.runId
          ? runs.find((r) => r.id === message.runId)
          : undefined;
        const review = run?.role === "plan_review";
        const open = !readOnly && !active && index === messages.length - 1;
        return (
          <article
            className={`message message-${message.role}${review ? " message-review" : ""}`}
            key={message.id}
          >
            <span className="message-author">
              {message.role === "user"
                ? "You"
                : review
                  ? "Independent review"
                  : "Planner"}{" "}
              <small>{date(message.createdAt)}</small>
              {message.planRevision && (
                <span className="plan-chip">
                  Plan revision {message.planRevision}
                </span>
              )}
            </span>
            {review && run ? (
              <ReviewMessage
                run={run}
                busy={busy}
                onAction={onAction}
                canAct={
                  open &&
                  item.status === "awaiting_approval" &&
                  item.planReviewRunId === run.id
                }
              />
            ) : (
              message.content && <Markdown text={message.content} />
            )}
            {message.questions?.length ? (
              open && ["planning"].includes(item.status) ? (
                <QuestionPicker
                  questions={message.questions}
                  busy={busy}
                  onAnswer={(answer) => onAction("message", answer)}
                />
              ) : (
                <ul className="asked">
                  {message.questions.map((question, i) => (
                    <li key={i}>{question.question}</li>
                  ))}
                </ul>
              )
            ) : null}
          </article>
        );
      })}
      {active && <LiveTurn run={active} workerOnline={state.workerOnline} />}
      <div ref={end} />
    </div>
  );
}
const revisions = (count: number) =>
  `${count} automatic ${count === 1 ? "revision" : "revisions"}`;
/** The next decision in the planning phase, in one place. */
function PlanNextStep({
  item,
  state,
  busy,
  onAction,
}: {
  item: WorkItem;
  state: WorkspaceState;
  busy: boolean;
  onAction: WorkActionHandler;
}) {
  const [acknowledged, setAcknowledged] = useState(false);
  const runs = associatedWorkRuns(item, state.runs);
  const active = runs.some((run) => activeStatuses.includes(run.status));
  const review = runs.find((run) => run.id === item.planReviewRunId);
  const findings = review ? reviewFindings(review) : [];
  // The planner answered the review's findings without changing the plan.
  const disputed = !!review && runs.at(-1)?.role === "planning";
  const lastReply = state.messages
    .filter(
      (m) => m.conversationId === item.conversationId && m.role === "assistant",
    )
    .at(-1);
  const asked = !!lastReply?.questions?.length;
  const act = (action: string, options?: Parameters<WorkActionHandler>[2]) =>
    void onAction(action, undefined, options).catch(() => {});
  const reviewer = state.settings[0]?.roles.review.harness;
  // A stopped item's next step is in its blocker box.
  if (["paused", "failed"].includes(item.status)) return null;
  return (
    <div className="approval-box plan-next-step">
      <span className="eyebrow">YOUR NEXT DECISION</span>
      {item.status === "draft" && (
        <>
          <p>
            Shape the plan with the planner. It asks questions, offers options
            and keeps the plan here. Small changes can skip planning.
          </p>
          <div className="button-row">
            <button disabled={busy} onClick={() => act("plan")}>
              Start planning
            </button>
            <button
              className="secondary"
              disabled={busy}
              onClick={() => act("implement")}
            >
              Implement directly
            </button>
          </div>
        </>
      )}
      {item.status === "planning" &&
        (active ? (
          <p>
            {item.planRounds
              ? "The planner is revising the plan for the review's findings."
              : "The planner is working on its reply."}{" "}
            Once it needs nothing from you, an independent review
            {reviewer ? ` by ${reviewer}` : ""} checks the plan and sends its
            findings back to the planner. You are asked when the plan is ready
            to approve.
          </p>
        ) : item.plan.trim() ? (
          asked ? (
            <>
              <p>
                The planner needs your answer. When it has what it needs, the
                plan goes to independent review on its own.
              </p>
              <button
                className="secondary"
                disabled={busy}
                onClick={() => act("review")}
              >
                Review the plan as it stands
              </button>
            </>
          ) : (
            <>
              <p>
                This plan has not been reviewed yet. Request an independent
                review{reviewer ? ` by ${reviewer}` : ""}, or reply to the
                planner to keep shaping it.
              </p>
              <button disabled={busy} onClick={() => act("review")}>
                Request review
              </button>
            </>
          )
        ) : (
          <p>Reply to the planner to keep shaping the plan.</p>
        ))}
      {item.status === "plan_review" && (
        <p>
          The independent review is reading the plan
          {item.planRounds ? ` after ${revisions(item.planRounds)}` : ""}. Its
          findings go back to the planner; you are asked when the plan is ready
          to approve.
        </p>
      )}
      {item.status === "awaiting_approval" &&
        (findings.length ? (
          <>
            <p>
              {disputed
                ? `The planner disputed the review's ${findings.length === 1 ? "finding" : `${findings.length} findings`} and left the plan unchanged; the chat shows why.`
                : `The review ${item.planRounds ? "still " : ""}raised ${findings.length} ${findings.length === 1 ? "finding" : "findings"}${item.planRounds ? ` after ${revisions(item.planRounds)}` : ""}.`}{" "}
              Reply to settle {findings.length === 1 ? "it" : "them"}, or
              approve the plan as written.
            </p>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.target.checked)}
              />
              I have read the findings and approve the plan as written
            </label>
            <button
              className="secondary"
              disabled={busy || !acknowledged}
              onClick={() => act("approve", { acknowledgeFindings: true })}
            >
              Approve anyway
            </button>
          </>
        ) : (
          <>
            <p>
              The independent review passed
              {item.planRounds ? ` after ${revisions(item.planRounds)}` : ""}.
              Approval authorizes implementation of this plan.
            </p>
            <button disabled={busy} onClick={() => act("approve")}>
              Approve plan
            </button>
          </>
        ))}
    </div>
  );
}
function PlanDetails({
  item,
  state,
  canEdit,
  onEdit,
}: {
  item: WorkItem;
  state: WorkspaceState;
  canEdit: boolean;
  onEdit: () => void;
}) {
  const titles = (ids: string[], list: { id: string; title: string }[]) =>
    ids
      .map((id) => list.find((entry) => entry.id === id)?.title)
      .filter(Boolean)
      .join(", ");
  return (
    <div className="plan-details">
      <div className="plan-details-heading">
        <h4>Details</h4>
        {canEdit && (
          <button className="text-button" onClick={onEdit}>
            Edit details
          </button>
        )}
      </div>
      <dl>
        <div>
          <dt>Repository</dt>
          <dd>
            {state.repositories.find((repo) => repo.id === item.repositoryId)
              ?.name ?? "No repository selected"}
          </dd>
        </div>
        <div>
          <dt>Depends on</dt>
          <dd>{titles(item.dependsOn, state.workItems) || "Nothing"}</dd>
        </div>
        <div>
          <dt>Documents</dt>
          <dd>{titles(item.documentIds, state.documents) || "None"}</dd>
        </div>
        {item.nextMilestone && (
          <div>
            <dt>Next milestone</dt>
            <dd>{item.nextMilestone}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}
function PlanPane({
  item,
  state,
  onEdit,
}: {
  item: WorkItem;
  state: WorkspaceState;
  onEdit: () => void;
}) {
  const runs = associatedWorkRuns(item, state.runs);
  const active = runs.find((run) => activeStatuses.includes(run.status));
  const live = active?.role === "planning" ? active.progress?.plan : undefined;
  const plan = live ?? item.plan;
  return (
    <aside className="plan-pane">
      <div className="plan-pane-heading">
        <h3>Plan</h3>
        {!!item.planRevision && (
          <span className="plan-chip">Revision {item.planRevision}</span>
        )}
        {live !== undefined && live !== item.plan && (
          <span className="live-chip">Updating live</span>
        )}
      </div>
      {plan.trim() ? (
        <Markdown className="plan-content" text={plan} />
      ) : (
        <p className="quiet">
          {active?.role === "planning"
            ? "The planner is drafting the plan…"
            : "The plan appears here as you shape it with the planner."}
        </p>
      )}
      <PlanDetails
        item={item}
        state={state}
        onEdit={onEdit}
        canEdit={
          ["draft", "planning", "awaiting_approval"].includes(item.status) &&
          !active
        }
      />
    </aside>
  );
}
/** Why work stopped and what the owner can do about it. */
function BlockerBox({
  blocker,
  item,
  state,
  busy,
  sources,
  onAction,
  onContinue,
}: {
  blocker: Blocker;
  item: WorkItem;
  state: WorkspaceState;
  busy: boolean;
  sources: SourceHandlers;
  onAction: WorkActionHandler;
  onContinue: ContinueHandler;
}) {
  const [answer, setAnswer] = useState("");
  const run = state.runs.find((r) => r.id === blocker.runId);
  const act = (action: string, feedback?: string) =>
    onAction(action, feedback).catch(() => {});
  return (
    <div className={`blocker blocker-${blocker.kind}`} role="status">
      <strong>{blocker.title}</strong>
      {blocker.kind === "failed" ? (
        <pre className="output-tail">{blocker.detail}</pre>
      ) : (
        <p>{blocker.detail}</p>
      )}
      {blocker.retryAt && blocker.kind === "quota" && (
        <p className="quiet">
          Retries automatically after {date(blocker.retryAt)}.
        </p>
      )}
      {blocker.findings && blocker.findings.length > 0 && (
        <ol className="findings">
          {blocker.findings.map((finding, index) => (
            <li key={index}>
              <Markdown text={finding} />
            </li>
          ))}
        </ol>
      )}
      {blocker.evidence && (
        <details className="raw">
          <summary>What the run reported</summary>
          <pre>{blocker.evidence}</pre>
        </details>
      )}
      {blocker.kind === "question" ? (
        <form
          className="feedback-form"
          onSubmit={(event) => {
            event.preventDefault();
            void act("answer", answer).then(() => setAnswer(""));
          }}
        >
          <Field label="Your answer">
            <textarea
              required
              rows={3}
              value={answer}
              onChange={(event) => setAnswer(event.target.value)}
              placeholder="Decide, or point to what settles it"
            />
          </Field>
          <button disabled={busy || !answer.trim()}>Answer and continue</button>
        </form>
      ) : (
        <div className="button-row">
          <button disabled={busy} onClick={() => void act("resume")}>
            {blocker.kind === "review_findings"
              ? "Repair the findings"
              : blocker.kind === "ci_failed"
                ? "Repair the failures"
                : "Resume"}
          </button>
          {run && ["failed", "paused"].includes(run.status) && (
            <SourceActions
              source={{ kind: "run", id: run.id }}
              busy={busy}
              handlers={sources}
            />
          )}
        </div>
      )}
      {run && canContinueElsewhere(run, state) && (
        <ContinueWith
          run={run}
          state={state}
          busy={busy}
          onContinue={onContinue}
        />
      )}
    </div>
  );
}
/** The work item's pull request: where to review it, its CI and its preview. */
function PullRequestPanel({ item }: { item: WorkItem }) {
  const pr = item.pullRequestState;
  const failed = pr?.checks.filter((check) => check.status === "failed") || [];
  const pending =
    pr?.checks.filter((check) => check.status === "pending") || [];
  const summary = !pr
    ? ""
    : pr.checks.length === 0
      ? "No CI checks reported"
      : failed.length
        ? `${failed.length} of ${pr.checks.length} checks failed`
        : pending.length
          ? `${pending.length} of ${pr.checks.length} checks running`
          : `All ${pr.checks.length} checks passed`;
  return (
    <div className="pull-request">
      <div className="button-row">
        <a
          className="button"
          href={item.pullRequest}
          target="_blank"
          rel="noreferrer"
        >
          {item.status === "in_review" ? "Review" : "Open"} pull request
          {item.pullRequestNumber ? ` #${item.pullRequestNumber}` : ""} ↗
        </a>
        {pr?.previewUrl && (
          <a
            className="button secondary"
            href={pr.previewUrl}
            target="_blank"
            rel="noreferrer"
          >
            Open preview ↗
          </a>
        )}
      </div>
      {pr && (
        <details className="pull-request-checks">
          <summary>
            {pr.draft ? "Draft · " : ""}
            {summary}
          </summary>
          {pr.checks.length > 0 && (
            <ul>
              {pr.checks.map((check) => (
                <li key={check.id} className={`check check-${check.status}`}>
                  {check.status === "passed"
                    ? "✓"
                    : check.status === "failed"
                      ? "✕"
                      : "…"}{" "}
                  {check.url ? (
                    <a href={check.url} target="_blank" rel="noreferrer">
                      {check.name}
                    </a>
                  ) : (
                    check.name
                  )}
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
      {pr?.error && (
        <p className="error">Could not read the pull request: {pr.error}</p>
      )}
    </div>
  );
}
/** A one-line status for the work list: what the item is waiting for. */
function workHint(item: WorkItem, state: WorkspaceState) {
  const runs = associatedWorkRuns(item, state.runs);
  const blocker = workBlocker(item, runs);
  if (blocker) return blocker.title;
  if (runs.some((run) => activeStatuses.includes(run.status)))
    return item.status === "planning"
      ? item.planRounds
        ? "The planner is addressing review findings…"
        : "The planner is replying…"
      : item.status === "plan_review"
        ? "The plan is under independent review…"
        : "";
  if (item.status === "planning") {
    const last = state.messages
      .filter((m) => m.conversationId === item.conversationId)
      .at(-1);
    if (last?.role === "assistant")
      return last.questions?.length
        ? `Waiting for you: ${last.questions.length} ${last.questions.length === 1 ? "question" : "questions"}`
        : "Waiting for your reply";
  }
  if (item.status === "awaiting_approval") return "Review done; your decision";
  if (item.status === "in_review") return "Pull request ready for your review";
  if (item.status === "checking")
    return item.pullRequestState
      ? checkingWait(item.pullRequestState)
      : "CI is running on the draft";
  return "";
}
/** Whether a work item is still being shaped in its plan chat. */
function inPlanning(item: WorkItem, runs: Run[]) {
  if (
    ["draft", "planning", "plan_review", "awaiting_approval"].includes(
      item.status,
    )
  )
    return true;
  const last = runs.at(-1);
  return (
    ["paused", "failed"].includes(item.status) &&
    !item.question &&
    !!last &&
    ["planning", "plan_review"].includes(last.role)
  );
}
function WorkDetail({
  sources,
  item,
  state,
  busy,
  onAction,
  onContinue,
  onClearModel,
  onArchive,
  onEdit,
  onPreview,
}: {
  sources: SourceHandlers;
  onEdit: () => void;
  onPreview: (id: string) => Promise<void>;
  item: WorkItem;
  state: WorkspaceState;
  busy: boolean;
  onAction: WorkActionHandler;
  onContinue: ContinueHandler;
  onClearModel: ClearModelHandler;
  onArchive: () => Promise<void>;
}) {
  const [feedback, setFeedback] = useState("");
  const [tab, setTab] = useState<"chat" | "plan">("chat");
  const runs = associatedWorkRuns(item, state.runs);
  const blocker = workBlocker(item, runs);
  const planning = inPlanning(item, runs);
  const active = runs.some((run) => activeStatuses.includes(run.status));
  const evidence = runs
    .filter((run) => !["planning", "plan_review"].includes(run.role))
    .reverse();
  const archiveUnavailable = item.archivedAt
    ? undefined
    : archiveProblem(item, state.runs, state.workItems);
  return (
    <>
      <div className="detail-heading">
        <div>
          <Badge value={item.archivedAt ? "Archived" : item.status} />
          <h2>{item.title}</h2>
        </div>
        {!item.archivedAt && (
          <div className="archive-action">
            <button
              className="icon-button archive-icon-button"
              aria-label="Archive work item"
              title={archiveUnavailable || "Archive work item"}
              disabled={busy || !!archiveUnavailable}
              aria-describedby={
                archiveUnavailable ? `archive-reason-${item.id}` : undefined
              }
              onClick={() => void onArchive().catch(() => {})}
            >
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="4" rx="1" />
                <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" />
              </svg>
            </button>
            {archiveUnavailable && (
              <small id={`archive-reason-${item.id}`}>
                {archiveUnavailable}
              </small>
            )}
          </div>
        )}
      </div>
      {item.archivedAt ? (
        <div className="archived-history">
          <p className="quiet">
            Archived {date(item.archivedAt)}. This history is read-only.
          </p>
          <SourceList sources={item.sources} />
          {item.conversationId && (
            <>
              <h3>Planning discussion</h3>
              <PlanChat
                item={item}
                state={state}
                busy={busy}
                readOnly
                onAction={onAction}
              />
            </>
          )}
          <h3>Plan</h3>
          <Markdown text={item.plan || item.description} />
          <PlanDetails
            item={item}
            state={state}
            canEdit={false}
            onEdit={onEdit}
          />
          <h3>Run history</h3>
          {runs.map((run) => (
            <details className="disclosure" key={run.id}>
              <summary>
                {label(run.role)} ·{" "}
                {run.status === "queued" || run.status === "paused"
                  ? `${run.status} when archived`
                  : run.status}{" "}
                · {date(run.createdAt)}
              </summary>
              {run.output && <pre className="output-tail">{run.output}</pre>}
            </details>
          ))}
          {!runs.length && <p className="quiet">No runs were started.</p>}
        </div>
      ) : (
        <>
          <ModelChoiceList
            choices={item.modelChoices}
            busy={busy}
            onClear={onClearModel}
          />
          {blocker && (
            <BlockerBox
              blocker={blocker}
              item={item}
              state={state}
              busy={busy}
              sources={sources}
              onAction={onAction}
              onContinue={onContinue}
            />
          )}
          {planning ? (
            <>
              {/* The next decision stays in view whichever tab is open. */}
              <PlanNextStep
                item={item}
                state={state}
                busy={busy}
                onAction={onAction}
              />
              <div className="plan-tabs" role="tablist">
                {(["chat", "plan"] as const).map((value) => (
                  <button
                    key={value}
                    role="tab"
                    aria-selected={tab === value}
                    className={tab === value ? "active" : ""}
                    onClick={() => setTab(value)}
                  >
                    {value === "chat" ? "Discussion" : "Plan"}
                  </button>
                ))}
              </div>
              <div className={`plan-workspace show-${tab}`}>
                <section className="plan-chat">
                  <SourceList sources={item.sources} />
                  <PlanChat
                    item={item}
                    state={state}
                    busy={busy}
                    onAction={onAction}
                  />
                  {item.status !== "plan_review" && (
                    <MessageComposer
                      key={item.id}
                      draftKey={`plan-draft:${item.id}`}
                      busy={busy || active}
                      placeholder={
                        item.status === "draft"
                          ? "Add anything the planner should know, then send to start planning."
                          : "Answer, push back, or ask for an alternative."
                      }
                      hint={
                        item.status === "awaiting_approval"
                          ? "Replying reopens the plan; the planner and the review take it from there."
                          : "The planner can read this project's repository, read-only."
                      }
                      onSend={(content) => onAction("message", content)}
                    />
                  )}
                </section>
                <PlanPane item={item} state={state} onEdit={onEdit} />
              </div>
            </>
          ) : (
            <div className="work-body">
              {/* A stopped item's decision is in the box above. */}
              {!blocker && (
                <div className="approval-box">
                  <span className="eyebrow">YOUR NEXT DECISION</span>
                  <p>
                    {item.status === "in_review"
                      ? "Review the pull request on GitHub. Merging accepts the work; comments and requested changes go back to the agent."
                      : item.status === "checking"
                        ? `The pull request stays a draft while CI runs. The agent repairs failures, then it becomes ready for your review.${item.pullRequestState ? ` ${checkingWait(item.pullRequestState)}.` : ""}`
                        : item.status === "delivered"
                          ? "The pull request was merged."
                          : item.status === "closed"
                            ? "The pull request was closed without merging."
                            : "Work is moving through the agreed workflow. Follow the evidence below."}
                  </p>
                </div>
              )}
              {item.pullRequest && <PullRequestPanel item={item} />}
              {["checking", "in_review"].includes(item.status) && (
                <form
                  className="feedback-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void onAction("feedback", feedback)
                      .then(() => setFeedback(""))
                      .catch(() => {});
                  }}
                >
                  <Field
                    label="Feedback for the next pass"
                    hint="Or comment on the pull request; the agent picks up comments there too."
                  >
                    <textarea
                      required
                      rows={3}
                      value={feedback}
                      onChange={(event) => setFeedback(event.target.value)}
                      placeholder="What should change?"
                    />
                  </Field>
                  <button
                    className="secondary"
                    disabled={busy || !feedback.trim()}
                  >
                    Request changes
                  </button>
                </form>
              )}
              <h3>Evidence</h3>
              {evidence.map((run, index) => (
                <RunCard
                  key={run.id}
                  run={run}
                  state={state}
                  open={index === 0}
                  busy={busy}
                  sources={sources}
                  onPreview={onPreview}
                />
              ))}
              {!evidence.length && (
                <p className="quiet">
                  Implementation, code review and delivery will be recorded
                  here.
                </p>
              )}
              <details className="disclosure">
                <summary>
                  {item.plan ? "Approved plan" : "Owner's instructions"}
                </summary>
                <Markdown text={item.plan || item.description} />
                {item.findingsAcknowledgedAt && (
                  <p className="quiet">
                    Approved {date(item.findingsAcknowledgedAt)} with review
                    findings acknowledged.
                  </p>
                )}
              </details>
              {item.conversationId && (
                <details className="disclosure">
                  <summary>Planning discussion</summary>
                  <PlanChat
                    item={item}
                    state={state}
                    busy={busy}
                    readOnly
                    onAction={onAction}
                  />
                </details>
              )}
              <PlanDetails
                item={item}
                state={state}
                canEdit={false}
                onEdit={onEdit}
              />
            </div>
          )}
        </>
      )}
    </>
  );
}

function EditorDialog({
  modal,
  project,
  conversation,
  document,
  workItem,
  state,
  busy,
  onClose,
  onSubmit,
  onDraft,
}: {
  workItem?: WorkItem;
  onDraft: () => Promise<void>;
  modal: Exclude<Modal, null>;
  project?: Project;
  conversation?: Conversation;
  document?: Document;
  state: WorkspaceState;
  busy: boolean;
  onClose: () => void;
  onSubmit: (path: string, values: unknown, method?: string) => Promise<void>;
}) {
  const [kind, setKind] = useState("http");
  const [localError, setLocalError] = useState("");
  const [conversationProjectId, setConversationProjectId] = useState(
    project?.id || state.projects[0]?.id || "",
  );
  const [targetDocument, setTargetDocument] = useState(
    conversation?.documentId || "",
  );
  const selectedRevision = state.revisions
    .filter(
      (item) =>
        item.documentId ===
        (modal === "revision" ? document?.id : targetDocument),
    )
    .sort((a, b) => b.number - a.number)[0];
  const messages = state.messages.filter(
    (item) => item.conversationId === conversation?.id,
  );
  const readyRepositories = state.repositories.filter(
    (repository) =>
      repository.projectId === project?.id &&
      repository.setupStatus === "ready",
  );
  const conversationRepositories = state.repositories.filter(
    (repository) =>
      repository.projectId === conversationProjectId &&
      repository.setupStatus === "ready",
  );
  const titles: Record<Exclude<Modal, null>, string> = {
    project: "Make space for a project",
    editProject: "Project direction",
    conversation: "Start a conversation",
    document: "Create a document",
    work: "What should happen next?",
    editWork: "Edit details",
    monitor: "Register a monitor",
    repository: "Connect a repository",
    wrap: "Wrap up the conversation",
    revision: "Write the next revision",
  };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLocalError("");
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? "").trim();
    const number = (key: string) => Number(text(key));
    let path = "";
    let method = "POST";
    let values: unknown;
    const projectId = text("projectId") || project?.id;
    if (modal === "project" || modal === "editProject") {
      path = `/api/projects${modal === "editProject" ? `/${project?.id}` : ""}`;
      method = modal === "editProject" ? "PATCH" : "POST";
      values = {
        name: text("name"),
        description: text("description"),
        direction: text("direction"),
        color: text("color"),
        links: text("links")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [label, ...url] = line.split(" | ");
            return {
              label: url.length ? label : "Reference",
              url: url.length ? url.join(" | ") : label,
            };
          }),
      };
    }
    if (modal === "conversation") {
      path = "/api/conversations";
      values = {
        projectId,
        title: text("title"),
        repositoryId: text("repositoryId") || undefined,
      };
    }
    if (modal === "document") {
      path = "/api/documents";
      values = { projectId, title: text("title"), content: text("content") };
    }
    if (modal === "revision") {
      path = `/api/documents/${document?.id}/revisions`;
      values = {
        content: text("content"),
        sourceMessageIds: selectedRevision?.sourceMessageIds ?? [],
        expectedRevision: document?.revision,
      };
    }
    if (modal === "wrap") {
      path = `/api/conversations/${conversation?.id}/wrap`;
      values = {
        title: text("title"),
        content: text("content"),
        documentId: targetDocument || undefined,
        sourceMessageIds: form.getAll("sourceMessageIds"),
      };
    }
    if (modal === "work") {
      // The planner infers title, dependencies and the rest from the discussion.
      path = "/api/work-items";
      values = {
        projectId,
        description: text("description"),
        repositoryId: text("repositoryId") || undefined,
        start:
          (event.nativeEvent as SubmitEvent).submitter?.getAttribute(
            "value",
          ) === "implement"
            ? "implement"
            : "plan",
      };
    }
    if (modal === "editWork") {
      path = `/api/work-items/${workItem?.id}`;
      method = "PATCH";
      values = {
        projectId,
        title: text("title"),
        description: text("description"),
        repositoryId: text("repositoryId") || undefined,
        documentIds: form.getAll("documentIds"),
        dependsOn: form.getAll("dependsOn"),
        nextMilestone: text("nextMilestone") || undefined,
      };
    }
    if (modal === "repository") {
      path = "/api/repositories";
      values = {
        projectId,
        remote: text("remote"),
      };
    }
    if (modal === "monitor") {
      path = "/api/monitors";
      values = {
        projectId,
        name: text("name"),
        kind,
        ...(kind === "http" ? { url: text("url") } : {}),
        ...(kind === "job" ? { schedule: text("schedule") } : {}),
        timezone: text("timezone"),
        graceSeconds: number("graceSeconds"),
        maxRuntimeSeconds: number("maxRuntimeSeconds"),
        intervalSeconds: number("intervalSeconds"),
      };
    }
    try {
      await onSubmit(path, values, method);
    } catch (failure) {
      setLocalError((failure as Error).message);
    }
  }
  return (
    <Dialog title={titles[modal]} onClose={onClose}>
      <form
        className="editor-form"
        onSubmit={(e) => {
          void submit(e);
        }}
      >
        {localError && (
          <div className="error" role="alert">
            {localError}
          </div>
        )}
        {modal === "conversation" && (
          <>
            <Field label="Project">
              <select
                name="projectId"
                value={conversationProjectId}
                onChange={(event) =>
                  setConversationProjectId(event.target.value)
                }
              >
                {state.projects.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </Field>
            {conversationRepositories.length > 0 && (
              <Field label="Repository context">
                <select
                  name="repositoryId"
                  key={conversationProjectId}
                  defaultValue={
                    conversationRepositories.length === 1
                      ? conversationRepositories[0].id
                      : ""
                  }
                >
                  <option value="">Choose a repository if needed</option>
                  {conversationRepositories.map((repository) => (
                    <option key={repository.id} value={repository.id}>
                      {repository.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </>
        )}
        {["project", "editProject", "monitor"].includes(modal) && (
          <Field label="Name">
            <input
              name="name"
              required
              maxLength={160}
              autoFocus
              defaultValue={modal === "editProject" ? project?.name : ""}
            />
          </Field>
        )}
        {["project", "editProject"].includes(modal) && (
          <>
            <Field label="Description">
              <textarea
                name="description"
                rows={3}
                defaultValue={
                  modal === "editProject" ? project?.description : ""
                }
                placeholder="What belongs in this project?"
              />
            </Field>
            <Field label="Direction">
              <textarea
                name="direction"
                rows={3}
                defaultValue={modal === "editProject" ? project?.direction : ""}
                placeholder="What are you working toward?"
              />
            </Field>
            <Field
              label="Related resources and visual references"
              hint="One URL per line, or Label | https://example.com"
            >
              <textarea
                name="links"
                rows={3}
                defaultValue={
                  modal === "editProject"
                    ? project?.links
                        .map((link) => `${link.label} | ${link.url}`)
                        .join("\n")
                    : ""
                }
              />
            </Field>
            <Field label="Project color">
              <input
                type="color"
                name="color"
                defaultValue={project?.color || "#638275"}
              />
            </Field>
          </>
        )}
        {["conversation", "document", "editWork", "wrap"].includes(modal) && (
          <Field label="Title">
            <input
              name="title"
              required
              autoFocus
              maxLength={200}
              defaultValue={
                modal === "wrap"
                  ? conversation?.title
                  : modal === "editWork"
                    ? workItem?.title
                    : ""
              }
              placeholder={
                modal === "conversation"
                  ? "What would you like to explore?"
                  : ""
              }
            />
          </Field>
        )}
        {modal === "wrap" && (
          <>
            <button
              type="button"
              className="secondary"
              disabled={
                busy ||
                state.runs.some(
                  (r) =>
                    r.conversationId === conversation?.id &&
                    ["queued", "running"].includes(r.status),
                )
              }
              onClick={() => {
                void onDraft().catch((error) => setLocalError(error.message));
              }}
            >
              Draft from conversation
            </button>
            <p className="quiet">
              Distill the useful decisions, conclusions, and next steps below.
              Review and edit the document before saving.
            </p>
            <Field label="Save to">
              <select
                value={targetDocument}
                onChange={(e) => setTargetDocument(e.target.value)}
              >
                <option value="">A new document</option>
                {state.documents
                  .filter((item) => item.projectId === project?.id)
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title} (new revision)
                    </option>
                  ))}
              </select>
            </Field>
          </>
        )}
        {["document", "revision", "wrap"].includes(modal) && (
          <Field
            label={modal === "wrap" ? "Distilled document" : "Content"}
            hint="Plain text and Markdown are preserved in document history."
          >
            <textarea
              key={`${targetDocument}-${conversation?.wrapDraft || ""}`}
              name="content"
              required
              rows={12}
              defaultValue={
                selectedRevision?.content ||
                (modal === "wrap" ? conversation?.wrapDraft : "") ||
                ""
              }
              placeholder={
                modal === "wrap"
                  ? "Purpose\n\nDecisions\n\nUseful context\n\nNext steps"
                  : "Write the context worth preserving…"
              }
            />
          </Field>
        )}
        {modal === "wrap" && (
          <fieldset>
            <legend>Source messages</legend>
            {messages.length ? (
              messages.map((message) => (
                <label className="checkbox" key={message.id}>
                  <input
                    type="checkbox"
                    name="sourceMessageIds"
                    value={message.id}
                    defaultChecked
                  />
                  <span>
                    {message.role === "user" ? "You" : "Workspace"}:{" "}
                    {message.content.slice(0, 110)}
                  </span>
                </label>
              ))
            ) : (
              <p className="quiet">No messages to link yet.</p>
            )}
          </fieldset>
        )}
        {modal === "work" && (
          <>
            <Field
              label="What do you want to get done?"
              hint="A sentence is enough. The planner asks what it needs, proposes options and works out the details with you."
            >
              <textarea
                name="description"
                rows={5}
                required
                autoFocus
                placeholder="For example: make paused work items explain why they stopped."
              />
            </Field>
            {readyRepositories.length > 1 ? (
              <Field label="Repository">
                <select name="repositoryId" required defaultValue="">
                  <option value="" disabled>
                    Choose a repository
                  </option>
                  {readyRepositories.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              !readyRepositories.length && (
                <p className="quiet">
                  This project has no ready repository yet, so the work item
                  stays a draft until one is connected.
                </p>
              )
            )}
          </>
        )}
        {modal === "editWork" && (
          <>
            <Field label="Scope and success criteria">
              <textarea
                name="description"
                rows={5}
                required
                defaultValue={workItem?.description}
                placeholder="Describe what should be different, and how you will know it is done."
              />
            </Field>
            <Field label="Writable repository">
              <select name="repositoryId" defaultValue={workItem?.repositoryId}>
                <option value="">Choose a repository</option>
                {state.repositories
                  .filter((item) => item.projectId === project?.id)
                  .map((item) => (
                    <option
                      key={item.id}
                      value={item.id}
                      disabled={item.setupStatus !== "ready"}
                    >
                      {item.name}
                      {item.setupStatus !== "ready" ? " (setting up)" : ""}
                    </option>
                  ))}
              </select>
            </Field>
            <fieldset>
              <legend>Selected project documents</legend>
              {state.documents
                .filter((item) => item.projectId === project?.id)
                .map((item) => (
                  <label className="checkbox" key={item.id}>
                    <input
                      type="checkbox"
                      name="documentIds"
                      value={item.id}
                      defaultChecked={workItem?.documentIds.includes(item.id)}
                    />
                    {item.title}
                  </label>
                ))}
              {!state.documents.some(
                (item) => item.projectId === project?.id,
              ) && <small>No project documents yet.</small>}
            </fieldset>
            <fieldset>
              <legend>Wait for these work items</legend>
              {state.workItems
                .filter(
                  (item) =>
                    item.projectId === project?.id &&
                    !item.archivedAt &&
                    !["delivered", "closed"].includes(item.status) &&
                    item.id !== workItem?.id,
                )
                .map((item) => (
                  <label className="checkbox" key={item.id}>
                    <input
                      type="checkbox"
                      name="dependsOn"
                      value={item.id}
                      defaultChecked={workItem?.dependsOn.includes(item.id)}
                    />
                    {item.title}
                  </label>
                ))}
              {!state.workItems.some(
                (item) =>
                  item.projectId === project?.id &&
                  !item.archivedAt &&
                  !["delivered", "closed"].includes(item.status),
              ) && <small>No unfinished work to depend on.</small>}
            </fieldset>
            <Field label="Previously agreed next milestone (optional)">
              <textarea
                name="nextMilestone"
                rows={3}
                defaultValue={workItem?.nextMilestone}
                placeholder="After delivery, prepare a plan for this agreed next outcome."
              />
            </Field>
            <p className="quiet">
              The planner keeps these current as you discuss the plan. It can
              add a prerequisite, but only you can remove one.
              {workItem?.status === "awaiting_approval" &&
                " Saving reopens the plan: it needs a new review before approval."}
            </p>
          </>
        )}
        {modal === "repository" && (
          <>
            <Field
              label="GitHub repository"
              hint="Paste a GitHub URL or enter owner/repository."
            >
              <input
                name="remote"
                required
                autoFocus
                placeholder="owner/repository"
              />
            </Field>
            <p className="quiet">
              The workspace will clone it, find its default branch, and use your
              planning agent to discover how to install dependencies, test and
              build it. Setup continues in the background.
            </p>
          </>
        )}
        {modal === "monitor" && (
          <>
            <Field label="Monitor type">
              <select
                name="kind"
                value={kind}
                onChange={(e) => setKind(e.target.value)}
              >
                <option value="http">HTTP endpoint</option>
                <option value="heartbeat">Process heartbeat</option>
                <option value="job">Scheduled job</option>
              </select>
            </Field>
            {kind === "http" && (
              <Field label="Endpoint URL">
                <input
                  name="url"
                  type="url"
                  required
                  placeholder="https://example.com/health"
                />
              </Field>
            )}
            {kind === "job" && (
              <Field
                label="Expected schedule"
                hint="Five-field cron expression, interpreted in the timezone below."
              >
                <input name="schedule" required placeholder="0 9 * * *" />
              </Field>
            )}
            <Field label="Timezone">
              <input
                name="timezone"
                required
                defaultValue={
                  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
                }
              />
            </Field>
            <div className="form-columns">
              <Field label="Interval (seconds)">
                <input
                  type="number"
                  name="intervalSeconds"
                  min="30"
                  required
                  defaultValue={300}
                />
              </Field>
              <Field label="Grace (seconds)">
                <input
                  type="number"
                  name="graceSeconds"
                  min="0"
                  required
                  defaultValue={300}
                />
              </Field>
              <Field label="Maximum runtime (seconds)">
                <input
                  type="number"
                  name="maxRuntimeSeconds"
                  min="1"
                  required
                  defaultValue={3600}
                />
              </Field>
            </div>
            {kind !== "http" && (
              <p className="quiet">
                A reporting token will be shown once after registration. Keep
                your existing scheduler and send authenticated reports.
              </p>
            )}
          </>
        )}
        <div className="form-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          {modal === "work" ? (
            <>
              <button
                type="submit"
                value="implement"
                className="secondary"
                disabled={busy}
                title="Skip planning and go straight to implementation"
              >
                Implement directly
              </button>
              <button type="submit" value="plan" disabled={busy}>
                Start planning
              </button>
            </>
          ) : (
            <button disabled={busy}>
              {busy
                ? "Saving…"
                : modal === "wrap"
                  ? "Save document & wrap up"
                  : "Save"}
            </button>
          )}
        </div>
      </form>
    </Dialog>
  );
}

function HarnessVersions({ catalogs }: { catalogs: HarnessCatalog[] }) {
  if (!catalogs.length)
    return (
      <p className="quiet">
        Model lists update once the execution worker reports its harnesses.
      </p>
    );
  const names = { codex: "Codex", claude: "Claude Code" };
  const failure = catalogs.find((catalog) => catalog.updateError)?.updateError;
  return (
    <>
      <p className="quiet">
        Kept on the latest releases:{" "}
        {catalogs
          .map((catalog) => `${names[catalog.harness]} ${catalog.version}`)
          .join(" · ")}
        . Checked {date(catalogs[0].checkedAt)}.
      </p>
      {failure && (
        <div className="error">
          The last update failed, so runs use the versions above. {failure}
        </div>
      )}
    </>
  );
}
const settingsRoles: SettingsRole[] = [
  "conversation",
  "planning",
  "implementation",
  "review",
];
const preferredEffort = (supported: Effort[], fallback?: Effort) =>
  fallback || (supported.includes("high") ? "high" : supported[0]);
function HarnessFields({
  role,
  config,
  catalogs,
  optional,
  prefix,
}: {
  role: string;
  config: Settings["roles"]["planning"];
  catalogs: HarnessCatalog[];
  /** Leaving the model unchosen is allowed, e.g. for no fallback. */
  optional?: string;
  /** Names these fields apart from others in the same form. */
  prefix?: string;
}) {
  const [harness, setHarness] = useState(config.harness);
  const [model, setModel] = useState(config.model);
  const models = harnessModels(harness, catalogs);
  const selected = models.find((option) => option.id === model);
  const supported = selected?.efforts || efforts;
  const [effort, setEffort] = useState(() =>
    supported.includes(config.effort as Effort)
      ? config.effort
      : preferredEffort(supported, selected?.defaultEffort),
  );
  // Keep a saved identifier the catalog does not list, e.g. from CODEX_MODEL.
  const saved =
    harness === config.harness &&
    config.model &&
    !models.some((option) => option.id === config.model)
      ? config.model
      : "";
  function chooseModel(id: string) {
    setModel(id);
    const next = models.find((option) => option.id === id);
    if (next && !next.efforts.includes(effort as Effort))
      setEffort(preferredEffort(next.efforts, next.defaultEffort));
  }
  return (
    <>
      <Field label={prefix ? `${prefix} harness` : "Harness"}>
        <select
          name={`${role}.harness`}
          value={harness}
          onChange={(event) => {
            const next = event.target.value as Harness;
            setHarness(next);
            setModel(next === config.harness ? config.model : "");
          }}
        >
          <option value="codex">Codex</option>
          <option value="claude">Claude Code</option>
        </select>
      </Field>
      <Field label={prefix ? `${prefix} model` : "Model"}>
        <select
          name={`${role}.model`}
          value={model}
          required={!optional}
          onChange={(event) => chooseModel(event.target.value)}
        >
          <option value="">{optional || "Choose a model"}</option>
          {models.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name} ({option.id})
            </option>
          ))}
          {saved && <option value={saved}>{saved}</option>}
        </select>
      </Field>
      <Field label={prefix ? `${prefix} reasoning effort` : "Reasoning effort"}>
        <select
          name={`${role}.effort`}
          value={effort}
          onChange={(event) => setEffort(event.target.value)}
        >
          {supported.map((level) => (
            <option key={level} value={level}>
              {effortNames[level]}
              {level === selected?.defaultEffort ? " (model default)" : ""}
            </option>
          ))}
        </select>
      </Field>
    </>
  );
}
function SettingsView({
  settings,
  catalogs,
  busy,
  onSave,
  onLogout,
}: {
  settings?: Settings;
  catalogs: HarnessCatalog[];
  busy: boolean;
  onSave: (values: unknown) => Promise<void>;
  onLogout: () => Promise<void>;
}) {
  const [error, setError] = useState("");
  if (!settings)
    return (
      <Empty title="Settings unavailable">Try refreshing the workspace.</Empty>
    );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const form = new FormData(event.currentTarget);
    const config = (prefix: string) => ({
      harness: form.get(`${prefix}.harness`),
      model: form.get(`${prefix}.model`),
      effort: form.get(`${prefix}.effort`),
    });
    const configs = (suffix: string) =>
      Object.fromEntries(
        settingsRoles.map((role) => [role, config(`${role}${suffix}`)]),
      );
    try {
      await onSave({
        concurrency: Number(form.get("concurrency")),
        maxReviewAttempts: Number(form.get("maxReviewAttempts")),
        roles: configs(""),
        fallbacks: configs(".fallback"),
      });
    } catch (failure) {
      setError((failure as Error).message);
    }
  }
  return (
    <>
      <form
        className="panel settings-form"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <h2>Native harnesses</h2>
        <p className="quiet">
          Use your existing Codex and Claude Code subscriptions. Model settings
          are recorded per run. No paid API fallback.
        </p>
        <HarnessVersions catalogs={catalogs} />
        {error && <div className="error">{error}</div>}
        {settingsRoles.map((role) => (
          <fieldset className="role-settings" key={role}>
            <legend>{label(role)}</legend>
            <div className="form-columns">
              <HarnessFields
                role={role}
                config={settings.roles[role]}
                catalogs={catalogs}
              />
            </div>
            <p className="quiet fallback-hint">
              Fallback: on a usage limit or expired sign-in, continue here at
              once instead of waiting. The item keeps it for later {label(role)}{" "}
              runs.
            </p>
            <div className="form-columns">
              <HarnessFields
                role={`${role}.fallback`}
                config={
                  settings.fallbacks?.[role] || {
                    harness:
                      settings.roles[role].harness === "claude"
                        ? "codex"
                        : "claude",
                    model: "",
                    effort: "high",
                  }
                }
                catalogs={catalogs}
                optional="No fallback"
                prefix="Fallback"
              />
            </div>
          </fieldset>
        ))}
        <div className="form-columns">
          <Field
            label="Concurrent execution slots"
            hint="Start with one on a small server."
          >
            <input
              type="number"
              name="concurrency"
              required
              min="1"
              max="4"
              defaultValue={settings.concurrency}
            />
          </Field>
          <Field
            label="Automatic repair rounds"
            hint="Plan review findings go back to the planner automatically; the plan comes to you after at most this many reviews. Code review findings and failed CI checks are repaired automatically, sharing this many rounds each time you start implementation. With 1, findings always come to you."
          >
            <input
              type="number"
              name="maxReviewAttempts"
              required
              min="1"
              max="5"
              defaultValue={settings.maxReviewAttempts}
            />
          </Field>
        </div>
        <button disabled={busy}>{busy ? "Saving…" : "Save settings"}</button>
      </form>
      <div className="logout-row">
        <p className="quiet">Signed in with your GitHub account.</p>
        <button
          className="secondary"
          disabled={busy}
          onClick={() => {
            void onLogout().catch(() => {});
          }}
        >
          Sign out
        </button>
      </div>
    </>
  );
}
