import { z } from "zod";
export const modelSchema = z.object({
  harness: z.enum(["codex", "claude"]),
  model: z.string().trim().max(200),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
});
export const idSchema = z.string().regex(/^[a-zA-Z0-9-]{1,100}$/);
/** A Git branch name as a repository's default branch (checked again by Git). */
export const branchNameSchema = z
  .string()
  .max(255)
  .regex(/^(?!-)[^\s:~^?*[\\]+$/);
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
const volumeName = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
// Language toolchains the image lacks: setup installs them in the cache, and
// the commands it links into bin/ follow the image's own on PATH.
const toolchainCache = "/var/cache/workbench/toolchains";
export const toolchainBin = `${toolchainCache}/bin`;
// Package caches shared by a project's sessions, keyed by the tool's own variable.
// A definition's variables come later on the command line, so a project can move one.
export const builtinCaches = [
  {
    name: "npm",
    path: "/var/cache/workbench/npm",
    variable: "npm_config_cache",
  },
  {
    name: "playwright",
    path: "/var/cache/workbench/ms-playwright",
    variable: "PLAYWRIGHT_BROWSERS_PATH",
  },
  {
    name: "go-build",
    path: "/var/cache/workbench/go-build",
    variable: "GOCACHE",
  },
  {
    name: "go-mod",
    path: "/var/cache/workbench/go-mod",
    variable: "GOMODCACHE",
  },
  { name: "pip", path: "/var/cache/workbench/pip", variable: "PIP_CACHE_DIR" },
  {
    name: "toolchains",
    path: toolchainCache,
    variable: "WORKBENCH_TOOLCHAINS",
  },
];
/** JSON for comparing values regardless of key order. */
export const canonicalJson = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonicalJson).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
          .join(",")}}`
      : JSON.stringify(value);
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
    refreshOnPrepare: z.boolean().optional(),
    setupCache: z
      .object({
        inputs: z
          .array(path.refine((v) => !v.split("/").includes(".git")))
          .min(1)
          .max(20),
        directories: z
          .array(
            z
              .string()
              .regex(/^[a-zA-Z0-9_.-]+$/)
              .refine((v) => ![".", "..", ".git"].includes(v)),
          )
          .min(1)
          .max(8),
      })
      .strict()
      .optional(),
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
                  !["runtime", "network", "engine"].includes(name) &&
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
            volume: volumeName.optional(),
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
    volumes: z
      .array(
        z
          .object({
            name: volumeName,
            // The engine mounts the same paths, so its own storage is excluded.
            mount: z
              .string()
              .regex(/^\/(?:data|var\/lib)(?:\/[\w.-]+)*$/)
              .refine(
                (mount) => !/^\/var\/lib\/docker(?:\/|$)/.test(mount),
                "The container engine's storage is reserved",
              ),
          })
          .strict(),
      )
      .max(8)
      .optional(),
    caches: z
      .array(
        volumeName.refine(
          (name) =>
            !builtinCaches.some(
              (c) => c.name === name || c.path.endsWith(`/${name}`),
            ),
          "Cache name is reserved for a built-in cache",
        ),
      )
      .max(8)
      .refine((v) => new Set(v).size === v.length, "Cache names must be unique")
      .optional(),
    seed: z.string().max(20_000).optional(),
    engine: z
      .union([
        z.boolean(),
        z
          .object({
            preload: z
              .array(z.string().regex(/^[\w./:@-]+$/))
              .max(10)
              .optional(),
          })
          .strict(),
      ])
      .optional(),
  })
  .strict()
  .refine(
    (v) =>
      new Set(v.services.map((s) => s.name)).size === v.services.length &&
      new Set(v.ports).size === v.ports.length,
    "Service names and preview ports must be unique",
  )
  .refine((v) => {
    const names = dataVolumes(v);
    const mounts = (v.volumes ?? []).map((x) => x.mount);
    return (
      new Set(names).size === names.length &&
      new Set(mounts).size === mounts.length
    );
  }, "Data volume names and mounts must be unique across the runtime and services");
/** Names of a definition's session data volumes, runtime and services alike. */
export const dataVolumes = (d: {
  services: { volume?: string }[];
  volumes?: { name: string }[];
}) => [
  ...d.services.flatMap((s) => (s.volume ? [s.volume] : [])),
  ...(d.volumes ?? []).map((v) => v.name),
];
export const engineOf = (d: { engine?: boolean | { preload?: string[] } }) =>
  d.engine
    ? { preload: d.engine === true ? [] : (d.engine.preload ?? []) }
    : undefined;
// Owner settings live outside the definition, which agents may change.
export const projectPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  allowContainerEngine: z.boolean().optional(),
  data: z.object({ promoteOnMerge: z.boolean() }).strict().optional(),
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
// Steps of a workbench update. "host" covers host tools (Node, gh, Caddy),
// which no session can fix.
const hostUpdateSteps = [
  "fetch",
  "host",
  "install",
  "build",
  "test",
  "start",
  "health",
] as const;
// Reported by the local launcher (or left by deploy/update.sh) about updates
// of the installation's own checkout.
export const hostNoticeSchema = z.object({
  // "running" reports progress; "current" answers a press when main has not moved.
  status: z.enum(["running", "current", "updated", "skipped", "failed"]),
  revision: z.string().regex(/^[a-f0-9]{7,64}$/),
  message: z.string().max(1000),
  at: z.string().max(100),
  /** The step that failed. */
  step: z.enum(hostUpdateSteps).optional(),
  /** The installation's origin, which identifies the project that fixes it. */
  remote: z.string().max(500).optional(),
  /** The tail of the failing step's output. */
  log: z.string().max(20_000).optional(),
  /** The session started to fix a failed update. */
  sessionId: z.string().max(100).optional(),
});

export const previewStateSchema = z.object({
  status: z.enum(["none", "starting", "ready", "failed"]),
  attempt: z.string().max(100).optional(),
  error: z.string().max(5000).optional(),
});
export const definitionValidationSchema = z.object({
  proposal: z.object({ id: idSchema, artifactId: idSchema }).optional(),
  id: z.string().max(100).optional(),
  status: z.enum(["running", "passed", "failed", "flagged"]),
  step: z.enum(["setup", "start", "test"]).optional(),
  exitCode: z.number().int().optional(),
  output: z.string().max(5000).optional(),
  reason: z.string().max(1000).optional(),
  by: z.enum(["agent", "owner"]).optional(),
  revision: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/)
    .optional(),
  at: z.string().max(100),
});
export const startupTimingSchema = z.object({
  startedAt: z.string().datetime(),
  steps: z
    .array(
      z.object({
        name: z.string().max(200),
        elapsedMs: z.number().nonnegative(),
      }),
    )
    .max(40),
  workspaceMs: z.number().nonnegative().optional(),
  previewMs: z.number().nonnegative().optional(),
});
const tokens = z.number().int().nonnegative().max(1e12);
export const tokenUsageSchema = z.object({
  input: tokens,
  cacheRead: tokens,
  cacheWrite: tokens,
  output: tokens,
  reasoning: tokens,
  calls: tokens.optional(),
  peakContext: tokens.optional(),
  closing: tokens.optional(),
  opening: z.object({ prompt: tokens, cacheRead: tokens }).optional(),
});
const contextPart = z.object({
  name: z.string().max(300),
  bytes: tokens,
  calls: tokens.optional(),
});
const conversationPart = z.object({
  name: z.string().max(300),
  when: z.enum(["earlier", "current"]),
  tokens,
});
export const freshReasonSchema = z.enum([
  "merged",
  "provider",
  "cold",
  "build",
  "recovered",
  "repair",
]);
export const executionContextSchema = z.object({
  bytes: tokens,
  promptBytes: tokens,
  resumed: z.boolean(),
  freshStart: freshReasonSchema.optional(),
  messages: tokens,
  artifacts: tokens,
  sections: z.array(contextPart).max(50).optional(),
  largest: z.array(contextPart).max(50).optional(),
  conversation: z
    .object({
      system: tokens.optional(),
      parts: z.array(conversationPart.extend({ items: tokens })).max(100),
      largest: z.array(conversationPart).max(20),
      compacted: z.boolean().optional(),
      compaction: z
        .object({ count: tokens, preTokens: tokens.optional() })
        .optional(),
    })
    .optional(),
});
