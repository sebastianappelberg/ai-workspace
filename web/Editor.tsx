import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
// Workspace theme colors; CSS variables follow light, dark and custom palettes.
const highlight = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier],
    color: "var(--code-keyword)",
    fontWeight: "600",
  },
  {
    tag: [
      tags.definition(tags.variableName),
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.className,
      tags.typeName,
      tags.tagName,
    ],
    color: "var(--code-name)",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp],
    color: "var(--code-string)",
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom],
    color: "var(--code-number)",
  },
  { tag: tags.comment, color: "var(--code-comment)", fontStyle: "italic" },
  { tag: tags.invalid, color: "var(--danger)" },
]);
export default function CodeEditor({
  content,
  readOnly,
  onChange,
}: {
  content: string;
  readOnly: boolean;
  onChange: (v: string) => void;
}) {
  const parent = useRef<HTMLDivElement>(null),
    view = useRef<EditorView | null>(null),
    change = useRef(onChange);
  change.current = onChange;
  useEffect(() => {
    if (!parent.current) return;
    view.current = new EditorView({
      parent: parent.current,
      state: EditorState.create({
        doc: content,
        extensions: [
          basicSetup,
          javascript({ jsx: true, typescript: true }),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) change.current(update.state.doc.toString());
          }),
          syntaxHighlighting(highlight),
          EditorView.theme({
            "&": {
              height: "100%",
              color: "var(--ink)",
              backgroundColor: "var(--surface)",
            },
            ".cm-scroller": {
              overflow: "auto",
              fontFamily: "var(--mono)",
              fontSize: "12px",
            },
            ".cm-content": { padding: "16px 0" },
            ".cm-gutters": {
              backgroundColor: "var(--surface-muted)",
              color: "var(--faint)",
              border: "none",
            },
            ".cm-activeLine, .cm-activeLineGutter": {
              backgroundColor: "var(--surface-hover)",
            },
            ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--ink)" },
            "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
              { backgroundColor: "var(--surface-selected)" },
          }),
        ],
      }),
    });
    return () => view.current?.destroy();
  }, [readOnly]);
  useEffect(() => {
    const v = view.current;
    if (v && v.state.doc.toString() !== content)
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: content },
      });
  }, [content]);
  return <div className="editor" ref={parent} />;
}
