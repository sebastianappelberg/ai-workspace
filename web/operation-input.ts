import type { OperationFieldSpec } from "../contract/operations.ts";

/** What an operation's form holds: text as typed, boxes, and lists of lines. */
export type Values = Record<string, string | boolean | string[]>;

/**
 * A new form: only the schema's defaults are filled in. A field without one is
 * absent until the owner touches it, so the form can tell a box left alone
 * from one turned off, and a list never edited from one cleared.
 */
export const initial = (fields: OperationFieldSpec[]): Values =>
  Object.fromEntries(
    fields.flatMap((f) =>
      f.default === undefined
        ? []
        : [
            [
              f.name,
              f.kind === "boolean"
                ? f.default === true
                : f.kind === "array"
                  ? (f.default as unknown[]).map(String)
                  : String(f.default),
            ],
          ],
    ),
  );

/**
 * What the form holds, typed as the schema says. Fields the owner never set
 * are left out, but a box they turned off is `false` and a list they cleared
 * is `[]`: both say something. Empty text is left out.
 */
export function inputOf(fields: OperationFieldSpec[], values: Values) {
  const input: Record<string, unknown> = {};
  for (const f of fields) {
    if ("secret" in f && f.secret) continue;
    const value = values[f.name];
    if (f.kind === "boolean") {
      // A required box nobody touched is sent as it's shown: off.
      if (value !== undefined || f.required) input[f.name] = value === true;
      continue;
    }
    if (value === undefined) continue;
    if (f.kind === "array") {
      input[f.name] = (value as string[])
        .filter((v) => v.trim() !== "")
        .map((v) =>
          f.items.kind === "integer" ||
          (f.items.kind === "enum" && typeof f.items.values[0] === "number")
            ? Number(v)
            : v,
        );
      continue;
    }
    if (value === "") continue;
    input[f.name] =
      f.kind === "integer" ||
      f.kind === "number" ||
      (f.kind === "enum" && typeof f.values[0] === "number")
        ? Number(value)
        : value;
  }
  return input;
}
