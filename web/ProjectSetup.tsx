import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { Archive, Check, Plus, X } from "lucide-react";
import { matchRepositories } from "../shared/repositories.ts";
import {
  defaultDefinition,
  type GitHubConnectionState,
  type GitHubRepository,
  type Project,
} from "../shared/types.ts";
import { Modal } from "./Primitives.tsx";
import { SnippetTextarea } from "./Snippets.tsx";
import { uuid } from "./app-types.ts";
import { api, Icon } from "./ui.tsx";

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
  archiveOnMerge: p?.archiveOnMerge ?? true,
});

/**
 * A project's settings: a dialog that creates a project, or the Settings
 * section of an existing project's page.
 */
export function ProjectSetup({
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
    [archiveOnMerge, setArchiveOnMerge] = useState(base.archiveOnMerge),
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
      archiveOnMerge,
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
    setArchiveOnMerge(f.archiveOnMerge);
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
            ...(archiveOnMerge !== base.archiveOnMerge && { archiveOnMerge }),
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
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={archiveOnMerge}
                    onChange={(e) => setArchiveOnMerge(e.target.checked)}
                  />
                  Archive sessions after merge
                </label>
                <p className="hint">
                  Archive the session after a merge to main or a pull request
                  merge. Sessions with queued work or open sub-sessions stay
                  open.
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
