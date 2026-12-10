import { z } from "zod";
import { ensure, redact } from "../domain.ts";
import { owner, session, type App, type AppDeps } from "./context.ts";

export function registerDeliveryRoutes(app: App, deps: AppDeps) {
  const { store, domain, actions } = deps;
  const { event } = actions;

  app.post("/api/sessions/:id/delivery", (c) =>
    c.json(domain.requestDelivery(c.req.param("id"), owner(c)), 201),
  );
  app.post("/api/sessions/:id/merge", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(100) })
      .parse(await c.req.json());
    return c.json(
      domain.requestMerge(c.req.param("id"), owner(c), b.requestId),
      201,
    );
  });
  app.post("/api/sessions/:id/delivery/description", async (c) => {
    const s = session(deps, c);
    const b = z
      .object({
        summary: z.string().trim().min(1).max(12000),
        validation: z.array(z.string().max(5000)).max(30).optional(),
        requestId: z.string().min(1).max(200),
      })
      .parse(await c.req.json());
    return c.json(
      store.dedupe(`delivery-description:${s.id}`, b.requestId, () => {
        const [d] = store.list("deliveries", {
          sessionId: s.id,
          newest: true,
          limit: 1,
        });
        ensure(
          d?.prNumber &&
            d.requestedBy === s.ownerId &&
            ["draft", "checks", "owner_review", "blocked"].includes(d.status),
          "No requested open PR",
          409,
        );
        const review = store
          .recent("artifacts", s.id, 500)
          .find(
            (a) =>
              a.kind === "review" &&
              a.revision === d.revision &&
              a.executionId === d.reviewExecutionId,
          );
        let evidence: string[] | undefined = d.validation;
        if (review?.content) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(review.content);
          } catch {
            /* Fall back to delivery validation if the review artifact is not JSON. */
          }
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const verdict = parsed as {
              validation?: unknown;
              notes?: unknown;
            };
            const validStrings = (v: unknown): v is string[] =>
              Array.isArray(v) && v.every((item) => typeof item === "string");
            evidence ??= validStrings(verdict.validation)
              ? verdict.validation
              : validStrings(verdict.notes)
                ? verdict.notes.filter((note) =>
                    /^(checks|validation|tests)\b/i.test(note),
                  )
                : undefined;
          }
        }
        const value = store.put("deliveries", {
          ...d,
          summary: redact(b.summary),
          validation: (b.validation ?? evidence)?.map(redact),
          descriptionUpdateRequested: true,
          descriptionError: undefined,
        });
        event(s, "delivery.updated", value);
        return value;
      }),
    );
  });
  app.post("/api/sessions/:id/review-fix", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(200) })
      .parse(await c.req.json());
    return c.json(
      domain.requestReviewFix(c.req.param("id"), owner(c), b.requestId),
      201,
    );
  });
  app.post("/api/sessions/:id/delivery/review", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(200) })
      .parse(await c.req.json());
    return c.json(
      domain.retryDeliveryReview(c.req.param("id"), owner(c), b.requestId),
    );
  });
  app.post("/api/sessions/:id/delivery/cancel", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(200) })
      .parse(await c.req.json());
    return c.json(
      domain.cancelDelivery(c.req.param("id"), owner(c), b.requestId),
    );
  });
}
