import {
  Fragment,
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ChevronDown,
  MoreHorizontal,
  Undo2,
} from "lucide-react";
import { harnessInfo } from "../shared/harnesses.ts";
import { modelDisplayName } from "../shared/models.ts";
import type {
  ArtifactVersion,
  Model,
  Project,
  SessionView,
  TurnMode,
  WorkspaceAction,
} from "../shared/types.ts";
import {
  ArtifactsPanel,
  Published,
  artifactKey,
  isResult,
} from "./Artifacts.tsx";
import { Changes, Files, TerminalPanel } from "./CodePanels.tsx";
import { Composer } from "./Composer.tsx";
import { ContextPanel } from "./ContextPanel.tsx";
import {
  DeliveryActions,
  DeliveryBar,
  MainChip,
  MainUpdateLine,
  ReviewActions,
  StoppedDelivery,
  archiveBlocked,
  deliveryRecovery,
  mainUpdates,
} from "./Delivery.tsx";
import { ModelFields } from "./Models.tsx";
import { PreviewPanel, usePreviewStart } from "./PreviewPanel.tsx";
import { Markdown, PopoverMenu, Review, closeMenu } from "./Primitives.tsx";
import {
  StatusDot,
  SubSessionReports,
  heldBy,
  shownStatus,
} from "./Status.tsx";
import { ActivityPanel } from "./Telemetry.tsx";
import {
  isPlanOnlySession,
  readMemory,
  type ActionRunner,
  type Panel,
  type State,
  type WorkbenchMemory,
} from "./app-types.ts";
import { onPlace, visit } from "./places.ts";
import { archiveKey, atBottom, mac, tabbedSession } from "./platform.ts";
import { Icon, api } from "./ui.tsx";

/** What a workspace agent did in a turn; the owner can undo each while nothing changed since. */
function WorkspaceActions({
  actions,
  open,
  action,
}: {
  actions: WorkspaceAction[];
  open: (id: string) => void;
  action: ActionRunner;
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

export function Workbench({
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
  action: ActionRunner;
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
  ].find((x) => x?.status === "paused" && x.retryAt && !x.resumeHeld)?.retryAt;
  // Workspace sessions have no repository or application of their own.
  const isWorkspace = !!project.scope;
  const isOrchestrate = !!s.orchestrate;
  const isPlanOnly = isPlanOnlySession(view, project);
  const canOrchestrate = isPlanOnly;
  const composerModes: readonly TurnMode[] = isOrchestrate
    ? ["orchestrate", "plan"]
    : canOrchestrate
      ? ["plan", "build", "orchestrate"]
      : ["plan", "build"];
  const sessionReview = s.reviewModel ?? state.defaultReviewModel;
  const reviewModel = pendingReviewModel ?? sessionReview;
  const reviewModelSaving = !!pendingReviewModel;
  const [memory, setMemory] = useState<WorkbenchMemory>(() => {
      const { draft, mode, ...panels } = readMemory(
        s.id,
        isWorkspace || isOrchestrate || isPlanOnly || !e.definition.ports.length
          ? "artifacts"
          : "preview",
      );
      return panels;
    }),
    [olderMessages, setOlderMessages] = useState<typeof view.messages>([]),
    [olderOffset, setOlderOffset] = useState(view.messageOffset),
    [modelOpen, setModelOpen] = useState(false),
    [modelSaving, setModelSaving] = useState(false),
    [model, setModel] = useState(s.model),
    [chosenPort, setPort] = useState(e.definition.ports[0]),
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
    [showJump, setShowJump] = useState(false),
    // Whether the reader is at the bottom of the conversation. Set from their
    // own scrolling, so refreshes only follow new content when they were there.
    following = useRef(true),
    // Where the conversation was after the last update, while it had a layout.
    measured = useRef<{ top: number; bottom: number }>(undefined);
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
    // Preserve the draft and mode owned by Composer during panel updates.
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
    // Open at the newest message. A scroll whose event has not arrived yet
    // still counts against the content before this update.
    const before = measured.current;
    if (before && node.scrollTop !== before.top)
      following.current = atBottom(node, before.bottom);
    if (following.current) node.scrollTop = node.scrollHeight;
    following.current = atBottom(node);
    setShowJump(!following.current);
    measureConversation(node);
  }, [view]);
  function measureConversation(node: HTMLElement) {
    measured.current = {
      top: node.scrollTop,
      bottom: node.scrollHeight - node.clientHeight,
    };
  }
  function showNewest() {
    following.current = true;
    setShowJump(false);
    const node = conversation.current;
    if (!node?.clientHeight) return;
    node.scrollTop = node.scrollHeight;
    measureConversation(node);
  }
  useEffect(() => {
    // The composer growing, collapsing or a touch keyboard opening shortens
    // the conversation; a reader following the newest message keeps it.
    const node = conversation.current;
    if (!node) return;
    const observer = new ResizeObserver(() => {
      if (following.current) showNewest();
      // Readers can now scroll past the old bottom without reaching the new one.
      else if (node.clientHeight) measureConversation(node);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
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
  ].filter((t) =>
    isWorkspace
      ? ["artifacts", "activity", "context"].includes(t.id)
      : isOrchestrate || isPlanOnly
        ? ["artifacts", "files", "activity", "context"].includes(t.id)
        : true,
  );
  // A project without preview ports (a CLI or library) has nothing to show there.
  const noPreview =
    !isWorkspace && !isOrchestrate && !isPlanOnly && !e.definition.ports.length;
  const panel = tabs.some((t) => t.id === memory.panel)
    ? memory.panel
    : "artifacts";
  // A phone shows one side at a time: behind its conversation the preview
  // would keep loading and running, spending the phone's data.
  const previewShown =
    panel === "preview" && (!tabbed || memory.mobile === "panel");
  const previewStart = usePreviewStart(path, e);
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
            {isOrchestrate && (
              <>
                {" · "}
                <span className="orchestrate-badge">Orchestrate</span>
              </>
            )}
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
          {!isWorkspace && !isOrchestrate && !isPlanOnly && (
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
            {!isWorkspace && !isOrchestrate && !isPlanOnly && (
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
              // A scroll can arrive before ResizeObserver while the keyboard
              // opens. Allow the same bottom tolerance against the previous
              // layout until the conversation has caught up with the resize.
              const before = measured.current;
              if (atBottom(node)) {
                following.current = true;
                measureConversation(node);
              } else {
                following.current =
                  following.current &&
                  !!before &&
                  atBottom(node, before.bottom);
              }
              setShowJump(!following.current);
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
          {showJump && (
            <div className="conversation-jump">
              <button
                className="icon-button"
                aria-label="Jump to latest"
                title="Jump to latest"
                type="button"
                onClick={() => {
                  showNewest();
                  conversation.current?.focus({ preventScroll: true });
                }}
              >
                <Icon icon={ArrowDown} />
              </button>
            </div>
          )}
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
            modes={composerModes}
            reviewModelSaving={reviewModelSaving}
            onAccepted={showNewest}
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
                <PreviewPanel
                  path={path}
                  session={s}
                  environment={e}
                  port={port}
                  onPortChange={setPort}
                  shown={previewShown}
                  start={previewStart}
                  noPreview={noPreview}
                  select={select}
                  setup={setup}
                  action={action}
                />
              )}
              {panel === "artifacts" && (
                <ArtifactsPanel
                  view={view}
                  memory={memory}
                  update={update}
                  state={state}
                  action={action}
                />
              )}
              {panel === "changes" && (
                <Changes
                  path={path}
                  project={project}
                  view={view}
                  action={action}
                />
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
                  readOnlyView={isOrchestrate || isPlanOnly}
                  memory={memory}
                  update={update}
                  action={action}
                  reviewModelSaving={reviewModelSaving}
                />
              )}
              {panel === "terminal" && (
                <TerminalPanel
                  path={path}
                  session={s}
                  reviewModelSaving={reviewModelSaving}
                  action={action}
                />
              )}
              {panel === "context" && (
                <ContextPanel
                  path={path}
                  view={view}
                  project={project}
                  hasRuntime={!isWorkspace && !isOrchestrate && !isPlanOnly}
                  setup={setup}
                  action={action}
                />
              )}
            </Suspense>
          </div>
          {view.delivery && (
            <DeliveryBar
              path={path}
              view={view}
              project={project}
              action={action}
            />
          )}
        </section>
      </div>
    </div>
  );
}
