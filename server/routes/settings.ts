import { z } from "zod";
import { harnessIds } from "../../shared/harnesses.ts";
import { settingsPatch } from "../actions.ts";
import { ensure } from "../domain.ts";
import type { Gateway } from "../gateway.ts";
import { presenceSchema, pushSubscriptionSchema } from "../push.ts";
import {
  idSchema,
  modelSchema,
  type HarnessLoginState,
} from "../../shared/types.ts";
import { owner, type App, type AppContext, type AppDeps } from "./context.ts";

export function registerSettingsRoutes(app: App, deps: AppDeps) {
  const { gateway, github, actions, workspace, push, logins, quotaResets } =
    deps;

  app.patch("/api/settings", async (c) =>
    c.json(actions.updateSettings(settingsPatch.parse(await c.req.json()))),
  );
  // Automations: the owner's, per project, with their runs.
  app.get("/api/automations", (c) =>
    c.json(actions.automations.list(owner(c), c.req.query("projectId"))),
  );
  app.post("/api/automations", async (c) =>
    c.json(actions.automations.create(owner(c), await c.req.json())),
  );
  app.patch("/api/automations/:id", async (c) =>
    c.json(
      actions.automations.update(
        owner(c),
        c.req.param("id"),
        await c.req.json(),
      ),
    ),
  );
  app.delete("/api/automations/:id", (c) =>
    c.json(actions.automations.remove(owner(c), c.req.param("id"))),
  );
  app.post("/api/automations/:id/run", async (c) => {
    const b = z
      .object({ requestId: z.string().min(1).max(100) })
      .parse(await c.req.json());
    return c.json(
      actions.automations.runNow(owner(c), c.req.param("id"), b.requestId),
    );
  });
  app.get("/api/runs", (c) =>
    c.json(actions.automations.runs(owner(c), c.req.query("projectId"))),
  );
  // Snippets: the owner's reusable text, with where each is used.
  app.get("/api/snippets", (c) => c.json(actions.snippets.list(owner(c))));
  app.post("/api/snippets", async (c) =>
    c.json(actions.snippets.create(owner(c), await c.req.json())),
  );
  app.patch("/api/snippets/:id", async (c) =>
    c.json(
      actions.snippets.update(owner(c), c.req.param("id"), await c.req.json()),
    ),
  );
  app.delete("/api/snippets/:id", (c) =>
    c.json(actions.snippets.remove(owner(c), c.req.param("id"))),
  );
  // The owner reverses a Workspace agent's action unless it changed since.
  app.post("/api/actions/:id/undo", (c) =>
    c.json(workspace.undo(owner(c), c.req.param("id"))),
  );
  // Ask Workspace from anywhere, about the session the owner is viewing.
  app.post("/api/workspace/ask", async (c) => {
    const b = z
      .object({
        content: z.string().trim().min(1).max(100_000),
        requestId: z.string().min(1).max(100),
        focusSessionId: idSchema.optional(),
        model: modelSchema.optional(),
        mode: z.enum(["plan", "build"]).optional(),
      })
      .parse(await c.req.json());
    return c.json(workspace.ask(owner(c), b), 201);
  });
  const harnessParam = (c: AppContext) =>
    z.enum(harnessIds).parse(c.req.param("harness"));
  const login = (input: Parameters<NonNullable<Gateway["login"]>>[0]) => {
    ensure(gateway.login, "Sign-in needs the agent worker", 503);
    return gateway.login!(input);
  };
  app.post("/api/subscriptions/:harness/login", async (c) => {
    const state = (await login({
      action: "start",
      harness: harnessParam(c),
    })) as HarnessLoginState;
    return c.json(logins.changed(state));
  });
  app.post("/api/subscriptions/:harness/login/code", async (c) => {
    const { code } = z
      .object({ code: z.string().trim().min(1).max(2000) })
      .parse(await c.req.json());
    ensure(
      /^[\x21-\x7e]+$/.test(code),
      "Paste the code exactly as the sign-in page shows it",
      400,
    );
    const state = (await login({
      action: "input",
      harness: harnessParam(c),
      code,
    })) as HarnessLoginState;
    return c.json(logins.changed(state));
  });
  app.delete("/api/subscriptions/:harness/login", async (c) => {
    await login({ action: "cancel", harness: harnessParam(c) });
    return c.json({ ok: true });
  });
  // Only the owner's browser presses this, once confirmed: no agent tool or
  // session capability reaches it. Repeating a request id repeats its attempt.
  app.post("/api/subscriptions/:harness/quota-reset", async (c) => {
    const { requestId, offer } = z
      .object({
        requestId: z.string().uuid(),
        // What the owner confirmed; a repeat already has it.
        offer: z.string().max(100).optional(),
      })
      .parse(await c.req.json());
    return c.json(await quotaResets.use(harnessParam(c), requestId, offer));
  });
  app.post("/api/github/connect", (c) => {
    ensure(github, "GitHub connection is unavailable", 503);
    return c.json(github.connect());
  });
  app.delete("/api/github/connect", async (c) => {
    ensure(github, "GitHub connection is unavailable", 503);
    await github.disconnect();
    return c.json({ ok: true });
  });
  // Push notifications to the owner's browsers and installed apps.
  app.get("/api/push", (c) =>
    c.json({
      publicKey: push.publicKey(),
      devices: push.devices(owner(c)),
    }),
  );
  app.post("/api/push/subscriptions", async (c) =>
    c.json({
      id: push.subscribe(
        owner(c),
        pushSubscriptionSchema.parse(await c.req.json()),
        c.req.header("user-agent"),
      ),
    }),
  );
  app.delete("/api/push/subscriptions/:id", (c) => {
    ensure(
      push.unsubscribe(owner(c), c.req.param("id")),
      "Device not found",
      404,
    );
    return c.json({ ok: true });
  });
  app.put("/api/push/presence", async (c) => {
    push.present(owner(c), presenceSchema.parse(await c.req.json()));
    return c.json({ ok: true });
  });
  app.post("/api/push/subscriptions/:id/test", async (c) => {
    const result = await push.test(owner(c), c.req.param("id"));
    ensure(result, "Device not found", 404);
    return c.json(result);
  });
  app.get("/api/github/repositories", async (c) =>
    c.json((await actions.githubRepositories()).repositories),
  );
}
