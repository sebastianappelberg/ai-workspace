import { useEffect, useId, useState, type ReactNode } from "react";
import { Archive, ArchiveRestore, Orbit, Plus } from "lucide-react";
import type { Project, Session } from "../shared/types.ts";
import { api, Icon } from "./ui.tsx";
import { Operations, type OperationsView } from "./Operations.tsx";
import type { AutomationModelOptions } from "./Models.tsx";
import type { Place } from "./places.ts";

/**
 * A project's page: everything about one project in one place. Each section is
 * one entry here, so a new one (activity, health, ...) is one more entry.
 */
export type ProjectTab = "sessions" | "operations" | "settings" | "diagnostics";
const projectTabs: { id: ProjectTab; name: string }[] = [
  { id: "sessions", name: "Sessions" },
  { id: "operations", name: "Operations" },
  { id: "settings", name: "Settings" },
  { id: "diagnostics", name: "Diagnostics" },
];
export const isProjectTab = (value?: string): value is ProjectTab =>
  projectTabs.some((t) => t.id === value);

/** The project page a place shows, if it shows one. */
export function projectPlace(place?: Place) {
  if (!place?.project || place.session) return undefined;
  const tab: ProjectTab = isProjectTab(place.panel) ? place.panel : "sessions";
  return {
    id: place.project,
    tab,
    operationsView: place.operationsView,
    batchId: place.batchId,
  };
}

/** What a project works on: its repositories or where creating one stands. */
export function repositorySummary(p: Project) {
  if (p.scope) return "Sessions that see and act on every project";
  if (p.repositoryCreation && p.repositoryCreation.status !== "succeeded")
    return p.repositoryCreation.status === "failed"
      ? "Repository setup needs attention"
      : "Creating repository…";
  return p.sources.length
    ? p.sources.map((r) => r.name).join(", ")
    : "No repository connected";
}

const when = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function ProjectPage({
  modelOptions,
  cursor,
  project,
  tab,
  setTab,
  operationsView,
  batchId,
  setOperationsView,
  active,
  changed,
  dot,
  open,
  launch,
  action,
  settings,
  nav,
}: {
  modelOptions: AutomationModelOptions;
  /** The latest change the workspace knows of, so sections can reload. */
  cursor: number;
  project: Project;
  tab: ProjectTab;
  setTab: (tab: ProjectTab) => void;
  operationsView?: OperationsView;
  batchId?: string;
  setOperationsView: (view: OperationsView) => void;
  /** The project's active sessions the workbench state already holds. */
  active: Session[];
  /** Changes whenever the project's active sessions do, so lists reload. */
  changed: string;
  dot: (s: Session) => ReactNode;
  open: (sessionId: string) => void;
  launch: () => void;
  action: (fn: () => Promise<unknown>) => Promise<void>;
  /** The project's settings form. */
  settings: ReactNode;
  nav: ReactNode;
}) {
  const tabsId = useId();
  const creating =
    !!project.repositoryCreation &&
    project.repositoryCreation.status !== "succeeded";
  return (
    <div className="overview project-page">
      <header className="project-page-header">
        <div className="overview-title">
          {nav}
          <span className="project-icon" aria-hidden="true">
            {project.scope ? (
              <Icon icon={Orbit} className="workspace-mark" />
            ) : (
              project.name[0]?.toUpperCase()
            )}
          </span>
          <div className="project-page-title">
            <h1>{project.name}</h1>
            <p>{repositorySummary(project)}</p>
          </div>
          <button className="primary" disabled={creating} onClick={launch}>
            <Icon icon={Plus} /> Start a session
          </button>
        </div>
      </header>
      <div
        role="tablist"
        aria-label="Project sections"
        className="project-tabs"
        onKeyDown={(event) => {
          const at = projectTabs.findIndex((t) => t.id === tab),
            n = projectTabs.length;
          const next =
            event.key === "ArrowRight"
              ? (at + 1) % n
              : event.key === "ArrowLeft"
                ? (at - 1 + n) % n
                : event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? n - 1
                    : -1;
          if (next < 0) return;
          event.preventDefault();
          setTab(projectTabs[next].id);
          document.getElementById(`${tabsId}-${projectTabs[next].id}`)?.focus();
        }}
      >
        {projectTabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            id={`${tabsId}-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`${tabsId}-panel`}
            tabIndex={tab === t.id ? 0 : -1}
            onClick={() => setTab(t.id)}
          >
            {t.name}
          </button>
        ))}
      </div>
      <section
        role="tabpanel"
        id={`${tabsId}-panel`}
        aria-labelledby={`${tabsId}-${tab}`}
        className="project-section"
      >
        {tab === "sessions" && (
          <ProjectSessions
            project={project}
            active={active}
            changed={changed}
            dot={dot}
            open={open}
            action={action}
          />
        )}
        {tab === "operations" && (
          <Operations
            showing={operationsView ?? "overview"}
            setShowing={setOperationsView}
            batchId={batchId}
            project={project}
            cursor={cursor}
            open={open}
            modelOptions={modelOptions}
          />
        )}
        {/* Settings stay mounted, so edits survive a look at another section. */}
        <div hidden={tab !== "settings"}>{settings}</div>
        {tab === "diagnostics" && <ProjectDiagnostics project={project} />}
      </section>
    </div>
  );
}

const pageSize = 100,
  // The most the API lists at once.
  listMax = 500;
type Lists = { active?: Session[]; archived?: Session[] };
// The lists last loaded for each project, shown at once when its page opens
// again while fresh ones load.
const remembered = new Map<string, Lists>();
function ProjectSessions({
  project,
  active,
  changed,
  dot,
  open,
  action,
}: {
  project: Project;
  /** The project's active sessions the workbench state already holds. */
  active: Session[];
  changed: string;
  dot: (s: Session) => ReactNode;
  open: (sessionId: string) => void;
  action: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const [archived, setArchived] = useState(false),
    [shown, setShown] = useState(pageSize),
    [lists, setLists] = useState<Lists>(() => remembered.get(project.id) || {}),
    [error, setError] = useState(""),
    [reloads, setReloads] = useState(0);
  const keep = (next: (lists: Lists) => Lists) =>
    setLists((lists) => {
      const value = next(lists);
      remembered.set(project.id, value);
      return value;
    });
  // Both lists load together, so switching between them shows one at once.
  useEffect(() => {
    let current = true;
    const load = (choice: "active" | "archived") => {
      const limit = Math.min(
        (archived === (choice === "archived") ? shown : pageSize) + 1,
        listMax,
      );
      return api<Session[]>(
        `/projects/${project.id}/sessions?archived=${choice === "archived"}&limit=${limit}`,
      ).then(
        (v) => {
          if (!current) return;
          keep((lists) => ({ ...lists, [choice]: v }));
          setError("");
        },
        (e) => current && setError((e as Error).message),
      );
    };
    void load("active");
    void load("archived");
    return () => {
      current = false;
    };
  }, [project.id, archived, shown, changed, reloads]);
  // A row moves between the lists at once; the reload that follows confirms it.
  const archive = (s: Session, value: boolean) => {
    keep((lists) => {
      const from = value ? "active" : "archived",
        to = value ? "archived" : "active";
      const moved = {
        ...s,
        archivedAt: value ? new Date().toISOString() : undefined,
      };
      return {
        [from]: lists[from]?.filter((x) => x.id !== s.id),
        [to]: lists[to] && [moved, ...lists[to]],
      };
    });
    return action(async () => {
      try {
        await api(`/sessions/${s.id}/archive`, value ? "POST" : "DELETE");
      } finally {
        setReloads((n) => n + 1);
      }
    });
  };
  // Until the project's own list arrives, the active sessions already known
  // show; the state's copy of a session is the freshest.
  const fresh = new Map(active.map((s) => [s.id, s]));
  const list = archived
    ? lists.archived
    : (lists.active || active).map((s) => fresh.get(s.id) || s);
  const rows = list?.slice(0, shown);
  const choose = (value: boolean) => {
    if (archived === value) return;
    setArchived(value);
    setShown(pageSize);
  };
  return (
    <div className="project-sessions-list">
      <div className="segmented" role="group" aria-label="Which sessions">
        <button
          type="button"
          aria-pressed={!archived}
          onClick={() => choose(false)}
        >
          Active
        </button>
        <button
          type="button"
          aria-pressed={archived}
          onClick={() => choose(true)}
        >
          Archived
        </button>
      </div>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {!rows ? (
        !error && <p className="hint">Loading sessions…</p>
      ) : !rows.length ? (
        <p className="hint">
          {archived ? "No archived sessions." : "No active sessions."}
        </p>
      ) : (
        <ul aria-label={archived ? "Archived sessions" : "Active sessions"}>
          {rows.map((s) => {
            const busy = !!s.activeExecutionId || !!s.writer;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  className="project-session"
                  aria-label={s.title}
                  onClick={() => open(s.id)}
                >
                  {dot(s)}
                  <span>{s.title}</span>
                  <small>
                    {archived && s.archivedAt
                      ? `Archived ${when(s.archivedAt)}`
                      : `${s.status} · ${when(s.lastInteractionAt)}`}
                  </small>
                </button>
                {archived ? (
                  <button
                    type="button"
                    aria-label={`Restore ${s.title}`}
                    onClick={() => void archive(s, false)}
                  >
                    <Icon icon={ArchiveRestore} /> Restore
                  </button>
                ) : (
                  <button
                    type="button"
                    className="icon-only"
                    aria-label={`Archive ${s.title}`}
                    title={
                      busy
                        ? "A turn or delivery is running; archive it once that finishes"
                        : "Archive session"
                    }
                    disabled={busy}
                    onClick={() => void archive(s, true)}
                  >
                    <Icon icon={Archive} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!!list && list.length > shown && (
        <button
          type="button"
          className="text-button"
          onClick={() => setShown((n) => Math.min(n + pageSize, listMax))}
        >
          Show more
        </button>
      )}
      {!!rows && rows.length === listMax && (
        <p className="hint">Showing the latest {listMax} sessions.</p>
      )}
    </div>
  );
}

function ProjectDiagnostics({ project }: { project: Project }) {
  const [value, setValue] = useState<string>(),
    [error, setError] = useState("");
  const load = () =>
    api(`/projects/${project.id}/diagnostics`).then(
      (v) => {
        setValue(JSON.stringify(v, null, 2));
        setError("");
      },
      (e) => setError((e as Error).message),
    );
  useEffect(() => void load(), [project.id]);
  return (
    <div className="project-diagnostics">
      <p className="hint">
        Recent execution and environment evidence, with credentials and common
        secret formats left out.
      </p>
      <button type="button" onClick={() => void load()}>
        Refresh diagnostics
      </button>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <pre>{value ?? "Loading diagnostics…"}</pre>
    </div>
  );
}
