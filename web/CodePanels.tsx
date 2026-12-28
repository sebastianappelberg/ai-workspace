import {
  lazy,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ArrowUpRight, Plus, Search } from "lucide-react";
import {
  baseBranch,
  type Project,
  type Session,
  type SessionView,
} from "../shared/types.ts";
import { FileDiff } from "./FileDiff.tsx";
import { Markdown } from "./Primitives.tsx";
import type { ActionRunner, WorkbenchMemory } from "./app-types.ts";
import { Icon, api } from "./ui.tsx";

const CodeEditor = lazy(() => import("./Editor.tsx"));
const Shell = lazy(() => import("./Terminal.tsx"));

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

/** What the Changes tab reads: `merged` is the commit a merge landed as. */
interface SessionDiff {
  content: string;
  merged?: string;
}

export function Changes({
  path,
  project,
  view,
  action,
}: {
  path: string;
  project: Project;
  view: SessionView;
  action: ActionRunner;
}) {
  // The live diff, read again whenever a turn ends or the code moves.
  const [diff, setDiff] = useState<SessionDiff | null>();
  useEffect(() => {
    let current = true;
    api<SessionDiff>(path + "/diff").then(
      (d) => current && setDiff(d),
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
            void action(async () => setDiff(await api(path + "/diff")))
          }
        >
          Refresh
        </button>
      </div>
      <ChangeSummary view={view} />
      {diff?.merged && (
        <p className="merged-diff">
          Merged to {baseBranch(project, view.session, view.delivery)} in{" "}
          <code>{diff.merged.slice(0, 7)}</code>. No changes since.
          {view.delivery?.commitUrl && (
            <a href={view.delivery.commitUrl} target="_blank" rel="noreferrer">
              View merge <Icon icon={ArrowUpRight} />
            </a>
          )}
        </p>
      )}
      {diff?.content ? (
        <FileDiff content={diff.content} />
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

export function Files({
  path,
  session: s,
  prepared,
  readOnlyView,
  memory,
  update,
  action,
  reviewModelSaving = false,
}: {
  path: string;
  session: Session;
  /** The session's checkout exists once its environment was first prepared. */
  prepared: boolean;
  readOnlyView?: boolean;
  memory: WorkbenchMemory;
  update: (v: Partial<WorkbenchMemory>) => void;
  action: ActionRunner;
  reviewModelSaving?: boolean;
}) {
  const readOnly = readOnlyView ?? !!s.orchestrate;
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
        {!readOnly && (
          <>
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
                onClick={() =>
                  void action(() => api(path + "/control", "DELETE"))
                }
              >
                Release
              </button>
            ) : (
              <button
                disabled={s.readOnly}
                onClick={() =>
                  void action(() => api(path + "/control", "POST"))
                }
              >
                Take control
              </button>
            )}
          </>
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
              {readOnly
                ? file.path
                : `${content !== file.content ? "Unsaved draft" : "Saved"} · ${file.path}`}
            </span>
            {!readOnly && (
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
            )}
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
          <p>
            {readOnly
              ? "Find a file above to inspect it."
              : "Find a file above to inspect it. Take control to edit."}
          </p>
        </div>
      )}
    </div>
  );
}

export function TerminalPanel({
  path,
  session: s,
  reviewModelSaving = false,
  action,
}: {
  path: string;
  session: Session;
  reviewModelSaving?: boolean;
  action: ActionRunner;
}) {
  return (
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
                Turn off the read-only lock in Context → Advanced settings to
                open the shell.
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
            Taking control pauses the agent and creates a code checkpoint before
            your shell opens.
          </p>
          <button
            disabled={s.readOnly}
            onClick={() => void action(() => api(path + "/control", "POST"))}
          >
            Take manual control
          </button>
        </div>
      )}
    </div>
  );
}
