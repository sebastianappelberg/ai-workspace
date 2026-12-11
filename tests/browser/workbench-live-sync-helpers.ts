import type { APIRequestContext } from "@playwright/test";

/** Starts a running turn in a new session; `reply` streams its text as the worker does. */
export async function runningTurn(
  request: APIRequestContext,
  baseURL: string,
  prompt: string,
) {
  const headers = { origin: baseURL };
  const state = await (await request.get("/api/state")).json();
  const session = await (
    await request.post("/api/sessions", {
      headers,
      data: { projectId: state.projects[0].id, prompt, requestId: prompt },
    })
  ).json();
  const execution = await (
    await request.post("/api/test/lease", {
      headers,
      data: { sessionId: session.id },
    })
  ).json();
  const reply = (text: string) =>
    request.post(`/api/worker/executions/${execution.id}/heartbeat`, {
      headers: { Authorization: "Bearer browser-worker" },
      data: {
        leaseToken: execution.leaseToken,
        progress: "Writing",
        reply: text,
      },
    });
  return { session, execution, reply };
}
