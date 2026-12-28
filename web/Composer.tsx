import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { ArrowUp, Plus, Square, X } from "lucide-react";
import type { Session, TurnMode, ViewArtifact } from "../shared/types.ts";
import { useSnippetCompletion } from "./Snippets.tsx";
import { ModeToggle, nextMode } from "./Status.tsx";
import {
  defaultMode,
  readMemory,
  uuid,
  type ActionRunner,
  type ComposerMemory,
} from "./app-types.ts";
import { desktop, fitMessage, messageKey, narrowScreen } from "./platform.ts";
import { Icon, api } from "./ui.tsx";

const defaultComposerModes: readonly TurnMode[] = ["plan", "build"];

export function Composer({
  session: s,
  action,
  workspace = false,
  modes = defaultComposerModes,
  reviewModelSaving = false,
  onAccepted,
  onSent,
}: {
  session: Session;
  action: ActionRunner;
  workspace?: boolean;
  modes?: readonly TurnMode[];
  reviewModelSaving?: boolean;
  /** The server took the message, which may already be showing or not yet. */
  onAccepted?: () => void;
  /** Takes focus on a phone once a message from the open composer is sent. */
  onSent?: () => void;
}) {
  const [memory, setMemory] = useState<ComposerMemory>(() => {
    const { draft, mode } = readMemory(s.id);
    const fallback = s.orchestrate ? "orchestrate" : defaultMode(workspace);
    return { draft, mode: mode && modes.includes(mode) ? mode : fallback };
  });
  const activeMode: TurnMode = s.readOnly
    ? "plan"
    : modes.includes(memory.mode)
      ? memory.mode
      : s.orchestrate
        ? "orchestrate"
        : defaultMode(workspace);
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
    : s.orchestrate
      ? "Coordinate sub-sessions, or plan the next steps…"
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
    const mode = activeMode;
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
                : () => update({ mode: nextMode(activeMode, modes) }),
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
            mode={activeMode}
            modes={modes}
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
