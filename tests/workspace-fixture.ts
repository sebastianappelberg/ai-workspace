import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { OperationsData } from "../server/connections/data.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import type { GitHubConnection } from "../server/github.ts";
import type { Job } from "../shared/types.ts";
import { config, configured, closeAfterTest } from "./fixtures.ts";
import type { Config } from "../server/auth.ts";

export const owner = "local-owner";
const cookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
export function setup(
  t: TestContext,
  github?: GitHubConnection,
  /** Settings beside the fixture's own, such as the runner's token. */
  more: Partial<Config> = {},
) {
  const domain = new Domain(closeAfterTest(t, new Store())),
    store = domain.store;
  store.put("settings", {
    ...configured(store).require("settings", "settings"),
    capacity: 16,
  });
  const project = domain.createProject(owner, "Garden");
  const target = domain.createSession(owner, {
    projectId: project.id,
    prompt: "Plan the beds",
    requestId: "target",
  });
  const calls: { op: string; id: string }[] = [];
  const gateway: Gateway = {
    async call(op, s) {
      calls.push({ op, id: s.id });
      if (op === "logs") return { app: "listening on 5173" };
      if (op === "diff") return { content: "diff --git a/x b/x" };
      if (op === "prepare" || op === "sleep")
        return { status: op === "prepare" ? "ready" : "sleeping" };
      return { ok: true };
    },
  };
  const operationsData = closeAfterTest(t, new OperationsData());
  const app = createApp(
    store,
    { ...config, ...more },
    gateway,
    github,
    undefined,
    fetch,
    operationsData,
  );
  const request = async (path: string, method = "GET", body?: unknown) => {
    const r = await app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        cookie,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const approve = async (proposal: { body: any }) =>
    request(`/api/artifacts/${proposal.body.id}/apply`, "POST", {
      requestId: `apply-${proposal.body.id}`,
      expectedVersionId: proposal.body.id,
    });
  const workspace = domain.workspace(owner);
  // Starts a turn in a workspace session and returns its tool caller.
  function turn(prompt: string, mode: "plan" | "build" = "build") {
    const ws = domain.createSession(owner, {
      projectId: workspace.id,
      prompt,
      mode,
      requestId: `ws-${prompt}`,
    });
    return claimed(ws.id);
  }
  // Starts that session's next turn; other turns started on the way go back to the queue.
  function claimed(sessionId: string) {
    const others: Job[] = [];
    try {
      for (let i = 0; i < 20; i++) {
        const job = domain.claim();
        assert.ok(job, `a queued turn of ${sessionId} starts`);
        if (job.session.id === sessionId) return tools(job);
        others.push(job);
      }
      throw new Error("Turn did not start");
    } finally {
      for (const { execution: e, session: s } of others) {
        store.put("executions", {
          ...store.require("executions", e.id),
          status: "queued",
          attempt: e.attempt - 1,
          leaseToken: undefined,
          leaseExpiresAt: undefined,
        });
        store.put("sessions", {
          ...store.require("sessions", s.id),
          status: "queued",
          writer: null,
          activeExecutionId: undefined,
        });
      }
    }
  }
  function tools(job: Job) {
    const call = async (route: string, body: object) => {
      const r = await app.request(
        `${config.origin}/api/worker/executions/${job.execution.id}/${route}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.workerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            leaseToken: job.execution.leaseToken,
            ...body,
          }),
        },
      );
      return { status: r.status, body: await r.json() };
    };
    const finish = (output = "Done.") =>
      domain.complete(job.execution.id, job.execution.leaseToken!, {
        status: "succeeded",
        output,
        question: /\?\s*$/.test(output),
      });
    const act = (action: string, input: unknown = {}) =>
      call("workspace", { action, input });
    const projectRead = (tool: unknown) => call("project-read", { tool });
    return { job, act, projectRead, finish };
  }
  return {
    app,
    domain,
    store,
    operationsData,
    project,
    target,
    workspace,
    request,
    turn,
    claimed,
    calls,
    approve,
  };
}
