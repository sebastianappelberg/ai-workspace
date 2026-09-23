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
} from "../shared/types";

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
  modelConfigured,
  busy,
  submit,
  onInvestigate,
}: {
  repository: Repository;
  run?: Run;
  workerOnline: boolean;
  modelConfigured: boolean;
  busy: boolean;
  submit: (path: string, values: unknown) => Promise<unknown>;
  onInvestigate: (runId: string) => Promise<void>;
}) {
  const [guidance, setGuidance] = useState("");
  const [error, setError] = useState("");
  const ready = !repository.setupStatus || repository.setupStatus === "ready";
  const resumable = run && ["paused", "failed"].includes(run.status);
  const status = ready
    ? "ready"
    : repository.setupStatus === "needs_input"
      ? "needs input"
      : run?.status || "queued";
  async function action(path: string, values: unknown) {
    setError("");
    try {
      await submit(path, values);
      setGuidance("");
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
          {!modelConfigured && !run.model
            ? "Choose a planning model in Settings to begin setup."
            : !workerOnline
              ? "Waiting for the execution worker. Setup will start when it connects."
              : "Waiting for an execution slot."}
        </p>
      )}
      {run?.status === "running" && (
        <p role="status">Cloning and inspecting the repository…</p>
      )}
      {repository.setupSummary && (
        <p className="prose">{repository.setupSummary}</p>
      )}
      {!!repository.verification.length && (
        <details>
          <summary>Discovered verification commands</summary>
          <pre>{repository.verification.join("\n")}</pre>
          <p className="quiet">
            These commands will run when approved work reaches verification.
            Repository setup does not run them.
          </p>
        </details>
      )}
      {repository.setupQuestion && (
        <form
          className="editor-form"
          onSubmit={(e) => {
            e.preventDefault();
            void action(`/api/repositories/${repository.id}/setup`, {
              guidance,
            });
          }}
        >
          <p>{repository.setupQuestion}</p>
          <Field label={`Answer for ${repository.name}`}>
            <textarea
              required
              value={guidance}
              onChange={(e) => setGuidance(e.target.value)}
            />
          </Field>
          <button disabled={busy}>Continue setup</button>
        </form>
      )}
      {resumable && (
        <>
          <p className="prose">
            {run.output ||
              "Setup was interrupted. The checkout has been preserved."}
          </p>
          <button
            className="secondary"
            disabled={busy}
            onClick={() => void action(`/api/runs/${run.id}/resume`, {})}
          >
            Retry setup
          </button>
          <button
            className="text-button"
            disabled={busy}
            onClick={() =>
              void onInvestigate(run.id).catch((failure) =>
                setError(failure.message),
              )
            }
          >
            Ask agent
          </button>
        </>
      )}
      {run && (
        <details>
          <summary>Setup run details</summary>
          <p className="quiet">
            {run.harness} · configured model: {run.model || "not configured"}
          </p>
          <p className="quiet">
            {run.actualModel
              ? `Model used: ${run.actualModel}`
              : run.agentStarted || run.sessionId || run.status === "succeeded"
                ? "The harness has not reported its model identity."
                : "Agent has not started. No model has been used yet."}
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
  const [modal, setModal] = useState<Modal>(null);
  const [toast, setToast] = useState("");
  const [token, setToken] = useState("");
  const [notificationStatus, setNotificationStatus] = useState(
    typeof Notification === "undefined"
      ? "unsupported"
      : Notification.permission,
  );
  const observed = useRef<Set<string> | null>(null);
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
    const timer = window.setInterval(() => {
      void refresh();
    }, 5000);
    return () => clearInterval(timer);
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
    setView(next);
    setSelected(id);
    setError("");
  }
  async function investigate(runId: string) {
    const conversation = await mutate(`/api/runs/${runId}/investigate`, {});
    setProjectId(conversation.projectId);
    go("conversations", conversation.id);
  }
  function switchProject(id: string) {
    setProjectId(id);
    go("overview");
  }
  const project = state?.projects.find((item) => item.id === projectId);
  const conversations =
    state?.conversations.filter((item) => item.projectId === projectId) ?? [];
  const documents =
    state?.documents.filter((item) => item.projectId === projectId) ?? [];
  const work =
    state?.workItems.filter((item) => item.projectId === projectId) ?? [];
  const monitors =
    state?.monitors.filter((item) => item.projectId === projectId) ?? [];
  const attention = state?.attention.filter((item) => !item.resolvedAt) ?? [];
  const unread = attention.filter((item) => !item.readAt).length;
  const conversation = conversations.find((item) => item.id === selected);
  const document = documents.find((item) => item.id === selected);
  const workItem = work.find((item) => item.id === selected);
  const titles: Record<View, string> = {
    overview: project?.name ?? "Your workspace",
    conversations: "Conversations",
    documents: "Documents",
    work: "Work items",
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
              {view === "work" && (
                <button onClick={() => setModal("work")}>＋ Work item</button>
              )}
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
                          !["draft", "delivered", "failed"].includes(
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
                      modelConfigured={
                        !!state.settings[0]?.roles.planning.model.trim()
                      }
                      busy={busy}
                      submit={mutate}
                      onInvestigate={investigate}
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
                      <small>{date(item.updatedAt)}</small>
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
                            : "Project conversation"}
                        </small>
                      </div>
                      <button
                        className="secondary"
                        disabled={!!conversation.wrappedAt}
                        onClick={() => setModal("wrap")}
                      >
                        Wrap up ↗
                      </button>
                    </div>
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
                            <div className="prose">{item.content}</div>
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
                        .map((run) => (
                          <div className="run-notice" key={run.id}>
                            <Badge value={run.status} />{" "}
                            {run.status === "queued"
                              ? state.workerOnline
                                ? "Waiting for an execution slot."
                                : "Waiting for the execution worker."
                              : run.output || run.checkpoint || label(run.role)}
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
                          </div>
                        ))}
                    </div>
                    {!conversation.wrappedAt && (
                      <button
                        className="text-button"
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
                      busy={
                        busy ||
                        !!conversation.wrappedAt ||
                        state.runs.some(
                          (r) =>
                            r.conversationId === selected &&
                            ["queued", "running"].includes(r.status),
                        )
                      }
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
                {work
                  .slice()
                  .reverse()
                  .map((item) => (
                    <button
                      className={`item-card ${item.id === selected ? "selected" : ""}`}
                      key={item.id}
                      onClick={() => setSelected(item.id)}
                    >
                      <Badge value={item.status} />
                      <h3>{item.title}</h3>
                      <p>{item.description.slice(0, 100)}</p>
                      <small>{date(item.updatedAt)}</small>
                    </button>
                  ))}
                {!work.length && (
                  <Empty title="Make room for progress">
                    Describe an outcome. Review the plan before implementation
                    begins.
                  </Empty>
                )}
              </section>
              <section className="detail-panel">
                {workItem ? (
                  <WorkDetail
                    onInvestigate={investigate}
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
                    onAction={async (action, feedback) => {
                      await mutate(`/api/work-items/${selected}/actions`, {
                        action,
                        feedback,
                      });
                      setToast("Work item updated");
                    }}
                  />
                ) : (
                  <Empty title="One thoughtful step at a time">
                    Choose a work item to see its plan, reviews, and
                    verification evidence.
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
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => {
                        void mutate(
                          `/api/monitors/${monitor.id}/investigate`,
                          {},
                        )
                          .then((item) => go("work", item.id))
                          .catch(() => {});
                      }}
                    >
                      Investigate & propose a fix ↗
                    </button>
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
            <>
              <div className="panel">
                <GitHubConnectionCard
                  connection={state.github || { status: "disconnected" }}
                  busy={busy}
                  submit={mutate}
                />
              </div>
              <SettingsView
                settings={state.settings[0]}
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
            </>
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

function MessageComposer({
  busy,
  onSend,
}: {
  busy: boolean;
  onSend: (content: string) => Promise<void>;
}) {
  const [content, setContent] = useState("");
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        if (content.trim())
          void onSend(content.trim())
            .then(() => setContent(""))
            .catch(() => {});
      }}
    >
      <textarea
        aria-label="Your message"
        placeholder="Think out loud. Ask a question. Start somewhere."
        value={content}
        onChange={(e) => setContent(e.target.value)}
        required
        rows={3}
      />
      <div>
        <small>
          Only this project’s selected context is shared with the agent.
        </small>
        <button disabled={busy || !content.trim()}>Send ↗</button>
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
function WorkDetail({
  onInvestigate,
  item,
  state,
  busy,
  onAction,
  onEdit,
  onPreview,
}: {
  onInvestigate: (runId: string) => Promise<void>;
  onEdit: () => void;
  onPreview: (id: string) => Promise<void>;
  item: WorkItem;
  state: WorkspaceState;
  busy: boolean;
  onAction: (action: string, feedback?: string) => Promise<void>;
}) {
  const [feedback, setFeedback] = useState("");
  const runs = state.runs.filter((run) => run.workItemId === item.id);
  function action(value: string) {
    void onAction(value, value === "feedback" ? feedback : undefined)
      .then(() => setFeedback(""))
      .catch(() => {});
  }
  return (
    <>
      <div className="detail-heading">
        <div>
          <Badge value={item.status} />
          <h2>{item.title}</h2>
        </div>
        {item.status === "draft" && (
          <button className="secondary" onClick={onEdit}>
            Edit scope
          </button>
        )}
      </div>
      <div className="work-body">
        <p className="prose">{item.description}</p>
        <dl>
          <div>
            <dt>Repository</dt>
            <dd>
              {state.repositories.find((repo) => repo.id === item.repositoryId)
                ?.name ?? "No repository selected"}
            </dd>
          </div>
          <div>
            <dt>Selected documents</dt>
            <dd>
              {item.documentIds
                .map(
                  (id) => state.documents.find((doc) => doc.id === id)?.title,
                )
                .filter(Boolean)
                .join(", ") || "None"}
            </dd>
          </div>
          <div>
            <dt>Depends on</dt>
            <dd>
              {item.dependsOn
                .map(
                  (id) => state.workItems.find((work) => work.id === id)?.title,
                )
                .filter(Boolean)
                .join(", ") || "No dependencies"}
            </dd>
          </div>
          {item.branch && (
            <div>
              <dt>Delivery branch</dt>
              <dd className="mono">{item.branch}</dd>
            </div>
          )}
          {item.headCommit && (
            <div>
              <dt>Result commit</dt>
              <dd className="mono">{item.headCommit.slice(0, 12)}</dd>
            </div>
          )}
        </dl>
        <div className="approval-box">
          <span className="eyebrow">YOUR NEXT DECISION</span>
          {item.status === "draft" && (
            <>
              <p>
                Prepare a milestone plan and send it for independent review.
              </p>
              <button disabled={busy} onClick={() => action("plan")}>
                Prepare plan ↗
              </button>
            </>
          )}
          {item.status === "awaiting_approval" && (
            <>
              <p>
                Read the plan and independent review below. Approval authorizes
                implementation of this scope.
              </p>
              <button disabled={busy} onClick={() => action("approve")}>
                Approve plan
              </button>
            </>
          )}
          {item.status === "awaiting_acceptance" && (
            <>
              <p>
                Verify the result and review the evidence below. Final
                acceptance authorizes delivery through a branch and pull
                request.
              </p>
              <button disabled={busy} onClick={() => action("accept")}>
                Accept and authorize delivery
              </button>
            </>
          )}
          {["paused", "failed"].includes(item.status) && (
            <>
              <p>
                {item.status === "paused"
                  ? "Work is paused. Check the latest run for quota or recovery details."
                  : "A run needs attention. Review its output before retrying."}
              </p>
              <button disabled={busy} onClick={() => action("resume")}>
                Resume work
              </button>
            </>
          )}
          {![
            "draft",
            "awaiting_approval",
            "awaiting_acceptance",
            "paused",
            "failed",
          ].includes(item.status) && (
            <p>
              {item.status === "delivered"
                ? "This work has been delivered."
                : item.status === "accepted"
                  ? "Delivery is authorized and waiting for a slot."
                  : "Work is moving through the agreed workflow. Review run evidence below."}
            </p>
          )}
          {item.productionChange &&
            !item.productionApprovedAt &&
            item.status === "awaiting_approval" && (
              <div className="production-gate">
                <p>
                  This work includes a production change and requires your
                  explicit approval.
                </p>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => action("approve_production")}
                >
                  Approve production change
                </button>
              </div>
            )}
        </div>
        {item.pullRequest && (
          <a
            className="button secondary"
            href={item.pullRequest}
            target="_blank"
            rel="noreferrer"
          >
            Open pull request ↗
          </a>
        )}
        <h3>Milestone plan</h3>
        <div className="prose plan-content">
          {item.plan ||
            "The plan will appear here after planning and independent review."}
        </div>
        {["awaiting_approval", "awaiting_acceptance"].includes(item.status) && (
          <form
            className="feedback-form"
            onSubmit={(e) => {
              e.preventDefault();
              action("feedback");
            }}
          >
            <Field label="Feedback for the next pass">
              <textarea
                required
                rows={3}
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                placeholder="What should change?"
              />
            </Field>
            <button className="secondary" disabled={busy || !feedback.trim()}>
              Request changes
            </button>
          </form>
        )}
        <h3>Artifacts and previews</h3>
        {state.artifacts
          .filter((artifact) => artifact.workItemId === item.id)
          .map((artifact) => (
            <div key={artifact.id}>
              <a
                className="artifact-link"
                href={`/api/artifacts/${artifact.id}/download`}
                target="_blank"
                rel="noreferrer"
              >
                ▤ {artifact.name} ↗
              </a>
              {artifact.mime === "text/html" && (
                <button
                  className="text-button"
                  onClick={() => {
                    void onPreview(artifact.id).catch(() => {});
                  }}
                >
                  Open protected preview ↗
                </button>
              )}
            </div>
          ))}
        {!state.artifacts.some(
          (artifact) => artifact.workItemId === item.id,
        ) && <p className="quiet">No artifacts have been produced yet.</p>}
        <h3>Verification & review evidence</h3>
        {runs
          .slice()
          .reverse()
          .map((run) => (
            <details className="run-detail" key={run.id}>
              <summary>
                <span>
                  {label(run.role)} <small>Attempt {run.attempt}</small>
                </span>
                <Badge value={run.status} />
              </summary>
              {["failed", "paused"].includes(run.status) && (
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => void onInvestigate(run.id).catch(() => {})}
                >
                  Ask agent
                </button>
              )}
              <dl>
                <div>
                  <dt>Harness / model</dt>
                  <dd>
                    {run.harness} / {run.model || "not configured"} (requested);{" "}
                    {run.actualModel || "actual model not reported"}
                  </dd>
                </div>
                <div>
                  <dt>Effort</dt>
                  <dd>{run.effort || "default"}</dd>
                </div>
                <div>
                  <dt>Checkpoint</dt>
                  <dd>{run.checkpoint || "No checkpoint recorded"}</dd>
                </div>
                {run.reviewPassed !== undefined && (
                  <div>
                    <dt>Review</dt>
                    <dd>
                      {run.reviewPassed ? "Passed" : "Findings require changes"}
                    </dd>
                  </div>
                )}
                {run.retryAt && (
                  <div>
                    <dt>Retry after</dt>
                    <dd>{date(run.retryAt)}</dd>
                  </div>
                )}
              </dl>
              <pre>{run.output || "No output recorded yet."}</pre>
            </details>
          ))}
        {!runs.length && (
          <p className="quiet">
            Native run settings, checks, and independent reviews will be
            recorded here.
          </p>
        )}
        {item.nextMilestone && (
          <>
            <h3>Previously agreed next milestone</h3>
            <p className="prose">{item.nextMilestone}</p>
          </>
        )}
      </div>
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
  const conversationRepositories = state.repositories.filter(
    (repository) =>
      repository.projectId === conversationProjectId &&
      (!repository.setupStatus || repository.setupStatus === "ready"),
  );
  const titles: Record<Exclude<Modal, null>, string> = {
    project: "Make space for a project",
    editProject: "Project direction",
    conversation: "Start a conversation",
    document: "Create a document",
    work: "Define the next outcome",
    editWork: "Edit the approved scope draft",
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
    if (modal === "work" || modal === "editWork") {
      path =
        modal === "editWork"
          ? `/api/work-items/${workItem?.id}`
          : "/api/work-items";
      method = modal === "editWork" ? "PATCH" : "POST";
      values = {
        projectId,
        title: text("title"),
        description: text("description"),
        repositoryId: text("repositoryId") || undefined,
        documentIds: form.getAll("documentIds"),
        dependsOn: form.getAll("dependsOn"),
        productionChange: form.has("productionChange"),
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
        {["conversation", "document", "work", "editWork", "wrap"].includes(
          modal,
        ) && (
          <Field label={modal === "work" ? "Outcome" : "Title"}>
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
        {(modal === "work" || modal === "editWork") && (
          <>
            <Field label="Scope and success criteria">
              <textarea
                name="description"
                rows={5}
                required
                defaultValue={modal === "editWork" ? workItem?.description : ""}
                placeholder="Describe what should be different, and how you will know it is done."
              />
            </Field>
            <Field label="Writable repository">
              <select
                name="repositoryId"
                defaultValue={
                  modal === "editWork" ? workItem?.repositoryId : ""
                }
              >
                <option value="">Choose a repository</option>
                {state.repositories
                  .filter((item) => item.projectId === project?.id)
                  .map((item) => (
                    <option
                      key={item.id}
                      value={item.id}
                      disabled={
                        !!item.setupStatus && item.setupStatus !== "ready"
                      }
                    >
                      {item.name}
                      {item.setupStatus && item.setupStatus !== "ready"
                        ? " (setting up)"
                        : ""}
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
                      defaultChecked={
                        modal === "editWork" &&
                        workItem?.documentIds.includes(item.id)
                      }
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
                    item.status !== "delivered" &&
                    item.id !== (modal === "editWork" ? workItem?.id : ""),
                )
                .map((item) => (
                  <label className="checkbox" key={item.id}>
                    <input
                      type="checkbox"
                      name="dependsOn"
                      value={item.id}
                      defaultChecked={
                        modal === "editWork" &&
                        workItem?.dependsOn.includes(item.id)
                      }
                    />
                    {item.title}
                  </label>
                ))}
              {!state.workItems.some(
                (item) =>
                  item.projectId === project?.id && item.status !== "delivered",
              ) && <small>No unfinished work to depend on.</small>}
            </fieldset>
            <Field label="Previously agreed next milestone (optional)">
              <textarea
                name="nextMilestone"
                rows={3}
                defaultValue={
                  modal === "editWork" ? workItem?.nextMilestone : ""
                }
                placeholder="After delivery, prepare a plan for this agreed next outcome."
              />
            </Field>
            <label className="checkbox">
              <input
                type="checkbox"
                name="productionChange"
                defaultChecked={
                  modal === "editWork" && workItem?.productionChange
                }
              />{" "}
              Includes a production change
            </label>
            <p className="quiet">
              This creates a draft. Planning, implementation, and delivery have
              separate review and approval gates.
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
          <button disabled={busy}>
            {busy
              ? "Saving…"
              : modal === "wrap"
                ? "Save document & wrap up"
                : "Save"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function SettingsView({
  settings,
  busy,
  onSave,
  onLogout,
}: {
  settings?: Settings;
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
    const roles = Object.fromEntries(
      ["conversation", "planning", "implementation", "review"].map((role) => [
        role,
        {
          harness: form.get(`${role}.harness`),
          model: form.get(`${role}.model`),
          effort: form.get(`${role}.effort`),
        },
      ]),
    );
    try {
      await onSave({
        concurrency: Number(form.get("concurrency")),
        maxReviewAttempts: Number(form.get("maxReviewAttempts")),
        roles,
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
        {error && <div className="error">{error}</div>}
        {(
          ["conversation", "planning", "implementation", "review"] as const
        ).map((role) => (
          <fieldset className="role-settings" key={role}>
            <legend>{label(role)}</legend>
            <div className="form-columns">
              <Field label="Harness">
                <select
                  name={`${role}.harness`}
                  defaultValue={settings.roles[role].harness}
                >
                  <option value="codex">Codex</option>
                  <option value="claude">Claude Code</option>
                </select>
              </Field>
              <Field label="Model">
                <input
                  name={`${role}.model`}
                  defaultValue={settings.roles[role].model}
                  placeholder="Explicit model identifier"
                />
              </Field>
              <Field label="Reasoning effort">
                <input
                  name={`${role}.effort`}
                  defaultValue={settings.roles[role].effort}
                  placeholder="Harness default"
                />
              </Field>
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
          <Field label="Maximum review attempts">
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
