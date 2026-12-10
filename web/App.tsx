import type { OperationsView } from "./Operations.tsx";
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useId,
  useState,
  useMemo,
  lazy,
  Suspense,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  Plus,
  Search,
  X,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  MoreHorizontal,
  RotateCw,
  Monitor,
  Square,
  Archive,
  ArchiveRestore,
  Undo2,
} from "lucide-react";
import type {
  Project,
  Session,
  SessionView,
  Model,
  Artifact,
  ArtifactVersion,
  ViewArtifact,
  EnvironmentDefinition,
  DefinitionValidation,
  HarnessCatalog,
  TurnMode,
  Activity,
  WorkspaceAction,
  Execution,
  TokenUsage,
  Delivery,
} from "../shared/types.ts";
import { proposalMime } from "../shared/workspace.ts";
import { SnippetNames, useSnippetCompletion } from "./Snippets.tsx";
import { ciHeadline } from "../shared/ci.ts";
import { baseBranch, binaryArtifact, testExitCode } from "../shared/types.ts";
import { modelDisplayName } from "../shared/models.ts";
import { harnessInfo } from "../shared/harnesses.ts";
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
import { ThemeArtifact, isThemeArtifact } from "./Appearance.tsx";
import { FileDiff } from "./FileDiff.tsx";
import {
  linkedSession,
  linkedProject,
  onProjectLink,
} from "./notifications.ts";
import { currentPlace, onPlace, visit } from "./places.ts";
import { api, Icon, Select } from "./ui.tsx";
import { ModelFields, modelLabel } from "./Models.tsx";
import { Approvals } from "./Approvals.tsx";
import {
  ProjectPage,
  isProjectTab,
  projectPlace,
  type ProjectTab,
} from "./Project.tsx";
import type { ApprovalPlace, ApprovalView } from "../contract/approvals.ts";
import {
  defaultMode,
  defaults,
  draftKey,
  lastProjectKey,
  noSnippets,
  readMemory,
  showsHostUpdate,
  uuid,
  type ComposerMemory,
  type HostUpdate,
  type LaunchRequest,
  type Panel,
  type State,
  type WorkbenchMemory,
} from "./app-types.ts";
import {
  appTitle,
  archiveKey,
  atBottom,
  desktop,
  fitMessage,
  isArchiveKey,
  isLaunchKey,
  isMergeKey,
  mac,
  mergeKey,
  messageKey,
  narrowScreen,
  signInHref,
  tabbedSession,
  useKeyboardViewport,
} from "./platform.ts";
import {
  Markdown,
  NavToggle,
  PopoverMenu,
  Review,
  closeMenu,
} from "./Primitives.tsx";
import {
  ModeToggle,
  StatusDot,
  SubSessionReports,
  heldBy,
  operationLine,
  operationOpen,
  shownStatus,
} from "./Status.tsx";
import { useWorkbenchSync } from "./workbench-sync.ts";
import { QuotaDialog, useQuotaClock } from "./Quotas.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { Overview } from "./Overview.tsx";
import { Launcher, NewSession } from "./Launcher.tsx";
import { ProjectSetup } from "./ProjectSetup.tsx";
import { SettingsDialog } from "./Settings.tsx";
const CodeEditor = lazy(() => import("./Editor.tsx"));
const Shell = lazy(() => import("./Terminal.tsx"));
export default function App() {
  const [selected, setSelected] = useState<string | undefined>(
    // A tapped notification opens its session.
    () =>
      linkedProject
        ? undefined
        : linkedSession ||
          localStorage.getItem("selected-session") ||
          undefined,
  );
  const {
    state,
    view,
    setView,
    error,
    setError,
    connected,
    selectedRef,
    refresh,
    action,
    load,
    prefetch,
    cancelPrefetch,
    cachedView,
  } = useWorkbenchSync({ selected, setSelected });
  // The project whose page shows when no session is open.
  const [opened, setOpened] = useState<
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
    [dialog, setDialog] = useState<
      "launch" | "settings" | "project" | "quota" | null
    >(null),
    // The access an approval opened Settings at: a request, or a renewal.
    [accessFocus, setAccessFocus] =
      useState<Extract<ApprovalPlace, { kind: "access" }>>(),
    [projectId, setProjectId] = useState<string>(),
    [compact, setCompact] = useState(() => narrowScreen.matches),
    [navOpen, setNavOpen] = useState(false),
    // A phone starts new work in the main area instead of the launcher, in
    // its own project: settings dialogs choose a project of their own.
    [composing, setComposing] = useState<{ projectId?: string }>(),
    [hostSeen, setHostSeen] = useState(
      () => localStorage.getItem("host-update-seen") || "",
    ),
    // A short confirmation of what a key did, with its undo when it has one.
    [toast, setToast] = useState<{ text: string; undo?: () => void }>();
  // The release this page loaded, which later states may have moved past.
  const hostLoaded = useRef<{ revision?: string }>(undefined);
  if (state && !hostLoaded.current)
    hostLoaded.current = { revision: state.host?.revision };
  const seeHostUpdate = (update: HostUpdate) => {
    localStorage.setItem("host-update-seen", update.at);
    setHostSeen(update.at);
  };
  const workspaceNode = useRef<HTMLDivElement>(null),
    pendingReviewModelRef = useRef<Record<string, Model>>({});
  const [pendingReviewModels, setPendingReviewModels] = useState<
    Record<string, Model>
  >({});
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
        const cached = place.session && cachedView(place.session);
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
    const change = () => setCompact(narrowScreen.matches);
    narrowScreen.addEventListener("change", change);
    return () => narrowScreen.removeEventListener("change", change);
  }, []);
  // On narrow screens the sidebar is a drawer: it closes whenever the owner
  // navigates, opens a dialog, presses Escape, or widens the window.
  useEffect(() => setNavOpen(false), [compact, selected, dialog]);
  // Opening a session, also from a notification, leaves new work for later.
  useEffect(() => setComposing(undefined), [selected]);
  // Widening the window takes the new work in hand to the launcher.
  useEffect(() => {
    if (!compact && composing) {
      setComposing(undefined);
      setProjectId(composing.projectId);
      setDialog("launch");
    }
  }, [compact]);
  useKeyboardViewport(workspaceNode);
  function choose(id: string) {
    // Opening the session loads it; a pending hover prefetch would repeat that.
    cancelPrefetch();
    const cached = cachedView(id);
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
    cancelPrefetch();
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
    cancelPrefetch();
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
  // Summarize the provider in use: the open session's, else the default for new sessions.
  const quotaProvider =
    (view?.session.id === selected && view?.session.model.harness) ||
    state?.settings.defaultProvider ||
    "codex";
  const quotaNow = useQuotaClock(state?.quotas);
  const snippetNames = state?.snippets ?? noSnippets;
  return (
    <SnippetNames.Provider value={snippetNames}>
      <div
        className={`workspace ${compact && navOpen ? "nav-open" : ""}`}
        ref={workspaceNode}
      >
        <Sidebar
          state={state}
          workspace={workspace}
          projects={projects}
          selected={selected}
          openedProjectId={opened?.id}
          inbox={inbox}
          compact={compact}
          navOpen={navOpen}
          setNavOpen={setNavOpen}
          connected={connected}
          quotaProvider={quotaProvider}
          quotaNow={quotaNow}
          onHome={() => {
            setSelected(undefined);
            setOpened(undefined);
            setInbox(false);
            setComposing(undefined);
            setNavOpen(false);
          }}
          onLaunch={launch}
          onOpenInbox={openInbox}
          onOpenProject={(id) => openProject(id)}
          onSelectSession={choose}
          prefetch={prefetch}
          onOpenQuota={() => setDialog("quota")}
          onOpenSettings={() => setDialog("settings")}
        />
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
            <Overview
              state={state}
              projects={projects}
              nav={<NavToggle open={navOpen} onOpen={() => setNavOpen(true)} />}
              onLaunch={launch}
              onSelectSession={choose}
              prefetch={prefetch}
              onOpenProject={(id) => openProject(id)}
              onCreateProject={() => {
                setProjectId(undefined);
                setDialog("project");
              }}
              action={action}
            />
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
