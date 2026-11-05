import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9-]{1,100}$/);
export const artifactKind = z.enum([
  "plan",
  "document",
  "test",
  "review",
  "log",
  "screenshot",
  "summary",
]);
export const artifactContentSchema = z.object({
  kind: artifactKind,
  name: z.string().trim().min(1).max(200),
  content: z.string().max(6_000_000),
  mime: z.string().min(1).max(100),
  revision: z.string().optional(),
});
export const artifactWriteSchema = z.discriminatedUnion("action", [
  artifactContentSchema
    .extend({ action: z.literal("create"), requestId: id })
    .strict(),
  artifactContentSchema
    .extend({
      action: z.literal("update"),
      requestId: id,
      artifactId: id,
      expectedVersionId: id,
      name: artifactContentSchema.shape.name.optional(),
    })
    .strict(),
]);
// The session agent cannot publish trusted review or summary evidence.
export const agentArtifactSchema = z.union(
  [
    artifactWriteSchema.refine(
      (a) =>
        !["review", "summary"].includes(a.kind) && a.revision === undefined,
      "Agents publish plans, documents, tests, logs or screenshots without a Git revision",
    ),
    z
      .object({
        action: z.literal("list"),
        kind: artifactKind.optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(50).default(20),
      })
      .strict(),
    z
      .object({
        action: z.literal("read"),
        id,
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100_000).default(20_000),
      })
      .strict(),
  ],
  {
    error:
      "Artifact requires an explicit action: create {requestId,kind,name,content,mime}, update {requestId,artifactId,expectedVersionId,kind,name?,content,mime}, list {kind?,offset?,limit?}, or read {id,offset?,limit?}",
  },
);
export const systemArtifactSchema = artifactContentSchema
  .extend({
    stream: z.string().min(1).max(1000),
    remaining: z.string().min(1).max(500).optional(),
  })
  .strict();
export type ArtifactWrite = z.infer<typeof artifactWriteSchema>;
export type ArtifactContent = z.infer<typeof artifactContentSchema>;
