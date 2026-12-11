import type { TestContext } from "node:test";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createApp } from "../server/app.ts";
import { OperationsData } from "../server/connections/data.ts";
import { localOwnerCookie, localOwnerKey } from "../server/auth.ts";
import type { Gateway } from "../server/gateway.ts";
import type { Operation } from "../shared/types.ts";
import type { OperationOutcome } from "../server/operations.ts";
import { config, configured, closeAfterTest } from "./fixtures.ts";

export const ownerCookie = `${localOwnerCookie(config.origin)}=${localOwnerKey(config.workerToken!)}`;
export function setup(t: TestContext) {
  const domain = new Domain(closeAfterTest(t, new Store())),
    store = configured(domain.store),
    project = domain.createProject("local-owner", "Test"),
    session = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Discuss",
      requestId: "initial",
    });
  const calls: any[] = [];
  // Like a real checkout, written files produce a new revision.
  let writes = 0;
  const gateway: Gateway = {
    async call(op, s, _execution, input) {
      calls.push({ op, id: s.id, input });
      if (op === "write") writes++;
      if (op === "checkpoint")
        return {
          label: "Manual",
          revision: writes ? String(writes).padStart(40, "0") : "a".repeat(40),
        };
      if (op === "read") return { content: "file", version: "v" };
      if (op === "save-data")
        return {
          snapshot: "snap1",
          volumes: ["home"],
          savedAt: "2026-10-01T00:00:00.000Z",
          savedFrom: s.id,
        };
      if (op === "prepare")
        return {
          status: "ready",
          services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
        };
      return { ok: true };
    },
  };
  const operationsData = closeAfterTest(t, new OperationsData());
  const app = createApp(
    store,
    config,
    gateway,
    undefined,
    undefined,
    fetch,
    operationsData,
  );
  // Plays the worker's part for claimed environment operations: each one
  // reaches `calls` and completes with what `operate` returns for it.
  const worker = {
    operate: async (op: Operation): Promise<OperationOutcome> => {
      if (op.kind === "save-data")
        return {
          status: "succeeded",
          result: {
            snapshot: "snap1",
            volumes: ["home"],
            savedAt: "2026-10-01T00:00:00.000Z",
            savedFrom: op.sessionId,
          },
        };
      return {
        status: "succeeded",
        environment: {
          status: "ready",
          services: [{ port: 5173, target: "http://127.0.0.1:12345" }],
        },
      };
    },
  };
  /** Runs every operation the worker could claim now. */
  const runOperations = async () => {
    for (;;) {
      const job = store.transaction(() => domain.operations.claim());
      if (!job) return;
      const op = job.operation;
      calls.push({ op: op.kind, id: op.sessionId, input: op.input });
      domain.operations.complete(
        op.id,
        op.leaseToken!,
        await worker.operate(op),
      );
    }
  };
  const request = (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(config.origin + path, {
      method,
      headers: {
        origin: config.origin,
        "content-type": "application/json",
        cookie: ownerCookie,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return {
    store,
    domain,
    project,
    session,
    calls,
    app,
    request,
    gateway,
    worker,
    runOperations,
  };
}
