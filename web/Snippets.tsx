// Snippets in the UI: completion of {{ as it is typed in the fields that use
// snippets, and their editor in Settings. Everyday work shows nothing of
// them until {{ is typed; with no snippets, {{ does nothing at all.
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type TextareaHTMLAttributes,
} from "react";
import type { SnippetName, SnippetView } from "../shared/types.ts";
import {
  matchSnippets,
  snippetLimits,
  snippetPreview,
  typedSnippet,
} from "../shared/snippets.ts";
import { api } from "./ui.tsx";

/** The owner's snippets by name, from the workbench state. */
export const SnippetNames = createContext<SnippetName[]>([]);

/**
 * Completes {{ in a textarea: typing it lists the snippets whose names match
 * what follows, and picking one writes {{Name}}. Arrow keys move, Enter or
 * Tab picks, Escape closes. The field's own keys run only when the list
 * doesn't take them (`keyDown` says whether it did).
 */
export function useSnippetCompletion({
  value,
  onChange,
  input,
  placement = "below",
}: {
  value: string;
  onChange: (value: string) => void;
  input: RefObject<HTMLTextAreaElement | null>;
  /** Where the list opens: above a message box at the foot of the screen. */
  placement?: "above" | "below";
}) {
  const snippets = useContext(SnippetNames);
  const listId = useId();
  const [caret, setCaret] = useState<number | null>(null),
    [active, setActive] = useState(0),
    // The {{ whose list Escape closed, so it stays closed while typing on.
    [dismissed, setDismissed] = useState<number | null>(null);
  const pending = useRef<number | null>(null);
  const typed =
    caret !== null && snippets.length
      ? typedSnippet(value, Math.min(caret, value.length))
      : undefined;
  const options = typed ? matchSnippets(snippets, typed.query) : [];
  const open = !!typed && options.length > 0 && dismissed !== typed.start;
  const index = Math.min(active, Math.max(options.length - 1, 0));
  useEffect(() => setActive(0), [typed?.start, typed?.query]);
  useEffect(() => {
    if (dismissed !== null && typed?.start !== dismissed) setDismissed(null);
  }, [typed?.start, dismissed]);
  // The caret goes after the inserted name once the field shows it.
  useLayoutEffect(() => {
    const at = pending.current;
    if (at === null || !input.current) return;
    pending.current = null;
    input.current.setSelectionRange(at, at);
  });
  function pick(option: SnippetName) {
    if (!typed || caret === null) return;
    let rest = value.slice(caret);
    // A closing }} already typed after the caret belongs to this reference.
    if (rest.startsWith("}}")) rest = rest.slice(2);
    const token = `{{${option.name}}}`;
    const at = typed.start + token.length;
    pending.current = at;
    setCaret(at);
    onChange(value.slice(0, typed.start) + token + rest);
  }
  const track = (el: HTMLTextAreaElement) =>
    setCaret(el.selectionStart === el.selectionEnd ? el.selectionStart : null);
  function keyDown(ev: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (!open || ev.nativeEvent.isComposing) return false;
    const move = (by: number) =>
      setActive((index + by + options.length) % options.length);
    if (ev.key === "ArrowDown") move(1);
    else if (ev.key === "ArrowUp") move(-1);
    else if (
      (ev.key === "Enter" || ev.key === "Tab") &&
      !ev.shiftKey &&
      !ev.ctrlKey &&
      !ev.altKey &&
      !ev.metaKey
    )
      pick(options[index]);
    else if (ev.key === "Escape") setDismissed(typed!.start);
    else return false;
    ev.preventDefault();
    ev.stopPropagation();
    return true;
  }
  const optionId = (i: number) => `${listId}-${i}`;
  return {
    keyDown,
    /** Spread on the textarea: follows the caret and describes the list. */
    field: {
      onSelect: (e: { currentTarget: HTMLTextAreaElement }) =>
        track(e.currentTarget),
      onInput: (e: { currentTarget: HTMLTextAreaElement }) =>
        track(e.currentTarget),
      onBlur: () => setCaret(null),
      "aria-autocomplete": "list" as const,
      ...(open && {
        "aria-controls": listId,
        "aria-activedescendant": optionId(index),
      }),
    },
    menu: open ? (
      <ul
        id={listId}
        role="listbox"
        aria-label="Snippets"
        className={`snippet-menu ${placement}`}
      >
        {options.map((o, i) => (
          <li
            key={o.id}
            id={optionId(i)}
            role="option"
            aria-selected={i === index}
            // Keeps focus in the field, so picking doesn't close the list first.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(o)}
            onMouseEnter={() => setActive(i)}
          >
            <strong>{o.name}</strong>
            {o.preview && <span>{o.preview}</span>}
          </li>
        ))}
      </ul>
    ) : null,
  };
}

/** A textarea that completes {{, for fields outside the message box. */
export function SnippetTextarea({
  value,
  onChange,
  ...rest
}: {
  value: string;
  onChange: (value: string) => void;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange">) {
  const input = useRef<HTMLTextAreaElement>(null);
  const complete = useSnippetCompletion({ value, onChange, input });
  return (
    <div className="snippet-field">
      <textarea
        {...rest}
        ref={input}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...complete.field}
        onKeyDown={(e) => {
          if (!complete.keyDown(e)) rest.onKeyDown?.(e);
        }}
      />
      {complete.menu}
    </div>
  );
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** Where a snippet is used, in a few words. */
export function usedInText(s: Pick<SnippetView, "usedIn">) {
  const parts = [
    s.usedIn.projects.length && plural(s.usedIn.projects.length, "project"),
    s.usedIn.automations.length &&
      plural(s.usedIn.automations.length, "automation"),
  ].filter(Boolean);
  return parts.length ? `Used in ${parts.join(" and ")}` : "Not used yet";
}

type Draft = { id?: string; name: string; text: string };
/**
 * Settings → Snippets: each snippet with its first line and where it is
 * used. Adding, changing and deleting each save at once.
 */
export function SnippetSettings() {
  const [snippets, setSnippets] = useState<SnippetView[]>(),
    [draft, setDraft] = useState<Draft>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const titleId = useId();
  const load = () =>
    api<SnippetView[]>("/snippets")
      .then(setSnippets)
      .catch((e: Error) => setError(e.message));
  useEffect(() => void load(), []);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      setDraft(undefined);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const save = (d: Draft) =>
    run(() =>
      d.id
        ? api(`/snippets/${d.id}`, "PATCH", { name: d.name, text: d.text })
        : api("/snippets", "POST", { name: d.name, text: d.text }),
    );
  const editor = (d: Draft) => (
    <div className="snippet-editor" role="group" aria-label="Snippet">
      <label>
        Name
        <input
          value={d.name}
          maxLength={snippetLimits.name}
          autoFocus
          onChange={(e) => setDraft({ ...d, name: e.target.value })}
          // Enter saves the snippet, not the rest of Settings.
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void save(d);
          }}
        />
      </label>
      <label>
        Text
        <textarea
          rows={6}
          value={d.text}
          maxLength={snippetLimits.text}
          onChange={(e) => setDraft({ ...d, text: e.target.value })}
        />
      </label>
      <div className="snippet-editor-actions">
        {d.id && (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => void run(() => api(`/snippets/${d.id}`, "DELETE"))}
          >
            Delete
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => setDraft(undefined)}
        >
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || !d.name.trim() || !d.text.trim()}
          onClick={() => void save(d)}
        >
          {d.id ? "Save snippet" : "Add snippet"}
        </button>
      </div>
    </div>
  );
  return (
    <section
      className="settings-section snippet-settings"
      aria-labelledby={titleId}
    >
      <h3 id={titleId}>Snippets</h3>
      <p>
        Text you write once and use wherever you write. Type <kbd>{"{{"}</kbd>{" "}
        in a message, project instructions or an automation’s instructions and
        pick one. It’s filled in when that text is used, so a change reaches
        every place that uses it.
      </p>
      {snippets && snippets.length > 0 && (
        <ul className="snippet-list">
          {snippets.map((s) =>
            draft?.id === s.id ? (
              <li key={s.id}>{editor(draft)}</li>
            ) : (
              <li key={s.id}>
                <div>
                  <strong>{s.name}</strong>
                  <span>{snippetPreview(s.text)}</span>
                  <small>{usedInText(s)}</small>
                </div>
                <button
                  type="button"
                  aria-label={`Edit ${s.name}`}
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setDraft({ id: s.id, name: s.name, text: s.text });
                  }}
                >
                  Edit
                </button>
              </li>
            ),
          )}
        </ul>
      )}
      {snippets && !snippets.length && !draft && (
        <p className="hint">No snippets yet.</p>
      )}
      {draft && !draft.id ? (
        editor(draft)
      ) : (
        <button
          type="button"
          disabled={busy || !snippets}
          onClick={() => {
            setError("");
            setDraft({ name: "", text: "" });
          }}
        >
          New snippet
        </button>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </section>
  );
}
