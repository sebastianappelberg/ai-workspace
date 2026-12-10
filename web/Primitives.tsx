import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Menu, X } from "lucide-react";
import { recordedLines } from "../shared/review.ts";
import type { ReviewFinding } from "../shared/types.ts";
import { Icon } from "./ui.tsx";
import { desktop } from "./platform.ts";

const markdownComponents: Components = {
  table: ({ node: _node, ...props }) => (
    <div className="markdown-table">
      <table {...props} />
    </div>
  ),
};

export const Markdown = memo(function Markdown({
  content,
}: {
  content: string;
}) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
      {content}
    </ReactMarkdown>
  );
});

export const Review = memo(function Review({ content }: { content: string }) {
  try {
    const value = JSON.parse(
      content.replace(/^```(?:json)?\s*|\s*```$/g, "").trim(),
    );
    if (
      typeof value.passed === "boolean" &&
      Array.isArray(value.findings) &&
      value.findings.every((finding: unknown) => typeof finding === "string")
    ) {
      // Rated items below the bar: shown so they aren't lost.
      const recorded: string[] = Array.isArray(value.items)
        ? recordedLines(value.findings, value.items as ReviewFinding[])
        : [];
      return (
        <section aria-label="Independent review">
          <p>
            <strong>
              {value.passed && !value.findings.length
                ? "Independent review passed"
                : "Review findings"}
            </strong>
          </p>
          {typeof value.summary === "string" && (
            <Markdown content={value.summary} />
          )}
          {value.findings.length > 0 && (
            <ul>
              {value.findings.map((finding: string, index: number) => (
                <li key={index}>
                  <Markdown content={finding} />
                </li>
              ))}
            </ul>
          )}
          {recorded.length > 0 && (
            <>
              <p>Recorded, not blocking</p>
              <ul>
                {recorded.map((line, index) => (
                  <li key={index}>
                    <Markdown content={line} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {((Array.isArray(value.notes) && value.notes.length > 0) ||
            (Array.isArray(value.validation) &&
              value.validation.length > 0)) && (
            <details>
              <summary>Review notes and validation</summary>
              {[...(value.validation || []), ...(value.notes || [])]
                .filter((note: unknown) => typeof note === "string")
                .map((note: string, index: number) => (
                  <Markdown key={index} content={note} />
                ))}
            </details>
          )}
        </section>
      );
    }
  } catch {
    /* Incomplete streamed verdicts retain their readable response. */
  }
  return <Markdown content={content} />;
});

export function Modal({
  title,
  onClose,
  children,
  className,
  focusField = true,
  onBack,
}: {
  title: string;
  onClose: () => void;
  /** Steps back within the dialog for Android's Back, which cancels it,
   *  returning whether it did; otherwise Back closes it. The Escape key
   *  always closes a dialog. */
  onBack?: () => boolean;
  children: ReactNode;
  className?: string;
  /** Starts a desktop in a text field; Settings starts on the dialog itself. */
  focusField?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const before = document.activeElement;
    ref.current?.showModal();
    ref.current?.focus();
    // Only a desktop starts in a field: on a touch screen, focus raises the
    // keyboard, or for a dropdown its picker. A desktop starts in the field
    // marked to, or else in the first field when that takes text, never in
    // a dropdown or checkbox.
    if (desktop() && focusField) {
      const first = ref.current?.querySelector<HTMLElement>(
        "input:not([disabled]), textarea:not([disabled]), select:not([disabled])",
      );
      const target =
        ref.current?.querySelector<HTMLElement>("[data-dialog-autofocus]") ||
        (first?.matches(
          "textarea, input:not([type=checkbox], [type=radio], [type=file], [type=color], [type=range])",
        )
          ? first
          : undefined);
      target?.focus();
    }
    // On a desktop, closing returns to where the owner was, or to the open
    // session's message box when that is gone, such as after switching.
    return () => {
      if (!desktop()) return;
      const back =
        before instanceof HTMLElement &&
        before.isConnected &&
        before !== document.body
          ? before
          : document.querySelector<HTMLElement>(".composer textarea");
      back?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={titleId}
      // Focusable itself, so a dialog can open without focusing a field.
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        if (!onBack?.()) onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <header>
        <h2 id={titleId}>{title}</h2>
        <button
          className="icon-button"
          aria-label="Close dialog"
          onClick={onClose}
        >
          <Icon icon={X} />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function NavToggle({
  open,
  onOpen,
}: {
  open: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      className="nav-toggle icon-button"
      aria-label="Open menu"
      aria-expanded={open}
      onClick={onOpen}
    >
      <Icon icon={Menu} />
    </button>
  );
}

/** A menu that closes on Escape, a press or focus outside it, or a choice. */
export function PopoverMenu({
  label,
  summary,
  className,
  popover = "menu-popover",
  children,
}: {
  label: string;
  summary: ReactNode;
  className: string;
  popover?: string;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDetailsElement>(null),
    [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => {
      if (menu.current) menu.current.open = false;
    };
    const press = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) close();
    };
    // A press in the preview frame reaches only the window, as a blur.
    document.addEventListener("pointerdown", press);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", press);
      window.removeEventListener("blur", close);
    };
  }, [open]);
  return (
    <details
      ref={menu}
      className={className}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      onBlur={(event) => {
        // Safari does not focus a pressed button, so a press on a choice blurs
        // the menu towards nothing; only focus moving elsewhere closes it.
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          event.currentTarget.open = false;
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && event.currentTarget.open) {
          // Handled here, so it does not also move focus to the message.
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary aria-label={label} title={label}>
        {summary}
      </summary>
      <div className={popover}>{children}</div>
    </details>
  );
}

export const closeMenu = (event: { currentTarget: HTMLElement }) => {
  event.currentTarget.closest("details")!.open = false;
};
