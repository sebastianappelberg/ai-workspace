import { useState, type ReactNode } from "react";
import { ArchiveRestore, ArrowRight, Plus } from "lucide-react";
import type { ListedSession, Project, Session } from "../shared/types.ts";
import { OperationsDot } from "./Operations.tsx";
import { repositorySummary } from "./Project.tsx";
import {
  attentionLabel,
  heldBy,
  needsAttention,
  shownStatus,
} from "./Status.tsx";
import type { ActionRunner, State } from "./app-types.ts";
import { launchKey } from "./platform.ts";
import { api, Icon } from "./ui.tsx";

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

function ArchivedProjects({ action }: { action: ActionRunner }) {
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

export function Overview({
  state,
  projects,
  nav,
  onLaunch,
  onSelectSession,
  prefetch,
  onOpenProject,
  onCreateProject,
  action,
}: {
  state: State | undefined;
  projects: Project[];
  nav: ReactNode;
  onLaunch: (projectId?: string) => void;
  onSelectSession: (id: string) => void;
  prefetch: (id: string) => {
    onPointerEnter: () => void;
    onPointerLeave: () => void;
  };
  onOpenProject: (id: string) => void;
  onCreateProject: () => void;
  action: ActionRunner;
}) {
  const notices = state?.sessions.filter(needsAttention) || [];
  return (
    <div className="overview">
      <header className="overview-header">
        <div className="overview-title">
          {nav}
          <h1>Workbench</h1>
          <button className="primary" onClick={() => onLaunch()}>
            <Icon icon={Plus} /> Start a session
          </button>
        </div>
        <p className="hint keyboard-hint">
          Press <kbd>{launchKey}</kbd> anywhere to find a session, start one, or
          ask Workspace.
        </p>
      </header>
      {state?.authNotices?.map((n) => (
        <div key={n.provider} className="notice">
          {n.message}
        </div>
      ))}
      {state?.automationsAttention?.map((a) => (
        <div key={a.automationId} className="notice">
          <strong>Automation “{a.name}” isn't running</strong>
          <p>
            {a.message}. Since{" "}
            <time dateTime={a.since}>{new Date(a.since).toLocaleString()}</time>
            .
          </p>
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
              Restart the local launcher with <code>npm run local</code> to run
              agents and applications.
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
              onClick={() => onSelectSession(s.id)}
              {...prefetch(s.id)}
            >
              <span className={`status-dot ${shownStatus(s)}`} />
              <div>
                <strong>{s.title}</strong>
                <small>
                  {state?.projects.find((p) => p.id === s.projectId)?.name}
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
            <button onClick={onCreateProject}>
              <Icon icon={Plus} /> Add project
            </button>
          )}
        </div>
        {state && projects.length === 0 && (
          <div className="empty">
            <h3>Start with a project</h3>
            <p>
              A project keeps your repository, instructions, and sessions
              together.
            </p>
            <button className="primary" onClick={onCreateProject}>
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
                    onClick={() => onOpenProject(p.id)}
                  >
                    {p.name}
                  </button>
                  <OperationsDot health={state!.operationsHealth?.[p.id]} />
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
              onClick={() => onLaunch(p.id)}
            >
              <Icon icon={Plus} /> Start a session
            </button>
          </article>
        ))}
        <ArchivedProjects action={action} />
      </section>
    </div>
  );
}
