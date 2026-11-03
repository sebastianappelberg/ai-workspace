// Skills in the UI: the owner's library, and turning skills on with `/`
// autocomplete, a searchable picker and chips. Sessions keep skills on until
// the owner turns them off; the next turn gets the current set.
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Check, Plus, Search, Sparkles, Trash2, Upload, X } from "lucide-react";
import type {
  Artifact,
  Skill,
  SkillFile,
  SkillRevision,
} from "../shared/types.ts";
import {
  parseSkillMarkdown,
  parseSkillProposal,
  rankSkills,
  removeTrigger,
  skillFileProblem,
  skillFormat,
  skillLimits,
  skillMime,
  skillTrigger,
  skillName,
  typedSkillName,
  type SkillSummary,
} from "../shared/skills.ts";
import { api, Icon } from "./ui.tsx";

type Library = {
  skills: SkillSummary[];
  /** Opens the library, on a skill or a new one with the given values. */
  openLibrary: (open?: LibraryOpen) => void;
};
export type LibraryOpen = {
  skillId?: string;
  draft?: Partial<Draft>;
};
const SkillsContext = createContext<Library>({
  skills: [],
  openLibrary: () => {},
});
export const SkillsProvider = SkillsContext.Provider;
export const useSkills = () => useContext(SkillsContext);

const recentKey = "recent-skills";
/** Skills this browser turned on lately, most recent first. */
export function readRecentSkills(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(recentKey) || "[]");
    return Array.isArray(value)
      ? value.filter((x) => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}
export function noteSkillUsed(id: string) {
  localStorage.setItem(
    recentKey,
    JSON.stringify(
      [id, ...readRecentSkills().filter((x) => x !== id)].slice(0, 20),
    ),
  );
}

type Row =
  | { kind: "skill"; skill: SkillSummary }
  | { kind: "create"; name: string }
  | { kind: "manage" };
/** The options for a query: matching skills, then a way to create one. */
export function skillRows(
  skills: SkillSummary[],
  query: string,
  active: string[],
  recent: string[] = readRecentSkills(),
): Row[] {
  const matches = rankSkills(skills, query, { active, recent });
  const rows: Row[] = matches.map((skill) => ({ kind: "skill", skill }));
  const q = query.trim().replace(/^\//, "");
  if (q && !skills.some((s) => s.name === skillName(q)))
    rows.push({ kind: "create", name: skillName(q) });
  if (!skills.length && !q) rows.push({ kind: "create", name: "" });
  return rows;
}

/** The rows of a skill list, shared by the `/` menu and the picker. */
function SkillOptions({
  listId,
  rows,
  index,
  active,
  label,
  onPick,
  onHover,
}: {
  listId: string;
  rows: Row[];
  index: number;
  active: string[];
  label: string;
  onPick: (row: Row) => void;
  onHover: (index: number) => void;
}) {
  useEffect(() => {
    document
      .getElementById(`${listId}-${index}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [listId, index]);
  return (
    <div
      className="skill-options"
      role="listbox"
      id={listId}
      aria-label={label}
    >
      {rows.map((row, i) => {
        const shared = {
          id: `${listId}-${i}`,
          role: "option",
          "aria-selected": i === index,
          tabIndex: -1,
          type: "button" as const,
          // The text field keeps focus, so typing continues to filter.
          onMouseDown: (e: { preventDefault: () => void }) =>
            e.preventDefault(),
          onMouseEnter: () => onHover(i),
          onClick: () => onPick(row),
        };
        if (row.kind === "skill") {
          const on = active.includes(row.skill.id);
          return (
            <button
              key={row.skill.id}
              {...shared}
              className={on ? "skill-option on" : "skill-option"}
              aria-label={`/${row.skill.name}${on ? ", on" : ""}`}
            >
              <span className="skill-check">{on && <Icon icon={Check} />}</span>
              <span className="skill-option-text">
                <span>/{row.skill.name}</span>
                {row.skill.preview && <small>{row.skill.preview}</small>}
              </span>
              {on && <span className="skill-state">On</span>}
            </button>
          );
        }
        return (
          <button key={row.kind} {...shared} className="skill-option">
            <span className="skill-check">
              <Icon icon={row.kind === "create" ? Plus : Sparkles} />
            </span>
            <span className="skill-option-text">
              {row.kind === "manage"
                ? "Manage skills…"
                : row.name
                  ? `Create skill /${row.name}`
                  : "Create a skill"}
              {row.kind === "create" && !row.name && (
                <small>Skills are instructions you turn on per session.</small>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The most a list opening upward from its anchor may grow: the room between
 * the anchor and the top of the conversation, so on a short screen, such as a
 * phone with its keyboard up, it stays in view and scrolls inside instead of
 * running under the header. Undefined while closed or when it isn't floating.
 */
function useRoomAbove(ref: RefObject<HTMLElement | null>, open: boolean) {
  const [room, setRoom] = useState<number>();
  useLayoutEffect(() => {
    if (!open) return setRoom(undefined);
    const fit = () => {
      const node = ref.current,
        anchor = node?.offsetParent;
      if (!node || !anchor || getComputedStyle(node).position !== "absolute")
        return setRoom(undefined);
      const top =
        node.closest(".conversation")?.getBoundingClientRect().top ?? 0;
      // Both move together when the keyboard shifts the layout, so their
      // distance is the room; 10px is the gap to the anchor, 8px to the top.
      setRoom(Math.max(120, anchor.getBoundingClientRect().top - top - 10 - 8));
    };
    fit();
    const view = window.visualViewport;
    window.addEventListener("resize", fit);
    view?.addEventListener("resize", fit);
    view?.addEventListener("scroll", fit);
    return () => {
      window.removeEventListener("resize", fit);
      view?.removeEventListener("resize", fit);
      view?.removeEventListener("scroll", fit);
    };
  }, [open]);
  return room;
}

/**
 * `/` autocomplete in a message field. Typing `/` at the start or after a
 * space lists skills, filtered as the query grows; Enter or Tab turns the
 * highlighted one on (or off) and removes the `/query` from the text. A
 * second `/` or a space ends it, so paths such as `/repo/x` stay as typed.
 */
export function useSkillAutocomplete({
  text,
  setText,
  input,
  active,
  toggle,
}: {
  text: string;
  setText: (text: string) => void;
  input: RefObject<HTMLTextAreaElement | null>;
  active: string[];
  toggle: (id: string) => void;
}) {
  const { skills, openLibrary } = useSkills();
  const [caret, setCaret] = useState<number>(),
    [index, setIndex] = useState(0),
    // Escape closes the menu for the `/` it was opened by.
    [dismissed, setDismissed] = useState<number>();
  const listId = useId();
  const menuNode = useRef<HTMLDivElement>(null);
  const trigger = caret === undefined ? undefined : skillTrigger(text, caret);
  const open = !!trigger && trigger.start !== dismissed;
  const rows = useMemo(
    () => (open && trigger ? skillRows(skills, trigger.query, active) : []),
    [open, trigger?.query, skills, active],
  );
  const selected = Math.min(index, Math.max(0, rows.length - 1));
  useEffect(() => setIndex(0), [trigger?.query, trigger?.start]);
  useEffect(() => {
    if (dismissed !== undefined && trigger?.start !== dismissed)
      setDismissed(undefined);
  }, [trigger?.start]);
  function sync() {
    const node = input.current;
    if (!node || document.activeElement !== node) return setCaret(undefined);
    setCaret(
      node.selectionStart === node.selectionEnd
        ? node.selectionStart
        : undefined,
    );
  }
  function choose(row: Row) {
    if (!trigger) return;
    const next = removeTrigger(text, trigger);
    setText(next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      input.current?.setSelectionRange(next.caret, next.caret);
    });
    if (row.kind === "skill") toggle(row.skill.id);
    else if (row.kind === "create")
      openLibrary({ draft: row.name ? { name: row.name } : {} });
    else openLibrary();
  }
  /** Handles the key when the menu is open; true when it did. */
  function onKeyDown(ev: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!open || !trigger || ev.nativeEvent.isComposing) return false;
    if ((ev.key === "ArrowDown" || ev.key === "ArrowUp") && rows.length) {
      ev.preventDefault();
      setIndex(
        (selected + (ev.key === "ArrowDown" ? 1 : -1) + rows.length) %
          rows.length,
      );
      return true;
    }
    if (
      ((ev.key === "Enter" && !ev.shiftKey && !ev.altKey && !ev.ctrlKey) ||
        (ev.key === "Tab" && !ev.shiftKey)) &&
      rows[selected]
    ) {
      ev.preventDefault();
      choose(rows[selected]);
      return true;
    }
    if (ev.key === "Escape") {
      // Closing the menu neither stops a turn nor closes a dialog.
      ev.preventDefault();
      ev.stopPropagation();
      setDismissed(trigger.start);
      return true;
    }
    return false;
  }
  const comboProps = open
    ? {
        role: "combobox",
        "aria-expanded": true,
        "aria-controls": listId,
        "aria-autocomplete": "list" as const,
        "aria-activedescendant": rows.length
          ? `${listId}-${selected}`
          : undefined,
      }
    : {};
  const room = useRoomAbove(menuNode, open && rows.length > 0);
  const menu =
    open && rows.length ? (
      <div
        ref={menuNode}
        className="skill-menu"
        style={room ? { maxHeight: room } : undefined}
      >
        <SkillOptions
          listId={listId}
          rows={rows}
          index={selected}
          active={active}
          label="Skills"
          onPick={choose}
          onHover={setIndex}
        />
        <p className="skill-menu-hint">
          <kbd>↑</kbd> <kbd>↓</kbd> choose · <kbd>Enter</kbd> turn on or off ·{" "}
          <kbd>Esc</kbd> close
        </p>
      </div>
    ) : null;
  return { open, onKeyDown, sync, menu, comboProps };
}

/**
 * One session's skill choices, shared by every control that changes them
 * (the composer, the session panel), so they queue their saves together.
 */
type SkillQueue = {
  /** The owner's latest choice. */
  latest: string[];
  /** The last list the server accepted. */
  accepted: string[];
  saving: boolean;
  /** The save run under way, settled once the latest choice is saved. */
  flushing?: Promise<void>;
  listeners: Set<() => void>;
};
const skillQueues = new Map<string, SkillQueue>();
function skillQueue(sessionId: string, saved: string[]) {
  let q = skillQueues.get(sessionId);
  if (!q) {
    q = { latest: saved, accepted: saved, saving: false, listeners: new Set() };
    skillQueues.set(sessionId, q);
  }
  return q;
}
const changed = (q: SkillQueue) => q.listeners.forEach((l) => l());
/**
 * Saves one list at a time, always the latest: each save sends the whole
 * list, so two in flight could land out of order and drop a choice.
 */
function flushSkills(q: SkillQueue, save: (ids: string[]) => Promise<void>) {
  if (!q.saving) q.flushing = saveLatest(q, save);
  return q.flushing!;
}
async function saveLatest(
  q: SkillQueue,
  save: (ids: string[]) => Promise<void>,
) {
  q.saving = true;
  try {
    for (let sent: string[] | undefined; sent !== q.latest;) {
      sent = q.latest;
      await save(sent);
      q.accepted = sent;
    }
  } catch {
    q.latest = q.accepted;
    changed(q);
  } finally {
    q.saving = false;
  }
}
/**
 * A session's skills with optimistic updates. Every control of the same
 * session shares one queue, so quick successive toggles, in any of them,
 * build on each other and are saved in order.
 */
export function useActiveSkills(
  sessionId: string,
  saved: string[] | undefined,
  save: (ids: string[]) => Promise<void>,
) {
  const key = (saved ?? []).join(",");
  const q = skillQueue(sessionId, saved ?? []);
  const active = useSyncExternalStore(
    (listener) => {
      q.listeners.add(listener);
      // Queues are small and kept per session, so a control that remounts
      // finds the same one, including its save in flight.
      return () => {
        q.listeners.delete(listener);
      };
    },
    () => q.latest,
  );
  useEffect(() => {
    q.accepted = saved ?? [];
    // While choices are still being saved, a refresh shows an older list.
    if (q.saving || q.latest.join(",") === key) return;
    q.latest = saved ?? [];
    changed(q);
  }, [key, sessionId]);
  function toggle(id: string) {
    const current = q.latest;
    const next = current.includes(id)
      ? current.filter((x) => x !== id)
      : [...current, id];
    if (!current.includes(id)) noteSkillUsed(id);
    q.latest = next;
    changed(q);
    void flushSkills(q, save);
  }
  /** Resolves once every choice made so far is saved (or undone on failure). */
  const settled = () => (q.saving && q.flushing) || Promise.resolve();
  return { active, toggle, settled };
}

/** The skills that are on, each with a button that turns it off. */
export function SkillChips({
  active,
  onRemove,
  note,
}: {
  active: string[];
  onRemove: (id: string) => void;
  note?: string;
}) {
  const { skills } = useSkills();
  const shown = active
    .map((id) => skills.find((s) => s.id === id))
    .filter((s): s is SkillSummary => !!s);
  if (!shown.length) return null;
  return (
    <div className="skill-chips" aria-label="Skills on">
      <Icon icon={Sparkles} />
      {shown.map((s) => (
        <button
          key={s.id}
          type="button"
          title={s.preview || undefined}
          aria-label={`Turn off skill /${s.name}`}
          onClick={() => onRemove(s.id)}
        >
          /{s.name} <Icon icon={X} />
        </button>
      ))}
      {note && <small>{note}</small>}
    </div>
  );
}

/** A search field over the library whose results turn skills on and off. */
export function SkillFinder({
  active,
  onToggle,
  autoFocus = false,
  onClose,
}: {
  active: string[];
  onToggle: (id: string) => void;
  autoFocus?: boolean;
  onClose?: () => void;
}) {
  const { skills, openLibrary } = useSkills();
  const [query, setQuery] = useState(""),
    [index, setIndex] = useState(0),
    // The order is set when the list opens: turning a skill on or off marks
    // it in place instead of moving it to the top under the owner's finger.
    [order] = useState(() => ({ active, recent: readRecentSkills() }));
  const listId = useId();
  const rows = [
    ...skillRows(skills, query, order.active, order.recent),
    { kind: "manage" } as Row,
  ];
  const selected = Math.min(index, rows.length - 1);
  function pick(row: Row) {
    if (row.kind === "skill") onToggle(row.skill.id);
    else {
      onClose?.();
      openLibrary(
        row.kind === "create"
          ? { draft: row.name ? { name: row.name } : {} }
          : undefined,
      );
    }
  }
  return (
    <div className="skill-finder">
      <div className="skill-search">
        <Icon icon={Search} />
        <input
          autoFocus={autoFocus}
          aria-label="Find a skill"
          placeholder="Find a skill…"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={`${listId}-${selected}`}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setIndex(
                (selected + (e.key === "ArrowDown" ? 1 : -1) + rows.length) %
                  rows.length,
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (rows[selected]) pick(rows[selected]);
            } else if (e.key === "Escape" && onClose) {
              e.preventDefault();
              e.stopPropagation();
              if (query) setQuery("");
              else onClose();
            }
          }}
        />
      </div>
      <SkillOptions
        listId={listId}
        rows={rows}
        index={selected}
        active={active}
        label="Skills"
        onPick={pick}
        onHover={setIndex}
      />
    </div>
  );
}

/** A button that opens the skill finder above it, for the composer. */
export function SkillPickerButton({
  active,
  onToggle,
}: {
  active: string[];
  onToggle: (id: string) => void;
}) {
  const [open, setOpen] = useState(false),
    // On a phone it opens as a sheet over the whole workbench.
    [sheet, setSheet] = useState(false);
  const button = useRef<HTMLButtonElement>(null),
    picker = useRef<HTMLDivElement>(null),
    popover = useRef<HTMLDivElement>(null),
    // The field the owner was typing in, given back when a phone's sheet closes.
    typing = useRef<HTMLElement | null>(null);
  const room = useRoomAbove(popover, open && !sheet);
  // Behind the sheet the workbench holds still: touches never scroll it.
  useEffect(() => {
    if (!open || !sheet) return;
    const root = document.documentElement;
    root.classList.add("skill-sheet-open");
    return () => root.classList.remove("skill-sheet-open");
  }, [open, sheet]);
  // A tap elsewhere closes it; on a touch screen, focus may never have entered it.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        !picker.current?.contains(target) &&
        !popover.current?.contains(target)
      )
        close(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  function show() {
    // A phone has no room for a list above the message while its keyboard is
    // up: the picker opens as a sheet over the chat and the keyboard goes.
    const phone = phoneScreen();
    const field = document.activeElement;
    if (phone && field instanceof HTMLElement && field !== document.body) {
      typing.current = field;
      field.blur();
    }
    setSheet(phone);
    setOpen(true);
  }
  /** Closes, returning to the message on a phone or else to the button. */
  function close(refocus: boolean) {
    setOpen(false);
    const field = typing.current;
    typing.current = null;
    if (!refocus) return;
    if (field?.isConnected) field.focus({ preventScroll: true });
    else button.current?.focus();
  }
  const content = (
    <div
      ref={popover}
      className={sheet ? "skill-popover skill-sheet" : "skill-popover"}
      role="group"
      aria-label="Skills"
      style={room ? { maxHeight: room } : undefined}
    >
      {/* Shown only on a phone, where the picker fills the screen. */}
      <div className="skill-sheet-header">
        <h2>Skills</h2>
        <button type="button" onClick={() => close(true)}>
          Done
        </button>
      </div>
      <SkillFinder
        // A touch keyboard would cover the list; only a desktop (a wide
        // screen with a mouse or trackpad) starts in the search.
        autoFocus={!sheet && matchMedia("(pointer: fine)").matches}
        active={active}
        onToggle={onToggle}
        onClose={() => close(true)}
      />
    </div>
  );
  return (
    <div
      ref={picker}
      className="skill-picker"
      onBlur={(e) => {
        if (!sheet && !e.currentTarget.contains(e.relatedTarget)) close(false);
      }}
    >
      <button
        ref={button}
        type="button"
        className="skill-picker-button"
        aria-label="Skills"
        title="Turn skills on or off (or type / in the message)"
        aria-expanded={open}
        onClick={() => (open ? close(false) : show())}
      >
        <Icon icon={Sparkles} />
      </button>
      {open &&
        (sheet
          ? // Outside the message box, which collapses once its field loses
            // focus; the workbench follows the visible area above a keyboard.
            createPortal(
              content,
              document.querySelector(".workspace") ?? document.body,
            )
          : content)}
    </div>
  );
}
/** The phone layout's width, as in the workbench's own narrow-screen rule. */
const phoneScreen = () => matchMedia("(max-width: 600px)").matches;

/** A skill being written in the library. */
type Draft = {
  name: string;
  content: string;
  files: SkillFile[];
};
const emptyDraft: Draft = { name: "", content: "", files: [] };
const draftOf = (k: Skill | SkillRevision): Draft => ({
  name: k.name,
  content: k.content,
  files: k.files ?? [],
});
const sameDraft = (a: Draft, b: Draft) =>
  JSON.stringify(a) === JSON.stringify(b);
const isText = (value: string) => !value.includes("\u0000");

/** What Import reads: Markdown instructions and text supporting files. */
const importTypes = [
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".py",
  ".sh",
  ".js",
  ".ts",
  "text/markdown",
  "text/plain",
].join(",");
/**
 * Reads picked files as a skill: a SKILL.md (or the only Markdown file) gives
 * its name and instructions, and any other text files picked with it become
 * supporting files beside it.
 */
async function importFiles(list: FileList): Promise<{
  draft: Partial<Draft>;
  skipped: string[];
}> {
  const files = [...list];
  const main =
    files.find((f) => /^skill\.md$/i.test(f.name)) ??
    (files.length === 1 ? files[0] : files.find((f) => /\.md$/i.test(f.name)));
  if (!main) throw new Error("Pick a SKILL.md or Markdown file");
  const parsed = parseSkillMarkdown(await main.text());
  const extra: SkillFile[] = [],
    skipped: string[] = [];
  for (const f of files) {
    if (f === main) continue;
    if (
      f.size > skillLimits.fileContent ||
      skillFileProblem(f.name) ||
      extra.length >= skillLimits.files
    ) {
      skipped.push(f.name);
      continue;
    }
    const content = await f.text();
    if (!isText(content)) skipped.push(f.name);
    else extra.push({ path: f.name, content });
  }
  // A SKILL.md without a name in its frontmatter leaves the name to the owner.
  const name =
    parsed.name ||
    (/^skill\.md$/i.test(main.name)
      ? ""
      : skillName(main.name.replace(/\.(md|markdown|txt)$/i, "")));
  return {
    draft: { name, content: parsed.content, files: extra },
    skipped,
  };
}

/**
 * The owner's skill library: find, write, import, version and delete the
 * skills sessions turn on. Shown in a dialog of fixed size the caller
 * provides, so loading a skill never resizes it.
 */
export function SkillLibrary({
  open,
  refresh,
}: {
  open?: LibraryOpen;
  /** Reloads the workbench state after a change. */
  refresh: () => Promise<void>;
}) {
  const { skills } = useSkills();
  const [query, setQuery] = useState(""),
    [selected, setSelected] = useState<string | "new">(
      open?.skillId ??
        (open?.draft || !skills.length
          ? "new"
          : [...skills].sort((a, b) => a.name.localeCompare(b.name))[0].id),
    ),
    [loaded, setLoaded] = useState<Skill>(),
    [draft, setDraft] = useState<Draft>(() => ({
      ...emptyDraft,
      ...(!open?.skillId && open?.draft),
    })),
    // The history fetched last, for the skill and version it belongs to.
    [history, setHistory] = useState<{
      skillId: string;
      version: number;
      list: SkillRevision[];
    }>(),
    // Whether the version history is open; it stays open across skills.
    [historyOpen, setHistoryOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const fileInput = useRef<HTMLInputElement>(null),
    // Values to apply over a skill opened with a draft, once it loads.
    // Values to apply over a skill once it loads, and what to tell the owner:
    // a draft it was opened with, or an import over another skill.
    pendingDraft = useRef<{ draft: Partial<Draft>; notice?: string }>(
      open?.skillId && open.draft ? { draft: open.draft } : undefined,
    );
  const base = selected === "new" || !loaded ? emptyDraft : draftOf(loaded);
  // Switching skills keeps the previous one loaded until the next arrives:
  // nothing can be edited or changed until it does.
  const loading = selected !== "new" && loaded?.id !== selected;
  const dirty = !sameDraft(draft, base);
  useEffect(() => {
    setError("");
    if (selected === "new") return setLoaded(undefined);
    let current = true;
    void api<Skill>(`/skills/${selected}`).then(
      (k) => {
        if (!current) return;
        const pending = pendingDraft.current;
        pendingDraft.current = undefined;
        setLoaded(k);
        setDraft({ ...draftOf(k), ...pending?.draft });
        if (pending)
          setNotice(
            pending.notice ??
              `Changes proposed for /${k.name}: save to make them version ${k.version + 1}.`,
          );
      },
      (e) => current && setError((e as Error).message),
    );
    return () => {
      current = false;
    };
  }, [selected]);
  // The open history loads whenever it has nothing current to show: when
  // opened, after a save, and after a switch to another skill.
  const revisions =
    history &&
    loaded?.id === selected &&
    history.skillId === loaded.id &&
    history.version === loaded?.version
      ? history.list
      : undefined;
  useEffect(() => {
    if (!historyOpen || !loaded || revisions) return;
    const { id: skillId, version } = loaded;
    let current = true;
    void api<SkillRevision[]>(`/skills/${skillId}/revisions`).then(
      (list) => current && setHistory({ skillId, version, list }),
      (e) => current && setError((e as Error).message),
    );
    return () => {
      current = false;
    };
  }, [historyOpen, loaded?.id, loaded?.version, revisions]);
  const listed = query
    ? rankSkills(skills, query)
    : [...skills].sort((a, b) => a.name.localeCompare(b.name));
  const discard = () =>
    !dirty || confirm("Discard your unsaved changes to this skill?");
  function choose(id: string | "new") {
    if (!discard()) return;
    setNotice("");
    setSelected(id);
    if (id === "new") {
      setLoaded(undefined);
      setDraft(emptyDraft);
    }
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const save = () =>
    run(async () => {
      const body = {
        name: skillName(draft.name),
        content: draft.content,
        files: draft.files,
      };
      const k =
        selected === "new"
          ? await api<Skill>("/skills", "POST", body)
          : await api<Skill>(`/skills/${selected}`, "PATCH", body);
      setLoaded(k);
      setDraft(draftOf(k));
      setSelected(k.id);
      setNotice(
        selected === "new"
          ? `Saved. Type /${k.name} in a message to turn it on.`
          : `Saved version ${k.version}.`,
      );
      await refresh();
    });
  // Deleting can't be undone, so it asks first; the next skill opens after.
  const remove = () =>
    run(async () => {
      if (
        !loaded ||
        loading ||
        !confirm(
          `Delete /${loaded.name}? It turns off in every session and can’t be restored.`,
        )
      )
        return;
      await api(`/skills/${loaded.id}`, "DELETE");
      const next = listed.find((s) => s.id !== loaded.id);
      setLoaded(undefined);
      setSelected(next?.id ?? "new");
      if (!next) setDraft(emptyDraft);
      setNotice(`Deleted /${loaded.name}.`);
      await refresh();
    });
  async function onImport(list: FileList | null) {
    if (!list?.length) return;
    await run(async () => {
      const { draft: imported, skipped } = await importFiles(list);
      if (!discard()) return;
      const existing =
        imported.name && skills.find((s) => s.name === imported.name);
      const skippedNote = skipped.length
        ? ` Skipped ${skipped.length} file${skipped.length === 1 ? "" : "s"} that ${skipped.length === 1 ? "isn’t a small text file" : "aren’t small text files"}: ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? "…" : ""}`
        : "";
      if (existing) {
        // Importing over a skill becomes its next version once saved.
        const k = await api<Skill>(`/skills/${existing.id}`);
        const notice = `Imported over /${existing.name}: save to make it version ${k.version + 1}.${skippedNote}`;
        if (existing.id === selected) {
          setLoaded(k);
          setDraft({ ...draftOf(k), ...imported });
          setNotice(notice);
        } else {
          // Selecting it loads it; the import is applied over what loads.
          pendingDraft.current = { draft: imported, notice };
          setSelected(existing.id);
        }
      } else {
        setSelected("new");
        setLoaded(undefined);
        setDraft({ ...emptyDraft, ...imported });
        setNotice(
          (imported.name
            ? "Imported. Review it, then save."
            : "Imported. Give it a name, then save.") + skippedNote,
        );
      }
    });
    if (fileInput.current) fileInput.current.value = "";
  }
  const fileProblem = draft.files
    .map((f) => skillFileProblem(f.path))
    .find(Boolean);
  const nameTaken =
    !!draft.name &&
    skills.some((s) => s.name === skillName(draft.name) && s.id !== loaded?.id);
  return (
    <div className="skill-library">
      <div className="skill-library-list">
        <div className="skill-search">
          <Icon icon={Search} />
          <input
            aria-label="Search skills"
            placeholder="Search skills…"
            value={query}
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="inline skill-library-actions">
          <button type="button" onClick={() => choose("new")}>
            <Icon icon={Plus} /> New skill
          </button>
          <button
            type="button"
            title="Import a SKILL.md, with any files it uses"
            onClick={() => fileInput.current?.click()}
          >
            <Icon icon={Upload} /> Import
          </button>
          <input
            ref={fileInput}
            type="file"
            hidden
            multiple
            // Text types only, so phones offer files rather than photos or the camera.
            accept={importTypes}
            aria-label="Import skill files"
            onChange={(e) => void onImport(e.target.files)}
          />
        </div>
        <ul aria-label="Skills in your library">
          {selected === "new" && (
            <li>
              <button type="button" aria-current="true" className="selected">
                <span>{draft.name ? `/${draft.name}` : "New skill"}</span>
                <small>Not saved yet</small>
              </button>
            </li>
          )}
          {listed.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                aria-current={s.id === selected}
                className={s.id === selected ? "selected" : ""}
                onClick={() => s.id !== selected && choose(s.id)}
              >
                <span>/{s.name}</span>
                {s.preview && <small>{s.preview}</small>}
              </button>
            </li>
          ))}
          {!listed.length && selected !== "new" && (
            <li className="hint">
              {query ? "No skill matches." : "No skills yet."}
            </li>
          )}
        </ul>
      </div>
      <form
        className="skill-editor"
        onSubmit={(e) => {
          e.preventDefault();
          if (!loading) void save();
        }}
      >
        <div className="skill-editor-body">
          <fieldset disabled={busy || loading}>
            <label>
              Name
              <span className="skill-name">
                <span aria-hidden="true">/</span>
                <input
                  required
                  aria-label="Name"
                  maxLength={skillLimits.name}
                  placeholder="review-checklist"
                  spellCheck={false}
                  autoComplete="off"
                  // A new skill starts at its name; an existing one at the search.
                  {...(selected === "new" && { "data-dialog-autofocus": true })}
                  value={draft.name}
                  onChange={(e) =>
                    setDraft({ ...draft, name: typedSkillName(e.target.value) })
                  }
                  onBlur={() =>
                    setDraft((d) => ({ ...d, name: skillName(d.name) }))
                  }
                />
              </span>
              <small className={nameTaken ? "error-text" : "hint"}>
                {nameTaken
                  ? "Another skill already has this name."
                  : "Type it after / in a message to turn the skill on."}
              </small>
            </label>
            <label className="skill-content-label">
              Instructions
              <textarea
                required
                aria-label="Instructions"
                className="skill-content"
                maxLength={skillLimits.content}
                placeholder="Markdown the agent follows while this skill is on."
                value={draft.content}
                onChange={(e) =>
                  setDraft({ ...draft, content: e.target.value })
                }
              />
            </label>
            <details className="skill-files" open={draft.files.length > 0}>
              <summary>
                Supporting files
                {draft.files.length ? ` (${draft.files.length})` : ""}
              </summary>
              <p className="hint">
                Text files the instructions point to, such as references or
                scripts. Agents find them beside the skill.
              </p>
              {draft.files.map((f, i) => (
                <div className="skill-file" key={i}>
                  <div className="inline">
                    <input
                      aria-label={`File ${i + 1} path`}
                      placeholder="references/notes.md"
                      value={f.path}
                      spellCheck={false}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          files: draft.files.map((x, j) =>
                            j === i ? { ...x, path: e.target.value } : x,
                          ),
                        })
                      }
                    />
                    <button
                      type="button"
                      aria-label={`Remove ${f.path || `file ${i + 1}`}`}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          files: draft.files.filter((_, j) => j !== i),
                        })
                      }
                    >
                      <Icon icon={Trash2} />
                    </button>
                  </div>
                  <textarea
                    aria-label={`File ${i + 1} content`}
                    rows={5}
                    maxLength={skillLimits.fileContent}
                    value={f.content}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        files: draft.files.map((x, j) =>
                          j === i ? { ...x, content: e.target.value } : x,
                        ),
                      })
                    }
                  />
                </div>
              ))}
              {draft.files.length < skillLimits.files && (
                <button
                  type="button"
                  onClick={() =>
                    setDraft({
                      ...draft,
                      files: [...draft.files, { path: "", content: "" }],
                    })
                  }
                >
                  <Icon icon={Plus} /> Add file
                </button>
              )}
              {fileProblem && <p className="error-text">{fileProblem}</p>}
            </details>
          </fieldset>
          {selected !== "new" && (
            <details
              className="skill-history"
              open={historyOpen}
              onToggle={(e) =>
                setHistoryOpen((e.target as HTMLDetailsElement).open)
              }
            >
              <summary>
                Version history
                {loaded ? ` (version ${loaded.version})` : ""}
              </summary>
              {!revisions ? (
                <p className="hint">Loading…</p>
              ) : (
                <ul>
                  {revisions.map((r) => (
                    <li key={r.id}>
                      <span>
                        Version {r.version}
                        <small>
                          {" "}
                          · {new Date(r.createdAt).toLocaleString()}
                        </small>
                      </span>
                      {loaded && r.version !== loaded.version && (
                        <button
                          type="button"
                          onClick={() => {
                            setDraft(draftOf(r));
                            setNotice(
                              `Loaded version ${r.version}: save to make it version ${loaded.version + 1}.`,
                            );
                          }}
                        >
                          Load
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </details>
          )}
        </div>
        <div className="skill-editor-footer">
          <div className="skill-editor-messages">
            {notice && (
              <p role="status" className="hint">
                {notice}
              </p>
            )}
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
          </div>
          <div className="inline">
            {loaded && selected !== "new" && (
              <button
                type="button"
                disabled={busy || loading}
                onClick={() => void remove()}
              >
                <Icon icon={Trash2} />
                Delete
              </button>
            )}
            {dirty && (
              <button
                type="button"
                disabled={busy || loading}
                onClick={() => {
                  setDraft(base);
                  setNotice("");
                }}
              >
                Discard changes
              </button>
            )}
            <button
              className="primary"
              disabled={busy || loading || !dirty || !!fileProblem || nameTaken}
            >
              {busy ? "Saving…" : selected === "new" ? "Save skill" : "Save"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

/** A skill an agent proposed: published as JSON in the skill format. */
export const isSkillArtifact = (a: Artifact) =>
  a.mime === skillMime ||
  (a.mime.includes("json") && a.content.includes(skillFormat));
export function SkillProposal({
  artifact,
  refresh,
  markdown,
}: {
  artifact: Artifact;
  refresh: () => Promise<void>;
  markdown: (content: string) => ReactNode;
}) {
  const { skills, openLibrary } = useSkills();
  const parsed = parseSkillProposal(artifact.content);
  const [saved, setSaved] = useState(!!artifact.appliedAt),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  if ("error" in parsed) return <p className="error-text">{parsed.error}</p>;
  const p = parsed.proposal;
  const existing = skills.find((s) => s.name === p.name);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const body = { name: p.name, content: p.content, files: p.files };
      if (existing) await api(`/skills/${existing.id}`, "PATCH", body);
      else await api("/skills", "POST", body);
      await api(`/artifacts/${artifact.id}/applied`, "POST");
      setSaved(true);
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="proposal skill-proposal">
      <p className="eyebrow">Proposed skill</p>
      <p>
        <strong>/{p.name}</strong>
      </p>
      <div className="skill-proposal-body">{markdown(p.content)}</div>
      {p.files.length > 0 && (
        <details>
          <summary>
            {p.files.length} supporting file{p.files.length === 1 ? "" : "s"}
          </summary>
          {p.files.map((f) => (
            <details key={f.path}>
              <summary>
                <code>{f.path}</code>
              </summary>
              <pre>{f.content}</pre>
            </details>
          ))}
        </details>
      )}
      {existing && !saved && (
        <p className="hint warning">
          Your library already has /{p.name}. Saving makes this its next
          version.
        </p>
      )}
      {error && <p className="error-text">{error}</p>}
      <div className="inline">
        {saved ? (
          <span role="status" className="hint">
            Saved to your skills.
          </span>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void save()}
          >
            {existing ? `Update /${p.name}` : "Save as skill"}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            const draft = { name: p.name, content: p.content, files: p.files };
            if (saved && existing) openLibrary({ skillId: existing.id });
            else if (existing) openLibrary({ skillId: existing.id, draft });
            else openLibrary({ draft });
          }}
        >
          {saved ? "Open in library" : "Edit before saving"}
        </button>
      </div>
    </div>
  );
}
