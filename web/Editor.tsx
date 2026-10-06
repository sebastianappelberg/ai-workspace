import { useEffect, useRef } from "react";
import { EditorView, basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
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
          EditorView.theme({
            "&": { height: "100%" },
            ".cm-scroller": {
              overflow: "auto",
              fontFamily: "var(--mono)",
              fontSize: "12px",
            },
            ".cm-content": { padding: "16px 0" },
            ".cm-gutters": { backgroundColor: "#f4f4ef", border: "none" },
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
