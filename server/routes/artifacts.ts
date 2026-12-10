import { z } from "zod";
import { ensure } from "../domain.ts";
import { now } from "../store.ts";
import { binaryArtifact } from "../../shared/types.ts";
import { proposalMime } from "../../shared/workspace.ts";
import {
  attachmentBytes,
  mediaType,
  owner,
  page,
  session,
  type App,
  type AppDeps,
} from "./context.ts";

const attachmentMime =
  /^(text\/plain|text\/markdown|application\/pdf|image\/(png|jpeg|webp))$/;

export function registerArtifactRoutes(app: App, deps: AppDeps) {
  const { store, domain, workspace, approvals, actions } = deps;
  const { event } = actions;

  app.get("/api/sessions/:id/artifacts", (c) => {
    const s = session(deps, c);
    return c.json(store.list("artifacts", { sessionId: s.id, ...page(c) }));
  });
  // An attachment arrives as the file itself, its type and name beside it, or
  // as JSON with base64 content. The answer leaves the content out: the
  // sender has it, and a phone would otherwise download its photo again.
  app.post("/api/sessions/:id/attachments", async (c) => {
    const s = session(deps, c);
    const type = mediaType(c.req.header("content-type"));
    let b: { name: string; mime: string; content: string };
    if (type === "application/json")
      b = z
        .object({
          name: z.string().min(1).max(200),
          mime: z.string().regex(attachmentMime),
          content: z.string().max(6_000_000),
        })
        .parse(await c.req.json());
    else {
      ensure(attachmentMime.test(type), "Unsupported attachment type", 415);
      const declared = Number(c.req.header("content-length") ?? 0);
      ensure(declared <= attachmentBytes, "Attachment is too large", 413);
      // Counted as it arrives, so an undeclared size stops at the limit.
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = c.req.raw.body?.getReader();
      for (;;) {
        const chunk = await reader?.read();
        if (!chunk || chunk.done) break;
        size += chunk.value.length;
        if (size > attachmentBytes) {
          await reader!.cancel().catch(() => {});
          ensure(false, "Attachment is too large", 413);
        }
        chunks.push(chunk.value);
      }
      const bytes = Buffer.concat(chunks);
      b = {
        name: z.string().min(1).max(200).parse(c.req.query("name")),
        mime: type,
        content: bytes.toString("base64"),
      };
    }
    const { content, ...a } = domain.artifact(s, {
      ...b,
      kind: "attachment",
    });
    return c.json({ ...a, contentLength: content.length }, 201);
  });
  app.get("/api/artifacts/:id", (c) => {
    const a = store.get("artifacts", c.req.param("id"));
    ensure(a, "Artifact not found", 404);
    domain.session(a.sessionId, owner(c));
    return c.json(a);
  });
  // One version's content as bytes, so images load on demand rather than in
  // the session view, and the browser keeps them: a version never changes.
  // Agent output is untrusted: only raster images render as themselves, and
  // the response can never run as a page of this origin.
  app.get("/api/artifacts/:id/content", (c) => {
    const a = store.get("artifacts", c.req.param("id"));
    ensure(a, "Artifact not found", 404);
    domain.session(a.sessionId, owner(c));
    const image = /^image\/(png|jpeg|webp|gif|avif)$/.test(a.mime);
    const body = binaryArtifact(a)
      ? Buffer.from(a.content, "base64")
      : Buffer.from(a.content, "utf8");
    return c.body(new Uint8Array(body), 200, {
      "Content-Type": image
        ? a.mime
        : binaryArtifact(a)
          ? "application/octet-stream"
          : "text/plain; charset=utf-8",
      "Content-Length": String(body.length),
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      ...(!image && {
        "Content-Disposition": "attachment",
      }),
    });
  });
  // The owner applied a Workspace proposal through its own route; this only
  // remembers that, so the proposal shows as applied after a reload.
  app.post("/api/artifacts/:id/applied", (c) => {
    const a = store.get("artifacts", c.req.param("id"));
    ensure(a, "Artifact not found", 404);
    const s = domain.session(a.sessionId, owner(c));
    ensure(
      a.mime === proposalMime && domain.inWorkspace(s),
      "Only Workspace proposals are applied",
      409,
    );
    ensure(
      !store.get("proposals", a.id),
      "Use the atomic Apply action for this proposal",
      409,
    );
    return c.json(
      store.transaction(() => {
        const value = store.put("artifacts", {
          ...a,
          appliedAt: a.appliedAt ?? now(),
        });
        event(s, "artifact.applied", { id: a.id });
        return value;
      }),
    );
  });
  // One inbox over every provider's approvals; each row is applied where it
  // was proposed (Owner Apply on the artifact, a passkey on the batch).
  app.get("/api/approvals", (c) =>
    c.json(approvals.list(owner(c), c.req.query())),
  );
  app.get("/api/approvals/:id", (c) =>
    c.json(approvals.get(owner(c), c.req.param("id"))),
  );
  app.post("/api/approvals/:id/discard", (c) =>
    c.json(approvals.discard(owner(c), c.req.param("id"))),
  );
  app.get("/api/artifacts/:id/proposal", (c) =>
    c.json(workspace.proposalView(owner(c), c.req.param("id"))),
  );
  app.post("/api/artifacts/:id/apply", async (c) =>
    c.json(
      workspace.applyProposal(owner(c), c.req.param("id"), await c.req.json()),
    ),
  );
}
