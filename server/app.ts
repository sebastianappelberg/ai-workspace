import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "@hono/node-server/serve-static";
import { z, ZodError } from "zod";
import { mkdirSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { setCookie, getCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { Store, entity, now } from "./store.ts";
import { seed, removeRedundantArtifacts } from "./seed.ts";
import { projectDiagnostics, redactDiagnostics } from "./diagnostics.ts";
import { createGitHubConnection, type GitHubConnection } from "./github.ts";
import {
  connectRepository,
  repositorySetupSchema,
  resolveRepositoryAttention,
} from "./repositories.ts";
import {
  installAuth,
  authenticated,
  secureEqual,
  digest,
  type Config,
} from "./auth.ts";
import {
  enqueue,
  workAction,
  archiveWork,
  runWork,
  conversationWork,
  validateScope,
  claimRun,
  completeRun,
  createWorkItem,
  startConversation,
  continueWith,
  clearModelChoice,
  resolveAttention,
} from "./workflow.ts";
import { captureSource, sourceInput, sourceMarkdown } from "./sources.ts";
import type { WorkItem } from "../shared/types.ts";
import { createMonitor, report } from "./monitoring.ts";
import { observePullRequest, watchedPullRequests } from "./pull-requests.ts";
const text = z.string().trim().min(1).max(200_000);
const harnessModel = z.object({
  harness: z.enum(["codex", "claude"]),
  model: text.max(200),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
});
const settingsRole = z.enum([
  "conversation",
  "planning",
  "implementation",
  "review",
]);
// An empty model leaves the role without a fallback.
const fallback = harnessModel
  .extend({ model: z.string().trim().max(200) })
  .optional();
const title = text.max(200);
const id = z.string().min(1).max(100);
const projectInput = z.object({
  name: title,
  description: z.string().max(5000).default(""),
  direction: z.string().max(20_000).default(""),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#527660"),
  links: z
    .array(
      z.object({
        label: title,
        url: z.url().refine((u) => /^https?:/.test(u)),
      }),
    )
    .default([]),
});
export function createApp(
  store: Store,
  config: Config,
  fetcher = fetch,
  github: GitHubConnection = createGitHubConnection(
    store,
    config.dataDir,
    undefined,
    fetcher,
  ),
) {
  if (
    config.previewOrigin &&
    new URL(config.previewOrigin).hostname === new URL(config.origin).hostname
  )
    throw new Error("Previews require a separate hostname");
  seed(store);
  removeRedundantArtifacts(store, config.dataDir);
  const app = new Hono();
  app.use(
    "*",
    bodyLimit({
      maxSize: 2_000_000,
      onError: (c) => c.json({ error: "Request too large" }, 413),
    }),
  );
  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    c.header("Cache-Control", "no-store");
    const host = new URL(c.req.url).host;
    const mainHost = new URL(config.origin).host;
    const previewHost = config.previewOrigin
      ? new URL(config.previewOrigin).host
      : undefined;
    if (host === previewHost && !c.req.path.startsWith("/api/preview/"))
      return c.json({ error: "Not found" }, 404);
    if (c.req.path.startsWith("/api/preview/") && host !== previewHost)
      return c.json({ error: "Preview origin required" }, 403);
    if (
      host !== mainHost &&
      host !== previewHost &&
      !(
        config.devAuth &&
        ["localhost", "127.0.0.1"].includes(new URL(c.req.url).hostname)
      ) &&
      host !== "127.0.0.1:3000"
    )
      return c.json({ error: "Invalid host" }, 403);
    await next();
  });
  app.onError((error, c) => {
    const invalid = error instanceof ZodError;
    const message = invalid
      ? error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")
      : error.message;
    return c.json(
      { error: message },
      invalid ? 400 : /not found/.test(message) ? 404 : 409,
    );
  });
  installAuth(app, store, config, fetcher);
  app.get("/api/health", (c) => {
    store.db.prepare("SELECT 1").get();
    return c.json({ ok: true });
  });
  app.post("/api/reports/:id", async (c) => {
    const token = c.req.header("authorization")?.replace(/^Bearer /, "") || "";
    try {
      return c.json(
        report(store, c.req.param("id"), token, await c.req.json()),
      );
    } catch (error) {
      if (/token|auth/i.test(String(error)))
        return c.json({ error: "Unauthorized" }, 401);
      throw error;
    }
  });
  app.use("/api/worker/*", async (c, next) => {
    if (
      !config.workerToken ||
      !secureEqual(
        c.req.header("authorization") || "",
        `Bearer ${config.workerToken}`,
      )
    )
      return c.json({ error: "Unauthorized" }, 401);
    await next();
  });
  app.post("/api/worker/claim", (c) => c.json(claimRun(store)));
  app.post("/api/worker/pull-requests", (c) =>
    c.json(watchedPullRequests(store)),
  );
  app.post("/api/worker/pull-requests/:id", async (c) => {
    const bounded = (max: number) => z.string().max(max);
    const input = z
      .object({
        error: bounded(1000).optional(),
        observation: z
          .object({
            state: z.enum(["open", "merged", "closed"]),
            draft: z.boolean(),
            headCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
            conflicting: z.boolean(),
            checks: z
              .array(
                z.object({
                  id: bounded(300),
                  key: bounded(400),
                  name: bounded(300),
                  status: z.enum(["pending", "passed", "failed"]),
                  url: bounded(2000).optional(),
                  rerunnable: z.boolean().optional(),
                  log: bounded(8000).optional(),
                }),
              )
              .max(200),
            feedback: z
              .array(
                z.object({
                  id: bounded(100),
                  author: bounded(100),
                  createdAt: z.iso.datetime(),
                  body: bounded(4000),
                  path: bounded(1000).optional(),
                  line: z.number().int().optional(),
                }),
              )
              .max(300),
            previewUrl: z.url().max(2000).optional(),
          })
          .optional(),
      })
      .refine((value) => !!value.error !== !!value.observation)
      .parse(await c.req.json());
    return c.json(
      observePullRequest(
        store,
        c.req.param("id"),
        input.observation || { error: input.error! },
      ),
    );
  });
  app.post("/api/worker/github/token", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ token: await github.token() });
  });
  app.post("/api/worker/harnesses", async (c) => {
    const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
    const { catalogs } = z
      .object({
        catalogs: z
          .array(
            z.object({
              harness: z.enum(["codex", "claude"]),
              version: z.string().max(100),
              checkedAt: z.string().max(100),
              updateError: z.string().optional(),
              models: z
                .array(
                  z.object({
                    id: z.string().min(1).max(200),
                    name: z.string().min(1).max(200),
                    efforts: z.array(effort).max(5),
                    defaultEffort: effort.optional(),
                  }),
                )
                .max(100),
            }),
          )
          .max(2),
      })
      .parse(await c.req.json());
    for (const catalog of catalogs)
      store.put("harnesses", {
        ...(store.get("harnesses", catalog.harness) || entity(catalog.harness)),
        ...catalog,
        updateError: catalog.updateError
          ? redactDiagnostics(catalog.updateError).slice(-2000)
          : undefined,
      });
    return c.json({ ok: true });
  });
  app.post("/api/worker/runs/:id/heartbeat", async (c) => {
    const input = z
      .object({
        leaseToken: text,
        sessionId: z.string().optional(),
        checkpoint: z.string().max(200_000).optional(),
        agentStarted: z.boolean().optional(),
        progress: z
          .object({
            steps: z.array(z.string().max(300)).max(20),
            total: z.number().int().min(0),
            reply: z.string().max(8_000).optional(),
            plan: z.string().max(200_000).optional(),
          })
          .optional(),
      })
      .parse(await c.req.json());
    const run = store.require("runs", c.req.param("id"));
    if (run.status !== "running" || run.leaseToken !== input.leaseToken)
      return c.json({ error: "Stale lease" }, 409);
    if (runWork(store, run)?.archivedAt)
      return c.json({ error: "Archived work is read-only" }, 409);
    store.put("runs", {
      ...run,
      leaseUntil: new Date(Date.now() + 90_000).toISOString(),
      sessionId: input.sessionId || run.sessionId,
      checkpoint: input.checkpoint || run.checkpoint,
      agentStarted: run.agentStarted || input.agentStarted,
      progress: input.progress
        ? {
            // Agent-chosen commands are untrusted and shown to the owner.
            steps: input.progress.steps.map(redactDiagnostics),
            total: input.progress.total,
            reply:
              input.progress.reply && redactDiagnostics(input.progress.reply),
            plan: input.progress.plan,
            updatedAt: new Date().toISOString(),
          }
        : run.progress,
    });
    return c.json({ ok: true });
  });
  app.post("/api/worker/runs/:id/complete", async (c) => {
    const input = z
      .object({
        leaseToken: text,
        status: z.enum(["succeeded", "failed", "paused"]),
        output: z.string().max(200_000),
        sessionId: z.string().optional(),
        actualModel: z.string().optional(),
        agentStarted: z.boolean().optional(),
        baseCommit: z
          .string()
          .regex(/^[a-f0-9]{40,64}$/)
          .optional(),
        headCommit: z
          .string()
          .regex(/^[a-f0-9]{40,64}$/)
          .optional(),
        reviewPassed: z.boolean().optional(),
        question: z.string().max(4000).optional(),
        questions: z
          .array(
            z.object({
              question: z.string().max(1_000),
              options: z
                .array(
                  z.object({
                    label: z.string().max(200),
                    description: z.string().max(1_000).optional(),
                  }),
                )
                .max(4),
              multiSelect: z.boolean().optional(),
            }),
          )
          .max(3)
          .optional(),
        plan: z.string().max(200_000).optional(),
        // Validated against the project when applied to the work item.
        details: z.unknown().optional(),
        stopReason: z
          .enum(["quota", "interrupted", "session_reset", "auth", "no_verdict"])
          .optional(),
        retryAt: z.iso.datetime().optional(),
        pullRequest: z.url().optional(),
        pullRequestNumber: z.number().int().positive().optional(),
        repositorySetup: repositorySetupSchema.optional(),
        artifacts: z
          .array(
            z.object({
              name: title,
              content: z.string().max(500_000),
              mime: z.enum([
                "text/plain",
                "text/markdown",
                "text/html",
                "application/json",
              ]),
            }),
          )
          .max(10)
          .optional(),
      })
      .parse(await c.req.json());
    const runId = c.req.param("id");
    const run = store.require("runs", runId);
    const result = completeRun(store, runId, input.leaseToken, input);
    const savedArtifacts =
      (result as typeof result & { artifacts?: typeof input.artifacts })
        .artifacts || [];
    for (const [index, item] of savedArtifacts.entries()) {
      if (store.get("artifacts", `${runId}-${index}`)) continue;
      const artifactId = `${runId}-${index}`;
      const path = resolve(config.dataDir, "artifacts", artifactId);
      mkdirSync(resolve(config.dataDir, "artifacts"), {
        recursive: true,
        mode: 0o700,
      });
      writeFileSync(path, item.content, { mode: 0o600 });
      store.put("artifacts", {
        ...entity(artifactId),
        projectId: run.projectId,
        workItemId: run.workItemId,
        runId,
        name: item.name,
        mime: item.mime,
        path: artifactId,
      });
    }
    return c.json(result);
  });
  const readArtifact = (artifactId: string) => {
    const artifact = store.require("artifacts", artifactId);
    const root = realpathSync(resolve(config.dataDir, "artifacts"));
    const path = realpathSync(resolve(root, artifact.path));
    if (!path.startsWith(root + sep)) throw new Error("Invalid artifact path");
    return { artifact, content: readFileSync(path) };
  };
  app.get("/api/preview/open", (c) => {
    const token = c.req.query("ticket") || "";
    const key = `preview-ticket:${digest(token)}`;
    const item = store.get("meta", key);
    if (!item) return c.json({ error: "Preview ticket expired" }, 401);
    store.remove("meta", key);
    const value = JSON.parse(item.value);
    if (value.expires < Date.now())
      return c.json({ error: "Preview ticket expired" }, 401);
    const session = randomBytes(32).toString("hex");
    store.put("meta", {
      ...entity(`preview-session:${digest(session)}`),
      value: JSON.stringify({
        artifactId: value.artifactId,
        expires: Date.now() + 3600_000,
      }),
    });
    setCookie(c, "workspace_preview", session, {
      httpOnly: true,
      secure: config.previewOrigin!.startsWith("https:"),
      // The single-use ticket arrives from the separate workspace origin.
      // Lax permits the cookie on its top-level redirect to this artifact.
      sameSite: "Lax",
      path: "/api/preview",
      maxAge: 3600,
    });
    return c.redirect(
      `/api/preview/artifacts/${encodeURIComponent(value.artifactId)}`,
    );
  });
  app.get("/api/preview/artifacts/:id", (c) => {
    const session = store.get(
      "meta",
      `preview-session:${digest(getCookie(c, "workspace_preview") || "")}`,
    );
    const value = session ? JSON.parse(session.value) : null;
    if (
      !value ||
      value.expires < Date.now() ||
      value.artifactId !== c.req.param("id")
    )
      return c.json({ error: "Unauthorized" }, 401);
    const { artifact, content } = readArtifact(value.artifactId);
    c.header(
      "Content-Security-Policy",
      "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    );
    c.header("Content-Type", artifact.mime);
    return c.body(content);
  });
  app.use("/api/*", async (c, next) => {
    if (!authenticated(c, store, config))
      return c.json({ error: "Sign in with GitHub" }, 401);
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      if (
        c.req.header("origin") !== config.origin ||
        !c.req.header("content-type")?.startsWith("application/json")
      )
        return c.json({ error: "Invalid request origin or content type" }, 403);
    }
    await next();
  });
  // Pushes a nudge whenever the workspace changes; the page then refreshes its state.
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const changed = () => {
        timer ??= setTimeout(() => {
          timer = undefined;
          void stream.writeSSE({ event: "changed", data: "" });
        }, 150);
      };
      store.listeners.add(changed);
      const closed = new Promise<void>((done) => stream.onAbort(done));
      while (!stream.aborted && !stream.closed) {
        await stream.writeSSE({ event: "ping", data: "" });
        await Promise.race([closed, stream.sleep(25_000)]);
      }
      store.listeners.delete(changed);
      clearTimeout(timer);
    }),
  );
  app.get("/api/state", (c) => {
    c.header("Cache-Control", "no-store");
    const kinds = [
      "projects",
      "conversations",
      "messages",
      "documents",
      "revisions",
      "workItems",
      "repositories",
      "runs",
      "attention",
      "monitors",
      "observations",
      "gaps",
      "artifacts",
      "settings",
      "harnesses",
    ] as const;
    const data = Object.fromEntries(
      kinds.map((kind) => [kind, store.list(kind)]),
    );
    data.monitors = store
      .list("monitors")
      .map(({ tokenHash: _, ...monitor }) => monitor);
    data.runs = store.list("runs").map(({ leaseToken: _, ...run }) => run);
    return c.json({
      ...data,
      meta: [],
      user: { login: authenticated(c, store, config) },
      workerOnline:
        Date.now() -
          Date.parse(store.get("meta", "worker:lastSeen")?.value || "") <
        90_000,
      github: github.status(),
    });
  });
  app.post("/api/github/connect", (c) => c.json(github.connect(), 202));
  app.post("/api/github/disconnect", async (c) => {
    await github.disconnect();
    return c.json(github.status());
  });
  app.post("/api/projects", async (c) =>
    c.json(
      store.put("projects", {
        ...entity(),
        ...projectInput.parse(await c.req.json()),
      }),
      201,
    ),
  );
  app.patch("/api/projects/:id", async (c) =>
    c.json(
      store.put("projects", {
        ...store.require("projects", c.req.param("id")),
        ...projectInput.partial().parse(await c.req.json()),
      }),
    ),
  );
  const sources = z.array(sourceInput).max(5).optional();
  app.post("/api/conversations", async (c) => {
    const input = z
      .object({
        projectId: id.optional(),
        title: title.optional(),
        repositoryId: id.optional(),
        sources,
        message: text.max(20_000).optional(),
      })
      .parse(await c.req.json());
    return c.json(
      store.transaction(() => startConversation(store, input)),
      201,
    );
  });
  app.get("/api/sources/:kind/:id", (c) => {
    const { ref } = captureSource(store, {
      kind: c.req.param("kind") as "run",
      id: c.req.param("id"),
    });
    return c.json({ ...ref, markdown: sourceMarkdown(ref) });
  });
  app.get("/api/projects/:id/diagnostics", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(projectDiagnostics(store, c.req.param("id")));
  });
  app.post("/api/runs/:id/investigate", (c) => {
    return c.json(
      store.transaction(() => {
        const failed = store.require("runs", c.req.param("id"));
        if (!["failed", "paused"].includes(failed.status))
          throw new Error("Only failed or paused runs can be investigated");
        return startConversation(store, {
          sources: [{ kind: "run", id: failed.id }],
        });
      }),
      201,
    );
  });
  app.post("/api/conversations/:id/messages", async (c) => {
    const input = z.object({ content: text }).parse(await c.req.json());
    const conversationId = c.req.param("id");
    const conv = store.require("conversations", conversationId);
    if (conversationWork(store, conv.id)?.archivedAt)
      throw new Error("Archived work is read-only");
    if (conv.wrappedAt)
      throw new Error("This conversation has been wrapped up");
    if (conversationWork(store, conv.id))
      throw new Error("Continue this plan in its work item");
    return c.json(
      store.transaction(() => {
        const message = store.put("messages", {
          ...entity(),
          conversationId,
          role: "user",
          ...input,
        });
        if (
          store.require("settings", "settings").roles.conversation.model.trim()
        )
          enqueue(store, "conversation", undefined, conversationId);
        else
          store.put("attention", {
            ...entity(`setup-${conversationId}`),
            projectId: conv.projectId,
            kind: "run",
            subjectId: conversationId,
            title: "Captured for later",
            detail:
              "Configure the conversation model in Settings, then ask for a response. Your message is saved.",
          });
        store.put("conversations", conv);
        return message;
      }),
      201,
    );
  });
  app.post("/api/conversations/:id/respond", async (c) => {
    const conversationId = c.req.param("id");
    const conv = store.require("conversations", conversationId);
    if (conversationWork(store, conv.id)?.archivedAt)
      throw new Error("Archived work is read-only");
    if (conversationWork(store, conv.id))
      throw new Error("Continue this plan in its work item");
    if (conv.wrappedAt)
      throw new Error("This conversation has been wrapped up");
    return c.json(
      store.transaction(() =>
        enqueue(store, "conversation", undefined, conversationId),
      ),
      201,
    );
  });
  app.post("/api/conversations/:id/distill", (c) => {
    const conversationId = c.req.param("id");
    const conv = store.require("conversations", conversationId);
    if (conversationWork(store, conv.id)?.archivedAt)
      throw new Error("Archived work is read-only");
    if (conversationWork(store, conv.id))
      throw new Error("Continue this plan in its work item");
    if (conv.wrappedAt)
      throw new Error("This conversation has been wrapped up");
    return c.json(
      store.transaction(() => {
        const run = enqueue(store, "conversation", undefined, conversationId);
        return store.put("runs", { ...run, purpose: "wrap" });
      }),
      201,
    );
  });
  const docInput = z.object({
    title,
    content: text,
    documentId: id.optional(),
    sourceMessageIds: z.array(id).max(1000).optional(),
  });
  const saveDocument = (
    projectId: string,
    input: z.infer<typeof docInput>,
    sources: string[],
  ) => {
    const existing = input.documentId
      ? store.require("documents", input.documentId)
      : undefined;
    if (existing && existing.projectId !== projectId)
      throw new Error("Document belongs to another project");
    const doc = store.put("documents", {
      ...(existing || entity()),
      projectId,
      title: existing?.title || input.title,
      revision: (existing?.revision || 0) + 1,
    });
    store.put("revisions", {
      ...entity(),
      documentId: doc.id,
      number: doc.revision,
      content: input.content,
      sourceMessageIds: sources,
    });
    return doc;
  };
  app.post("/api/conversations/:id/wrap", async (c) => {
    const input = docInput.parse(await c.req.json());
    const conv = store.require("conversations", c.req.param("id"));
    if (conversationWork(store, conv.id)?.archivedAt)
      throw new Error("Archived work is read-only");
    if (conversationWork(store, conv.id))
      throw new Error("Continue this plan in its work item");
    if (conv.wrappedAt)
      return c.json(store.require("documents", conv.documentId!));
    if (
      store
        .list("runs")
        .some(
          (r) =>
            r.conversationId === conv.id &&
            ["running", "queued"].includes(r.status),
        )
    )
      throw new Error("Wait for the conversation response before wrapping up");
    const messages = store
      .list("messages")
      .filter((m) => m.conversationId === conv.id);
    const sources = input.sourceMessageIds || messages.map((m) => m.id);
    if (sources.some((id) => !messages.some((m) => m.id === id)))
      throw new Error("Invalid conversation source");
    return c.json(
      store.transaction(() => {
        const doc = saveDocument(conv.projectId, input, sources);
        store.put("conversations", {
          ...conv,
          wrappedAt: now(),
          documentId: doc.id,
        });
        for (const item of store
          .list("attention")
          .filter((item) => item.subjectId === conv.id && !item.resolvedAt)) {
          store.put("attention", { ...item, resolvedAt: now() });
        }
        return doc;
      }),
    );
  });
  app.post("/api/documents", async (c) => {
    const input = docInput.extend({ projectId: id }).parse(await c.req.json());
    store.require("projects", input.projectId);
    const sources = input.sourceMessageIds || [];
    for (const source of sources) {
      const message = store.require("messages", source);
      if (
        store.require("conversations", message.conversationId).projectId !==
        input.projectId
      )
        throw new Error("Source belongs to another project");
    }
    return c.json(
      store.transaction(() => saveDocument(input.projectId, input, sources)),
      201,
    );
  });
  app.post("/api/documents/:id/revisions", async (c) => {
    const input = z
      .object({
        content: text,
        sourceMessageIds: z.array(id).optional(),
        expectedRevision: z.number().int().optional(),
        commit: z
          .string()
          .regex(/^[a-f0-9]{40,64}$/)
          .optional(),
      })
      .parse(await c.req.json());
    const doc = store.require("documents", c.req.param("id"));
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== doc.revision
    )
      throw new Error("Document changed. Refresh before saving");
    const sources =
      input.sourceMessageIds ||
      store
        .list("revisions")
        .find((r) => r.documentId === doc.id && r.number === doc.revision)
        ?.sourceMessageIds ||
      [];
    for (const source of sources) {
      const message = store.require("messages", source);
      if (
        store.require("conversations", message.conversationId).projectId !==
        doc.projectId
      )
        throw new Error("Source belongs to another project");
    }
    return c.json(
      store.transaction(() => {
        const updated = saveDocument(
          doc.projectId,
          { title: doc.title, content: input.content, documentId: doc.id },
          sources,
        );
        if (input.commit) {
          const rev = store
            .list("revisions")
            .find(
              (r) => r.documentId === doc.id && r.number === updated.revision,
            )!;
          store.put("revisions", { ...rev, commit: input.commit });
        }
        return updated;
      }),
    );
  });
  const workInput = z.object({
    projectId: id,
    title,
    description: text,
    repositoryId: id.optional(),
    documentIds: z.array(id).default([]),
    dependsOn: z.array(id).default([]),
    nextMilestone: z.string().max(20_000).optional(),
  });
  app.post("/api/work-items", async (c) => {
    const input = workInput
      .partial({ projectId: true, title: true, description: true })
      .extend({
        sources,
        start: z.enum(["plan", "implement"]).optional(),
      })
      .parse(await c.req.json());
    const { workItem, notice, created } = store.transaction(() =>
      createWorkItem(store, input),
    );
    return c.json({ ...workItem, notice, created }, created ? 201 : 200);
  });
  app.patch("/api/work-items/:id", async (c) => {
    const input = workInput
      .omit({ projectId: true })
      .partial()
      .parse(await c.req.json());
    return c.json(
      store.transaction(() => {
        const work = store.require("workItems", c.req.param("id"));
        if (work.archivedAt) throw new Error("Archived work is read-only");
        if (!["draft", "planning", "awaiting_approval"].includes(work.status))
          throw new Error("Scope can be edited only while it is being planned");
        if (
          store
            .list("runs")
            .some(
              (r) =>
                r.workItemId === work.id &&
                ["queued", "running", "paused"].includes(r.status),
            )
        )
          throw new Error(
            "Wait for the planner's reply before editing details",
          );
        // The review covered the scope as it was; a changed scope reopens the plan.
        const reopen = work.status === "awaiting_approval";
        const result: WorkItem = {
          ...work,
          ...input,
          ...(reopen && {
            status: "planning",
            planReviewRunId: undefined,
            planRounds: undefined,
            findingsAcknowledgedAt: undefined,
          }),
        };
        validateScope(store, result);
        if (reopen) resolveAttention(store, work.id, "approval");
        return store.put("workItems", result);
      }),
    );
  });
  app.post("/api/work-items/:id/actions", async (c) => {
    const input = z
      .object({
        action: z.enum([
          "plan",
          "message",
          "review",
          "address_findings",
          "approve",
          "feedback",
          "resume",
          "implement",
          "archive",
          "answer",
        ]),
        feedback: z.string().max(20_000).optional(),
        findings: z.array(z.string().max(4_000)).max(20).optional(),
        acknowledgeFindings: z.boolean().optional(),
      })
      .parse(await c.req.json());
    if (input.action === "archive")
      return c.json(archiveWork(store, c.req.param("id")));
    return c.json(
      workAction(store, c.req.param("id"), input.action, input.feedback, {
        findings: input.findings,
        acknowledgeFindings: input.acknowledgeFindings,
      }),
    );
  });
  app.post("/api/runs/:id/resume", (c) => {
    const run = store.require("runs", c.req.param("id"));
    if (runWork(store, run)?.archivedAt)
      throw new Error("Archived work is read-only");
    if (run.workItemId)
      return c.json(workAction(store, run.workItemId, "resume"));
    if (!["paused", "failed"].includes(run.status))
      throw new Error("Run is not paused");
    if (
      store
        .list("runs")
        .some(
          (r) =>
            r.id !== run.id &&
            (run.repositoryId
              ? r.repositoryId === run.repositoryId
              : r.conversationId === run.conversationId) &&
            ["queued", "running"].includes(r.status),
        )
    )
      throw new Error("This item already has an active run");
    if (run.repositoryId) resolveRepositoryAttention(store, run.repositoryId);
    return c.json(
      store.put("runs", {
        ...run,
        status: "queued",
        leaseToken: undefined,
        retryAt: undefined,
        leaseUntil: undefined,
      }),
    );
  });
  // Continues a stopped run, e.g. after a usage limit, on another harness or model.
  app.post("/api/runs/:id/continue-with", async (c) => {
    const input = harnessModel.parse(await c.req.json());
    return c.json(continueWith(store, c.req.param("id"), input), 201);
  });
  // Later runs of the role use Settings again.
  for (const [path, kind] of [
    ["work-items", "workItems"],
    ["conversations", "conversations"],
  ] as const)
    app.delete(`/api/${path}/:id/model-choices/:role`, (c) =>
      c.json(
        clearModelChoice(
          store,
          kind,
          c.req.param("id"),
          settingsRole.parse(c.req.param("role")),
        ),
      ),
    );
  app.post("/api/repositories", async (c) => {
    const input = z
      .object({ projectId: id, remote: text.max(1000) })
      .parse(await c.req.json());
    return c.json(connectRepository(store, input.projectId, input.remote), 201);
  });
  app.post("/api/monitors", async (c) =>
    c.json(createMonitor(store, await c.req.json()), 201),
  );
  app.post("/api/attention/:id/read", (c) =>
    c.json(
      store.put("attention", {
        ...store.require("attention", c.req.param("id")),
        readAt: now(),
      }),
    ),
  );
  app.patch("/api/settings", async (c) => {
    const input = z
      .object({
        concurrency: z.number().int().min(1).max(4).optional(),
        maxReviewAttempts: z.number().int().min(1).max(5).optional(),
        roles: z
          .object({
            conversation: harnessModel,
            planning: harnessModel,
            implementation: harnessModel,
            review: harnessModel,
          })
          .optional(),
        fallbacks: z
          .object({
            conversation: fallback,
            planning: fallback,
            implementation: fallback,
            review: fallback,
          })
          .optional(),
      })
      .parse(await c.req.json());
    const { fallbacks, ...rest } = input;
    const settings = {
      ...store.require("settings", "settings"),
      ...rest,
      ...(fallbacks && {
        fallbacks: Object.fromEntries(
          Object.entries(fallbacks).filter(([, config]) => config?.model),
        ),
      }),
    };
    return c.json(store.put("settings", settings));
  });
  app.get("/api/artifacts/:id/download", (c) => {
    const { artifact, content } = readArtifact(c.req.param("id"));
    c.header("Content-Type", "application/octet-stream");
    c.header(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
    );
    return c.body(content);
  });
  app.post("/api/artifacts/:id/preview", (c) => {
    const artifact = store.require("artifacts", c.req.param("id"));
    if (!config.previewOrigin)
      throw new Error("Preview origin is not configured");
    const ticket = randomBytes(32).toString("hex");
    store.put("meta", {
      ...entity(`preview-ticket:${digest(ticket)}`),
      value: JSON.stringify({
        artifactId: artifact.id,
        expires: Date.now() + 60_000,
      }),
    });
    return c.json({
      url: `${config.previewOrigin}/api/preview/open?ticket=${ticket}`,
    });
  });
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));
  app.use("/*", serveStatic({ root: "./dist" }));
  app.get("*", serveStatic({ path: "./dist/index.html" }));
  return app;
}
