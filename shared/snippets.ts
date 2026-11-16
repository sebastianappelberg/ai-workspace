// Snippets: text the owner writes once and uses anywhere they write, as
// {{Name}}. One rule says how: a snippet is filled in when its text is used.
// Project instructions are used every turn, automation instructions when a
// run starts, a message when it is sent. These pure helpers are shared by the
// server, which fills snippets in, and the web, which completes {{ as typed.

export const snippetLimits = { name: 60, text: 20_000 } as const;
/** What a name may not hold: braces would end the reference, a newline breaks it. */
export const snippetNameForbidden = /[{}\n\r]/;
/** The key a name is known by: names match without case or outer spaces. */
export const snippetKey = (name: string) => name.trim().toLowerCase();
const reference = () => /\{\{([^{}\n\r]{1,80})\}\}/g;

/**
 * Replaces each {{Name}} with that snippet's text, in one pass: filled-in
 * text is never read again, so snippets can't contain other snippets. A name
 * no snippet has is left as written, so pasted template code stays as it is.
 */
export function fillSnippets(
  text: string,
  snippets: readonly { name: string; text: string }[],
) {
  if (!snippets.length || !text.includes("{{")) return text;
  const byKey = new Map(snippets.map((s) => [snippetKey(s.name), s.text]));
  return text.replace(
    reference(),
    (whole, name: string) => byKey.get(snippetKey(name)) ?? whole,
  );
}

/** Whether the text uses the snippet with this name. */
export function usesSnippet(text: string, name: string) {
  const key = snippetKey(name);
  for (const m of text.matchAll(reference()))
    if (snippetKey(m[1]) === key) return true;
  return false;
}

/** The text with every {{from}} renamed to {{to}}. */
export function renameSnippet(text: string, from: string, to: string) {
  const key = snippetKey(from);
  return text.replace(reference(), (whole, name: string) =>
    snippetKey(name) === key ? `{{${to}}}` : whole,
  );
}

/**
 * The reference being typed just before the caret: where its {{ starts and
 * what follows it so far. Nothing once a brace or line ends it.
 */
export function typedSnippet(text: string, caret: number) {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf("{{");
  if (start < 0) return undefined;
  const query = before.slice(start + 2);
  if (query.length > snippetLimits.name || /[{}\n\r]/.test(query))
    return undefined;
  return { start, query };
}

/** The snippets a typed query offers: names that start with it first. */
export function matchSnippets<T extends { name: string }>(
  snippets: readonly T[],
  query: string,
): T[] {
  const q = snippetKey(query);
  const starts = snippets.filter((s) => snippetKey(s.name).startsWith(q));
  const within = snippets.filter(
    (s) => !starts.includes(s) && snippetKey(s.name).includes(q),
  );
  return [...starts, ...within].slice(0, 8);
}

/** The first line of a snippet's text, short enough for a list. */
export const snippetPreview = (text: string) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};
