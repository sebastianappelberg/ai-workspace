import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Inbox,
  Orbit,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings as SettingsIcon,
  X,
} from "lucide-react";
import type { HarnessId } from "../shared/harnesses.ts";
import type { Project } from "../shared/types.ts";
import { OperationsDot } from "./Operations.tsx";
import { QuotaSummaryButton } from "./Quotas.tsx";
import { StatusDot, needsAttention, shownStatus } from "./Status.tsx";
import type { State } from "./app-types.ts";
import { launchKey, useDrawerSwipe } from "./platform.ts";
import { foldTree, sessionTree } from "./session-tree.ts";
import { closeWatcher } from "./swipe.ts";
import { Icon } from "./ui.tsx";

export function Sidebar({
  state,
  workspace,
  projects,
  selected,
  openedProjectId,
  inbox,
  compact,
  navOpen,
  setNavOpen,
  connected,
  quotaProvider,
  quotaNow,
  onHome,
  onLaunch,
  onOpenInbox,
  onOpenProject,
  onSelectSession,
  prefetch,
  onOpenQuota,
  onOpenSettings,
}: {
  state: State | undefined;
  workspace: Project | undefined;
  projects: Project[];
  selected: string | undefined;
  openedProjectId: string | undefined;
  inbox: boolean;
  compact: boolean;
  navOpen: boolean;
  setNavOpen: (open: boolean) => void;
  connected: boolean;
  quotaProvider: HarnessId;
  quotaNow: number;
  onHome: () => void;
  onLaunch: (projectId?: string) => void;
  onOpenInbox: () => void;
  onOpenProject: (id: string) => void;
  onSelectSession: (id: string) => void;
  prefetch: (id: string) => {
    onPointerEnter: () => void;
    onPointerLeave: () => void;
  };
  onOpenQuota: () => void;
  onOpenSettings: () => void;
}) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem("sidebar-collapsed") === "true",
  );
  // Sessions whose sub-sessions the owner folded away in the sidebar.
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => {
    try {
      const ids = JSON.parse(
        localStorage.getItem("folded-sub-sessions") ?? "[]",
      );
      return new Set(Array.isArray(ids) ? ids.map(String) : []);
    } catch {
      return new Set();
    }
  });
  // The sidebar's one Tab stop; arrow keys move it.
  const [navFocus, setNavFocus] = useState<string>();
  const sidebar = useRef<HTMLElement>(null),
    backdrop = useRef<HTMLDivElement>(null);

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

  // The sidebar's Tab stop follows the open session.
  useEffect(() => setNavFocus(undefined), [selected]);

  useDrawerSwipe(sidebar, backdrop, compact, navOpen, setNavOpen);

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

  return (
    <>
      <aside
        ref={sidebar}
        tabIndex={compact ? -1 : undefined}
        className={`sidebar ${sidebarCollapsed && !compact ? "collapsed" : ""} ${navOpen ? "open" : ""}`}
      >
        <div className="sidebar-heading">
          <button className="brand" aria-label="Workbench" onClick={onHome}>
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
              <Icon icon={sidebarCollapsed ? PanelLeftOpen : PanelLeftClose} />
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
            onClick={() => onLaunch()}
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
          onClick={onOpenInbox}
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
                    !selected && openedProjectId === p.id ? "page" : undefined
                  }
                  onClick={() => onOpenProject(p.id)}
                >
                  {p.scope ? (
                    <Icon icon={Orbit} className="workspace-mark" />
                  ) : (
                    <span className="project-initial">{p.name[0]}</span>
                  )}
                  <span className="sidebar-text">{p.name}</span>
                  <OperationsDot health={state?.operationsHealth?.[p.id]} />
                </button>
                <button
                  {...rove(`new:${p.id}`)}
                  aria-label={`New session in ${p.name}`}
                  onClick={() => onLaunch(p.id)}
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
                    onClick={() => onSelectSession(s.id)}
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
          <QuotaSummaryButton
            provider={quotaProvider}
            subscriptions={state?.worker.subscriptions}
            quotas={state?.quotas}
            now={quotaNow}
            onOpen={onOpenQuota}
          />
          <div className="sidebar-footer-row">
            <button
              aria-label="Settings"
              title="Settings"
              onClick={onOpenSettings}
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
    </>
  );
}
