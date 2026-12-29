import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { ArrowRight, ArrowUp, Orbit, Plus, X } from "lucide-react";
import type { Project, Session, TurnMode } from "../shared/types.ts";
import { ModelFields, ModelSummary } from "./Models.tsx";
import { Modal } from "./Primitives.tsx";
import { useSnippetCompletion } from "./Snippets.tsx";
import { ModeToggle, StatusDot, nextMode } from "./Status.tsx";
import {
  defaultMode,
  draftKey,
  lastProjectKey,
  readDraft,
  readRecent,
  type LaunchRequest,
  type State,
} from "./app-types.ts";
import { fitMessage, messageKey, touchKeyboard } from "./platform.ts";
import { api, Icon, Select } from "./ui.tsx";

/**
 * What new work starts with: the prompt, project, repository, mode and model.
 * It survives closing the launcher or the phone's new session view until a
 * session starts, and is shared between them.
 */
function useNewSessionDraft(state: State, projectId?: string) {
  const [draft] = useState(readDraft);
  const workspace = state.projects.find((p) => p.scope);
  const known = (id?: string | null) => state.projects.find((p) => p.id === id);
  const [pid, setPid] = useState(
      () =>
        (
          known(projectId) ||
          known(draft.projectId) ||
          known(localStorage.getItem(lastProjectKey)) ||
          known(state.sessions[0]?.projectId) ||
          workspace ||
          state.projects[0]
        )?.id || "",
    ),
    [chosenRepository, setRepository] = useState(draft.sourceId),
    [text, setText] = useState(draft.prompt || ""),
    [chosenMode, setMode] = useState(draft.mode),
    [chosenModel, setModel] = useState(draft.model),
    [chosenReviewModel, setReviewModel] = useState(draft.reviewModel);
  // Until the owner picks them, they follow the defaults, which may move.
  const model = chosenModel || state.defaultModel;
  const reviewModel = chosenReviewModel || state.defaultReviewModel;
  const target = known(pid);
  const modes: readonly TurnMode[] = target?.scope
    ? ["plan", "build"]
    : ["plan", "build", "orchestrate"];
  const mode =
    chosenMode && modes.includes(chosenMode)
      ? chosenMode
      : defaultMode(!!target?.scope);
  const repositories = target?.sources || [];
  // A project with several repositories starts where the owner last started.
  const sourceId = (
    repositories.find(
      (r) =>
        r.id ===
        (chosenRepository ?? localStorage.getItem(`last-source:${pid}`)),
    ) || repositories[0]
  )?.id;
  useEffect(() => {
    if (text.trim()) {
      localStorage.setItem(
        draftKey,
        JSON.stringify({
          prompt: text,
          mode: chosenMode,
          model: chosenModel,
          reviewModel: chosenReviewModel,
          projectId: pid,
          sourceId: chosenRepository,
        }),
      );
    } else localStorage.removeItem(draftKey);
  }, [text, chosenMode, chosenModel, chosenReviewModel, pid, chosenRepository]);
  // Choosing a project makes it the one new work starts in next time too.
  function pick(id: string) {
    setPid(id);
    setRepository(undefined);
    localStorage.setItem(lastProjectKey, id);
  }
  return {
    workspace,
    pid,
    pick,
    target,
    repositories,
    sourceId,
    setRepository,
    text,
    setText,
    chosenMode,
    mode,
    modes,
    setMode,
    model,
    setModel,
    reviewModel,
    chosenReviewModel,
    setReviewModel,
  };
}

type LaunchRow =
  | { kind: "session"; session: Session; archived?: boolean }
  | { kind: "start"; project: Project }
  | { kind: "project"; project: Project };

/** One place to find a session, start one in any project, or ask Workspace. */
export function Launcher({
  state,
  viewing,
  projectId,
  choose,
  start,
  onClose,
}: {
  state: State;
  /** The open session: left out of the results and shown to Workspace. */
  viewing?: string;
  projectId?: string;
  choose: (id: string) => void;
  start: (b: LaunchRequest) => Promise<void>;
  onClose: () => void;
}) {
  const {
    workspace,
    pid,
    pick,
    target,
    repositories,
    sourceId,
    setRepository,
    text,
    setText,
    chosenMode,
    mode,
    modes,
    setMode,
    model,
    setModel,
    reviewModel,
    chosenReviewModel,
    setReviewModel,
  } = useNewSessionDraft(state, projectId);
  const [modelOpen, setModelOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [activeIndex, setActiveIndex] = useState(0),
    [archived, setArchived] = useState<Session[]>(),
    [archivedError, setArchivedError] = useState("");
  const listId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const query = text.trim();
  // "@name" picks the project new work starts in.
  const picking = /^@(\S*)$/.exec(query)?.[1].toLowerCase();
  // Archived sessions are found by searching; fetched once there is a query.
  useEffect(() => {
    if (query && !archived && !archivedError)
      void api<Session[]>("/sessions/archived").then(setArchived, (e) =>
        setArchivedError((e as Error).message),
      );
  }, [!!query]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.style.height = "auto";
    // Measured once the dialog shows; until then one row is enough.
    if (node.scrollHeight) node.style.height = `${node.scrollHeight + 2}px`;
  }, [text]);
  const projectName = (id: string) =>
    state.projects.find((p) => p.id === id)?.name;
  const matches = (s: Session) =>
    (s.title + " " + (projectName(s.projectId) || ""))
      .toLowerCase()
      .includes(query.toLowerCase());
  // The previously viewed session comes first, so the launcher goes back.
  const previous = readRecent().find((id) => id !== viewing);
  const rows: LaunchRow[] =
    picking !== undefined
      ? [...(workspace ? [workspace] : []), ...state.projects]
          .filter(
            (p, i, all) =>
              all.indexOf(p) === i &&
              p.name.toLowerCase().replace(/\s+/g, "").includes(picking),
          )
          .map((project) => ({ kind: "project", project }))
      : [
          ...state.sessions
            .filter((s) => s.id !== viewing && matches(s))
            .sort((a, b) => +(b.id === previous) - +(a.id === previous))
            .map((session) => ({ kind: "session" as const, session })),
          ...(query && target
            ? [
                target,
                ...(workspace && workspace !== target ? [workspace] : []),
              ]
            : []
          ).map((project) => ({ kind: "start" as const, project })),
          ...(query ? archived || [] : []).filter(matches).map((session) => ({
            kind: "session" as const,
            session,
            archived: true,
          })),
        ];
  const selectedIndex = Math.min(activeIndex, Math.max(0, rows.length - 1));
  useEffect(() => {
    document
      .getElementById(`${listId}-${selectedIndex}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [listId, selectedIndex, text]);
  async function launch(project: Project) {
    if (busy || !query) return;
    setBusy(true);
    try {
      const projectMode =
        chosenMode && (!project.scope || chosenMode !== "orchestrate")
          ? chosenMode
          : defaultMode(!!project.scope);
      await start({
        projectId: project.id,
        workspace: !!project.scope,
        prompt: query,
        mode: projectMode,
        model,
        reviewModel: project.scope ? undefined : chosenReviewModel,
        sourceId: project.id === pid ? sourceId : undefined,
      });
    } finally {
      setBusy(false);
    }
  }
  function activate(row: LaunchRow) {
    if (row.kind === "project") {
      pick(row.project.id);
      setText("");
      setActiveIndex(0);
      input.current?.focus();
    } else if (row.kind === "start") void launch(row.project);
    else {
      // Text that found a session was a search, not new work.
      localStorage.removeItem(draftKey);
      choose(row.session.id);
    }
  }
  return (
    <Modal title="Search or start" onClose={onClose}>
      <textarea
        ref={input}
        autoFocus
        data-dialog-autofocus
        rows={1}
        className="launcher-input"
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          rows.length ? `${listId}-${selectedIndex}` : undefined
        }
        placeholder="Find a session, or describe new work…"
        aria-label="Find a session or describe new work"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setActiveIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Tab" && e.shiftKey) {
            e.preventDefault();
            setMode(nextMode(mode, modes));
          } else if (
            (e.key === "ArrowDown" || e.key === "ArrowUp") &&
            rows.length &&
            !text.includes("\n")
          ) {
            e.preventDefault();
            setActiveIndex(
              (selectedIndex + (e.key === "ArrowDown" ? 1 : -1) + rows.length) %
                rows.length,
            );
          } else if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
            if (touchKeyboard() && !e.metaKey && !e.ctrlKey) return;
            e.preventDefault();
            // ⌘/Ctrl+Enter starts new work even when sessions match.
            if (e.metaKey || e.ctrlKey) {
              if (target && picking === undefined) void launch(target);
            } else if (rows[selectedIndex]) activate(rows[selectedIndex]);
          }
        }}
      />
      <div className="launcher-options">
        <Select
          aria-label="Project"
          value={pid}
          onChange={(e) => pick(e.target.value)}
        >
          {workspace && <option value={workspace.id}>Workspace</option>}
          {state.projects
            .filter((p) => !p.scope)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </Select>
        {repositories.length > 1 && (
          <Select
            aria-label="Repository"
            value={sourceId}
            onChange={(e) => setRepository(e.target.value)}
          >
            {repositories.map((r) => (
              <option value={r.id} key={r.id}>
                {r.name}
              </option>
            ))}
          </Select>
        )}
        <ModeToggle mode={mode} modes={modes} onChange={setMode} />
        <ModelSummary
          model={model}
          catalogs={state.harnesses}
          open={modelOpen}
          onToggle={() => setModelOpen(!modelOpen)}
        />
      </div>
      {modelOpen &&
        (target?.scope ? (
          <ModelFields
            value={model}
            onChange={setModel}
            catalogs={state.harnesses}
            defaults={state.settings.providers}
          />
        ) : (
          <div className="launcher-models">
            <section className="model-group" aria-label="Coding model">
              <h4>Coding</h4>
              <ModelFields
                value={model}
                onChange={setModel}
                catalogs={state.harnesses}
                defaults={state.settings.providers}
              />
            </section>
            <section className="model-group" aria-label="Review model">
              <h4>Independent review</h4>
              <ModelFields
                value={reviewModel}
                onChange={setReviewModel}
                catalogs={state.harnesses}
                defaults={state.settings.providers}
              />
            </section>
          </div>
        ))}
      <div
        className="switch-results"
        role="listbox"
        id={listId}
        aria-label="Sessions and new work"
      >
        {rows.map((row, index) => {
          const shared = {
            id: `${listId}-${index}`,
            role: "option",
            "aria-selected": selectedIndex === index,
            tabIndex: -1,
            onClick: () => activate(row),
          };
          if (row.kind === "session")
            return (
              <button key={row.session.id} {...shared}>
                <StatusDot session={row.session} state={state} />
                <span>
                  {row.session.title}
                  <small>
                    {projectName(row.session.projectId)}
                    {row.archived && " · archived"}
                  </small>
                </span>
                <kbd>↵</kbd>
              </button>
            );
          const p = row.project,
            name = p.scope ? "Workspace" : p.name;
          return (
            <button
              key={`${row.kind}-${p.id}`}
              {...shared}
              className="start-row"
              disabled={row.kind === "start" && busy}
            >
              <Icon
                icon={
                  p.scope ? Orbit : row.kind === "start" ? Plus : ArrowRight
                }
              />
              {row.kind === "project" ? (
                <span>
                  Start in {name}
                  <small>
                    {p.scope
                      ? "Every project"
                      : p.sources.map((r) => r.name).join(", ") ||
                        "No repository connected"}
                  </small>
                </span>
              ) : (
                <span>
                  Start in {name}: <q>{query}</q>
                  <small>
                    {p.scope
                      ? "Workspace sees every project and the session you’re viewing."
                      : [
                          mode === "plan"
                            ? "Plan"
                            : mode === "orchestrate"
                              ? "Orchestrate"
                              : "Build",
                          repositories.find((r) => r.id === sourceId)?.name,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                  </small>
                </span>
              )}
              {row.kind === "start" && busy ? (
                <kbd className="busy">Starting…</kbd>
              ) : (
                <kbd>↵</kbd>
              )}
            </button>
          );
        })}
        {!rows.length && (
          <p className="hint">
            {picking !== undefined
              ? "No matching projects."
              : query
                ? "No matching sessions."
                : "Type to find a session, or describe new work and press ↵ to start it. Type @ to choose a project."}
          </p>
        )}
        {archivedError && (
          <p role="alert" className="error-text">
            {archivedError}
          </p>
        )}
      </div>
    </Modal>
  );
}

/**
 * A phone starts new work in an empty conversation: the project in the
 * header and the message box at the bottom, where a session's would be.
 */
export function NewSession({
  state,
  projectId,
  viewing,
  start,
  onClose,
  nav,
}: {
  state: State;
  projectId?: string;
  /** The session the owner came from, shown to Workspace. */
  viewing?: string;
  start: (b: LaunchRequest) => Promise<void>;
  onClose: () => void;
  nav: ReactNode;
}) {
  const {
    target,
    repositories,
    sourceId,
    setRepository,
    text,
    setText,
    mode,
    modes,
    setMode,
    model,
    setModel,
    reviewModel,
    chosenReviewModel,
    setReviewModel,
  } = useNewSessionDraft(state, projectId);
  const [modelOpen, setModelOpen] = useState(false),
    [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null),
    nextCaret = useRef<number | undefined>(undefined),
    emptyHeight = useRef<{ key: string; height: number }>(undefined);
  const complete = useSnippetCompletion({
    value: text,
    onChange: setText,
    input,
    placement: "above",
  });
  const prompt = text.trim();
  const placeholder = target?.scope
    ? "Ask about any project, or ask for something to be done…"
    : "Discuss an idea or ask for a change…";
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    if (nextCaret.current !== undefined) {
      node.setSelectionRange(nextCaret.current, nextCaret.current);
      nextCaret.current = undefined;
    }
    fitMessage(node, emptyHeight, placeholder);
  }, [text, placeholder]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!target || !prompt || busy) return;
    setBusy(true);
    try {
      await start({
        projectId: target.id,
        workspace: !!target.scope,
        prompt,
        mode,
        model,
        reviewModel: target.scope ? undefined : chosenReviewModel,
        sourceId,
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="workbench new-session">
      <header className="session-header">
        {nav}
        {/* The project is chosen by starting from its + in the drawer. */}
        <div className="session-heading">
          <span className="breadcrumb">
            {target?.scope ? "Workspace" : target?.name}
          </span>
          <div className="session-title">
            <h1>New session</h1>
          </div>
        </div>
        <div className="session-tools">
          <button
            type="button"
            className="icon-only"
            aria-label="Close new session"
            onClick={onClose}
          >
            <Icon icon={X} />
          </button>
        </div>
      </header>
      <div className="workbench-body">
        <section
          className="conversation mobile-active"
          aria-label="New session"
        >
          <div className="conversation-scroll">
            {target?.scope && (
              <p className="hint new-session-hint">
                Workspace sees every project
                {viewing ? " and the session you were viewing" : ""}.
              </p>
            )}
            {repositories.length > 1 && (
              <label className="new-session-repository">
                Repository
                <Select
                  value={sourceId}
                  onChange={(e) => setRepository(e.target.value)}
                >
                  {repositories.map((r) => (
                    <option value={r.id} key={r.id}>
                      {r.name}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {modelOpen &&
              (target?.scope ? (
                <ModelFields
                  value={model}
                  onChange={setModel}
                  catalogs={state.harnesses}
                  defaults={state.settings.providers}
                />
              ) : (
                <div className="launcher-models">
                  <section className="model-group" aria-label="Coding model">
                    <h4>Coding</h4>
                    <ModelFields
                      value={model}
                      onChange={setModel}
                      catalogs={state.harnesses}
                      defaults={state.settings.providers}
                    />
                  </section>
                  <section className="model-group" aria-label="Review model">
                    <h4>Independent review</h4>
                    <ModelFields
                      value={reviewModel}
                      onChange={setReviewModel}
                      catalogs={state.harnesses}
                      defaults={state.settings.providers}
                    />
                  </section>
                </div>
              ))}
          </div>
          <form className="composer" onSubmit={submit}>
            <div className="composer-input">
              <textarea
                ref={input}
                aria-label="Message"
                rows={1}
                autoFocus
                placeholder={placeholder}
                value={text}
                onChange={(e) => setText(e.target.value)}
                {...complete.field}
                onKeyDown={(ev) => {
                  if (complete.keyDown(ev)) return;
                  messageKey(
                    ev,
                    () => setMode(nextMode(mode, modes)),
                    (draft, caret) => {
                      nextCaret.current = caret;
                      setText(draft);
                    },
                  );
                }}
              />
              {complete.menu}
            </div>
            <div className="composer-footer">
              <div>
                <ModeToggle mode={mode} modes={modes} onChange={setMode} />
                <ModelSummary
                  model={model}
                  catalogs={state.harnesses}
                  open={modelOpen}
                  onToggle={() => setModelOpen(!modelOpen)}
                />
              </div>
              <div>
                <button
                  className="primary send"
                  disabled={!target || !prompt || busy}
                >
                  {busy ? "Starting…" : "Start"} <Icon icon={ArrowUp} />
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
