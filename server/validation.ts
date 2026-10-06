import { z } from "zod";
export const modelSchema = z.object({
  harness: z.enum(["codex", "claude"]),
  model: z.string().trim().max(200),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
});
export const idSchema = z.string().regex(/^[a-zA-Z0-9-]{1,100}$/);
const variables = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4000))
  .refine(
    (v) =>
      !Object.keys(v).some((k) =>
        /^(WORKBENCH_|WORKER_|DELIVERY_|DOCKER_|GH_|GITHUB_TOKEN|CODEX_|CLAUDE_|OPENAI_|ANTHROPIC_|HOME$|PATH$|LD_|NODE_OPTIONS$)/.test(
          k,
        ),
      ),
    "Infrastructure variables are reserved",
  );
const path = z
  .string()
  .regex(/^[\w./-]+$/)
  .refine((v) => !v.startsWith("/") && !v.split("/").includes(".."));
export const definitionSchema = z
  .object({
    version: z.number().int().positive(),
    image: z.string().regex(/^[\w./:@-]+$/),
    build: z.object({ dockerfile: path, context: path }).strict().optional(),
    setup: z.string().max(20_000),
    start: z.string().max(20_000),
    test: z.string().max(20_000),
    testOnTurn: z.boolean().optional(),
    refresh: z.string().max(20_000).optional(),
    ports: z.array(z.number().int().min(1024).max(65535)).max(8),
    services: z
      .array(
        z
          .object({
            name: z
              .string()
              .regex(/^[a-z][a-z0-9-]{0,30}$/)
              .refine(
                (name) =>
                  !["runtime", "network"].includes(name) &&
                  !name.startsWith("data-"),
                "Service name is reserved for the session runtime",
              ),
            image: z.string().regex(/^[\w./:@-]+$/),
            port: z.number().int().min(1).max(65535),
            user: z
              .string()
              .regex(/^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)?$/)
              .optional(),
            environment: variables,
            volume: z
              .string()
              .regex(/^[a-z][a-z0-9-]{0,30}$/)
              .optional(),
            mount: z
              .string()
              .regex(/^\/(?:var\/lib|data)\/[\w/-]+$/)
              .optional(),
            health: z.array(z.string().max(500)).max(10).optional(),
          })
          .strict(),
      )
      .max(8),
    variables,
    idleMinutes: z.number().int().min(1).max(10080),
  })
  .strict()
  .refine(
    (v) =>
      new Set(v.services.map((s) => s.name)).size === v.services.length &&
      new Set(v.ports).size === v.ports.length,
    "Service names and preview ports must be unique",
  );
export const projectPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  instructions: z.string().max(100_000).optional(),
  definition: definitionSchema.optional(),
  documents: z
    .array(
      z.object({
        id: idSchema,
        name: z.string().max(100),
        content: z.string().max(100_000),
        version: z.number().int().positive(),
      }),
    )
    .max(100)
    .optional(),
  repositories: z
    .array(
      z.object({
        id: idSchema,
        name: z.string().min(1).max(100),
        remote: z
          .string()
          .regex(
            /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/,
          ),
      }),
    )
    .max(30)
    .optional(),
});
