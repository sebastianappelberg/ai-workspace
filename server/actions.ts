import { z } from "zod";

/**
 * Agents request workspace actions with fenced, typed blocks in their final
 * answer. The server validates each block and performs it through the same
 * domain operations as the UI; roles may only use the types allowed to them.
 */
const MAX_QUESTIONS = 3;
const schemas = {
  "work-item": z.object({
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(20_000),
  }),
  question: z.object({ question: z.string().trim().min(1).max(4_000) }),
  // A planning agent's questions, offered to the owner as choices.
  questions: z.object({
    questions: z
      .array(
        z.object({
          question: z.string().trim().min(1).max(1_000),
          options: z
            .array(
              z.object({
                label: z.string().trim().min(1).max(200),
                description: z.string().trim().max(1_000).optional(),
              }),
            )
            .max(4)
            .default([]),
          multiSelect: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(MAX_QUESTIONS),
  }),
};
export type ActionType = keyof typeof schemas;
export type ActionBlocks = {
  [K in ActionType]: z.infer<(typeof schemas)[K]>[];
};
export const MAX_ACTIONS = 3;

export function extractActionBlocks(
  output: string,
  allowed: ActionType[],
): ActionBlocks & { text: string } {
  const found: ActionBlocks = { "work-item": [], question: [], questions: [] };
  const text = output.replace(
    /```([a-z-]+)[^\S\n]*\n([\s\S]*?)\n?```[^\S\n]*/g,
    (block, type: string, body: string) => {
      if (!allowed.includes(type as ActionType)) return block;
      const key = type as ActionType;
      if (found[key].length >= MAX_ACTIONS) return block;
      let value: unknown;
      try {
        value = JSON.parse(body);
      } catch {
        // A plain-text question is unambiguous; other actions need JSON.
        if (key !== "question") return block;
        value = { question: body };
      }
      const parsed = schemas[key].safeParse(value);
      if (!parsed.success) return block;
      (found[key] as unknown[]).push(parsed.data);
      return "";
    },
  );
  return { ...found, text: text.replace(/\n{3,}/g, "\n\n").trim() };
}
