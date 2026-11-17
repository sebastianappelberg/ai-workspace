// The queues profile: items a service holds for a decision, such as
// duplicates to merge, each with the actions it offers. Decisions are an
// approval's items of kind `queue`, run by the actions profile's `apply`.
import { z } from "zod";
import { runnerOutcome } from "./platform.ts";

export const queuesOperations = ["queues", "apply"] as const;
const actionId = z.string().regex(/^[\w.:-]{1,64}$/);
const field = z.object({
  label: z.string().max(100),
  value: z.string().max(500),
  kind: z.enum(["text", "url", "time"]).optional(),
});
const queueItem = z.object({
  id: z.string().min(1).max(200),
  title: z.string().max(300),
  summary: z.string().max(1000).optional(),
  updatedAt: z.string().max(100).optional(),
  fields: z.array(field).max(10),
  sections: z
    .array(
      z.object({ title: z.string().max(200), fields: z.array(field).max(20) }),
    )
    .max(4),
  actions: z
    .array(
      z.object({
        id: actionId,
        label: z.string().max(100),
        reversible: z.boolean(),
      }),
    )
    .max(8),
});
const queue = z.object({
  id: actionId,
  title: z.string().max(200),
  open: z.number().int().min(0),
  items: z.array(queueItem).max(500),
});
export const queuesOutputs = {
  queues: z.object({
    outcome: runnerOutcome,
    message: z.string().max(2000).optional(),
    queues: z.array(queue).max(10).optional(),
  }),
};
