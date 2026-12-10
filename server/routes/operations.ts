import { z } from "zod";
import {
  runnerClaimSchema,
  runnerJobReportSchema,
  runnerRenewSchema,
} from "../../contract/runner-protocol.ts";
import { owner, type App, type AppDeps } from "./context.ts";

export function registerOperationRoutes(app: App, deps: AppDeps) {
  const { operations, batches, reads, platforms, access, jobs } = deps.actions;

  app.get("/api/projects/:id/operations", (c) =>
    c.json(operations.overview(owner(c), c.req.param("id"))),
  );
  app.get("/api/projects/:id/operations/logs", (c) =>
    c.json(operations.logs(owner(c), c.req.param("id"), c.req.query())),
  );
  app.post("/api/projects/:id/operations/probes", async (c) =>
    c.json(
      operations.addProbe(owner(c), c.req.param("id"), await c.req.json()),
      201,
    ),
  );
  app.post("/api/projects/:id/operations/make-operable", async (c) =>
    c.json(
      operations.makeOperable(owner(c), c.req.param("id"), await c.req.json()),
      202,
    ),
  );
  app.get("/api/projects/:id/operations/queues", (c) =>
    c.json(
      operations.queueItems(owner(c), c.req.param("id"), {
        ...c.req.query(),
        itemIds: c.req.queries("itemId"),
      }),
    ),
  );
  app.get("/api/projects/:id/operations/batches", (c) =>
    c.json(batches.history(owner(c), c.req.param("id"))),
  );
  // The owner's own batches; Workspace proposes through its tools. A body
  // naming a queue decides on its items; otherwise it writes to operations.
  app.post("/api/projects/:id/operations/batches", async (c) => {
    const body = await c.req.json();
    return c.json(
      body && typeof body === "object" && "queue" in body
        ? batches.propose(owner(c), c.req.param("id"), body)
        : batches.proposeOperations(owner(c), c.req.param("id"), body),
      201,
    );
  });
  app.get("/api/projects/:id/operations/catalogue", (c) =>
    c.json({ resources: operations.catalogues(owner(c), c.req.param("id")) }),
  );
  app.post("/api/projects/:id/operations/reads", async (c) =>
    c.json(
      reads.request(owner(c), c.req.param("id"), await c.req.json(), {
        kind: "owner",
      }),
      202,
    ),
  );
  app.get("/api/operations/reads/:id", (c) =>
    c.json(reads.get(owner(c), c.req.param("id"))),
  );
  app.get("/api/operations/batches/:id/sealed/:index", (c) =>
    c.json(
      batches.sealed(owner(c), c.req.param("id"), Number(c.req.param("index"))),
    ),
  );
  app.delete("/api/operations/batches/:id/sealed/:index", (c) =>
    c.json(
      batches.forgetSealed(
        owner(c),
        c.req.param("id"),
        Number(c.req.param("index")),
      ),
    ),
  );
  app.get("/api/operations/batches/:id", (c) =>
    c.json(batches.view(owner(c), c.req.param("id"))),
  );
  app.post("/api/operations/batches/:id/apply", async (c) =>
    c.json(batches.apply(owner(c), c.req.param("id"), await c.req.json())),
  );
  app.post("/api/operations/batches/:id/discard", (c) =>
    c.json(batches.discard(owner(c), c.req.param("id"))),
  );
  app.post("/api/resources/:id/queues/refresh", (c) =>
    c.json(operations.refreshQueues(owner(c), c.req.param("id"))),
  );
  // Connections: tokens arrive sealed for the runner, never readable here.
  app.get("/api/connections", (c) => c.json(platforms.connections(owner(c))));
  app.post("/api/connections", async (c) =>
    c.json(platforms.addConnection(owner(c), await c.req.json()), 202),
  );
  app.get("/api/connections/requests/:id", (c) =>
    c.json(platforms.credentialRequest(owner(c), c.req.param("id"))),
  );
  app.post("/api/connections/:id/refresh", (c) =>
    c.json(platforms.refresh(owner(c), c.req.param("id"))),
  );
  app.delete("/api/connections/:id", (c) =>
    c.json(platforms.removeConnection(owner(c), c.req.param("id")), 202),
  );
  // Access grants: signed in the browser with a passkey, checked by the
  // runner. Narrowing and revoking take only the owner's session.
  app.get("/api/access", (c) => c.json(access.overview(owner(c))));
  app.post("/api/connections/:id/access", async (c) =>
    c.json(access.grant(owner(c), c.req.param("id"), await c.req.json()), 202),
  );
  app.get("/api/access/:id", (c) =>
    c.json(access.get(owner(c), c.req.param("id"))),
  );
  app.post("/api/access/:id/narrow", async (c) =>
    c.json(access.narrow(owner(c), c.req.param("id"), await c.req.json())),
  );
  app.post("/api/access/:id/revoke", (c) =>
    c.json(access.revoke(owner(c), c.req.param("id"))),
  );
  app.post("/api/resources/:id/link", async (c) =>
    c.json(
      platforms.link(owner(c), c.req.param("id"), await c.req.json()),
      201,
    ),
  );
  app.get("/api/projects/:id/operations/deployments", (c) =>
    c.json(platforms.deployments(owner(c), c.req.param("id"), c.req.query())),
  );
  app.get(
    "/api/projects/:id/operations/deployments/:connection/:deployment/log",
    (c) =>
      c.json(
        platforms.buildLog(
          owner(c),
          c.req.param("id"),
          c.req.param("connection"),
          c.req.param("deployment"),
        ),
      ),
  );
  app.post(
    "/api/projects/:id/operations/deployments/:connection/:deployment/log",
    (c) =>
      c.json(
        platforms.requestLog(
          owner(c),
          c.req.param("id"),
          c.req.param("connection"),
          c.req.param("deployment"),
        ),
        202,
      ),
  );
  app.put("/api/projects/:id/operations/primary-host", async (c) =>
    c.json(
      platforms.setPrimaryHost(owner(c), c.req.param("id"), await c.req.json()),
    ),
  );
  app.get("/api/passkeys", (c) => c.json(batches.passkeys(owner(c))));
  app.post("/api/passkeys", async (c) =>
    c.json(batches.requestPasskey(owner(c), await c.req.json()), 202),
  );
  app.get("/api/passkeys/requests/:id", (c) =>
    c.json(batches.passkeyRequest(owner(c), c.req.param("id"))),
  );
  app.post("/api/passkeys/requests/:id/approve", async (c) =>
    c.json(
      batches.approvePasskey(owner(c), c.req.param("id"), await c.req.json()),
      202,
    ),
  );
  app.post("/api/passkeys/requests/:id/decline", (c) =>
    c.json(batches.declinePasskey(owner(c), c.req.param("id"))),
  );
  app.post("/api/resources/:id/test", (c) =>
    c.json(operations.test(owner(c), c.req.param("id"))),
  );
  app.put("/api/resources/:id/paused", async (c) =>
    c.json(
      operations.pause(
        owner(c),
        c.req.param("id"),
        z.object({ paused: z.boolean() }).parse(await c.req.json()).paused,
      ),
    ),
  );
  app.put("/api/resources/:id/url", async (c) =>
    c.json(
      operations.setUrl(
        owner(c),
        c.req.param("id"),
        z.object({ url: z.string().max(500) }).parse(await c.req.json()).url,
      ),
    ),
  );
  app.delete("/api/projects/:id/operations/resources/:resourceId", (c) => {
    operations.unlink(owner(c), c.req.param("id"), c.req.param("resourceId"));
    return c.json({ ok: true });
  });
  // The runner's jobs: it waits on a claim until one is ready, then keeps
  // each one's lease and reports its output.
  app.post("/api/runner/claim", async (c) =>
    c.json(
      await jobs.claimWaiting(
        runnerClaimSchema.parse(await c.req.json()),
        c.req.raw.signal,
      ),
    ),
  );
  app.post("/api/runner/jobs/:id/renew", async (c) =>
    c.json(
      jobs.renew(
        c.req.param("id"),
        runnerRenewSchema.parse(await c.req.json()).leaseToken,
      ),
    ),
  );
  app.post("/api/runner/jobs/:id/report", async (c) =>
    c.json(
      jobs.report(
        c.req.param("id"),
        runnerJobReportSchema.parse(await c.req.json()),
      ),
    ),
  );
}
