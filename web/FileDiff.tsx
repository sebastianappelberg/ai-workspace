import { useMemo, useState } from "react";

type Line = { kind: "added" | "removed" | "context" | "meta"; text: string };
type FileChange = {
  path: string;
  lines: Line[];
  added: number;
  removed: number;
  untracked: boolean;
};

// Git quotes paths containing special characters. Keep its escapes visible,
// including escaped newlines, while removing the side prefix from the label.
function pathLabel(path: string) {
  return path.replace(/^"(.*)"$/, "$1").replace(/^[ab]\//, "");
}

function parseFile(block: string): FileChange | null {
  const [header, ...body] = block.split("\n");
  const untracked = header.startsWith("New file: ");
  if (!untracked && !header.startsWith("diff --git ")) return null;
  const file: FileChange = {
    path: untracked
      ? header.slice("New file: ".length)
      : pathLabel(header.match(/ ("b\/.*"|b\/.*)$/)?.[1] ?? header.slice(11)),
    added: 0,
    removed: 0,
    untracked,
    lines: [],
  };
  let inHunk = false;
  for (const line of body) {
    if (line.startsWith("@@ ")) inHunk = true;
    if (!inHunk && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      const path = line.slice(4).split("\t")[0];
      if (path !== "/dev/null") file.path = pathLabel(path);
      continue;
    }
    if (!inHunk && line.startsWith("index ")) continue;
    if (!inHunk && /^(rename|copy) to /.test(line))
      file.path = line.slice(line.indexOf(" to ") + 4);
    if (inHunk && line.startsWith("+")) {
      file.added++;
      file.lines.push({ kind: "added", text: line.slice(1) });
    } else if (inHunk && line.startsWith("-")) {
      file.removed++;
      file.lines.push({ kind: "removed", text: line.slice(1) });
    } else if (inHunk && line.startsWith(" ")) {
      file.lines.push({ kind: "context", text: line.slice(1) });
    } else {
      file.lines.push({ kind: "meta", text: line });
    }
  }
  return file;
}

function FileSection({ file, first }: { file: FileChange; first: boolean }) {
  const [open, setOpen] = useState(first);
  if (file.untracked)
    return (
      <div className="diff-file diff-untracked">
        <span>{file.path}</span>
        <small>New file</small>
      </div>
    );
  return (
    <details
      className="diff-file"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="diff-path">{file.path}</span>
        {(file.added > 0 || file.removed > 0) && (
          <span
            className="diff-counts"
            aria-label={`${file.added} added, ${file.removed} removed`}
          >
            <span>+{file.added}</span>
            <span>−{file.removed}</span>
          </span>
        )}
      </summary>
      {open && (
        <div className="diff-rows">
          {file.lines.map(({ kind, text }, i) => (
            <div className={`diff-row ${kind}`} key={i}>
              <span className="diff-sign">
                {kind === "added" ? "+" : kind === "removed" ? "−" : ""}
              </span>
              <code>{text}</code>
            </div>
          ))}
        </div>
      )}
    </details>
  );
}

export function FileDiff({ content }: { content: string }) {
  const files = useMemo(
    () =>
      content
        .replace(/\n$/, "")
        .split(/\n(?=diff --git |New file: )/)
        .map(parseFile),
    [content],
  );
  if (files.some((file) => !file)) return <pre className="diff">{content}</pre>;
  const first = files.findIndex((file) => !file?.untracked);
  const added = files.reduce((sum, file) => sum + (file?.added ?? 0), 0);
  const removed = files.reduce((sum, file) => sum + (file?.removed ?? 0), 0);
  return (
    <div className="diff-files">
      <p className="diff-total">
        <span>
          {files.length} changed {files.length === 1 ? "file" : "files"}
        </span>
        {(added > 0 || removed > 0) && (
          <span
            className="diff-counts"
            aria-label={`${added} lines added, ${removed} removed in total`}
          >
            <span>+{added}</span>
            <span>−{removed}</span>
          </span>
        )}
      </p>
      {files.map(
        (file, i) =>
          file && (
            <FileSection
              key={(file.untracked ? "new:" : "git:") + file.path}
              file={file}
              first={i === first}
            />
          ),
      )}
    </div>
  );
}
