import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { ApprovalPlace, ApprovalView } from "../contract/approvals.ts";
import type { Model, Project, Session, SessionView } from "../shared/types.ts";
import { Approvals } from "./Approvals.tsx";
import {
  archiveBlocked,
  canRetryDelivery,
  deliveryState,
  mergeAvailability,
} from "./Delivery.tsx";
import { Launcher, NewSession } from "./Launcher.tsx";
import type { OperationsView } from "./Operations.tsx";
import { Overview } from "./Overview.tsx";
import { NavToggle } from "./Primitives.tsx";
import {
  ProjectPage,
  isProjectTab,
  projectPlace,
  type ProjectTab,
} from "./Project.tsx";
import { ProjectSetup } from "./ProjectSetup.tsx";
import { QuotaDialog, useQuotaClock } from "./Quotas.tsx";
import { SettingsDialog } from "./Settings.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { SnippetNames } from "./Snippets.tsx";
import { StatusDot } from "./Status.tsx";
import { Workbench } from "./Workbench.tsx";
import {
  defaults,
  draftKey,
  isPlanOnlySession,
  lastProjectKey,
  noSnippets,
  readMemory,
  showsHostUpdate,
  uuid,
  type HostUpdate,
  type LaunchRequest,
} from "./app-types.ts";
import {
  linkedProject,
  linkedSession,
  onProjectLink,
} from "./notifications.ts";
import { currentPlace, onPlace, visit } from "./places.ts";
import {
  appTitle,
  isArchiveKey,
  isLaunchKey,
  isMergeKey,
  narrowScreen,
  signInHref,
  useKeyboardViewport,
} from "./platform.ts";
import { Icon, api } from "./ui.tsx";
import { useWorkbenchSync } from "./workbench-sync.ts";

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
        (merging &&
          (project.scope ||
            open.session.orchestrate ||
            isPlanOnlySession(open, project))) ||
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
        JSON.stringify({
          ...defaults,
          panel:
            b.mode === "orchestrate" || b.mode === "plan"
              ? "artifacts"
              : defaults.panel,
          mode: b.mode,
        }),
      );
      // Open the new session with its prompt showing, not a loading screen.
      setView(await load(sessionId));
      choose(sessionId);
    });
  }
  // The provider in use stands out in the quota summary: the open session's, else the default for new sessions.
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
              hosted: Boolean(state.host && !state.host.local),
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
