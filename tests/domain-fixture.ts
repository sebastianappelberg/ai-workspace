// What the domain tests, split by area into domain-*.test.ts, start from.
import type { TestContext } from "node:test";
import { Store } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { closeAfterTest, configured, model } from "./fixtures.ts";

export function setup(t: TestContext) {
  const store = closeAfterTest(t, new Store()),
    domain = new Domain(store),
    project = domain.createProject("local-owner", "Example");
  configured(store);
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "What are our options?",
    requestId: "initial",
    model: model(),
  });
  return { store, domain, project, session };
}
/** For tests of what happens once a delivery's automatic retry is used up. */
export function spendAutomaticRetry(store: Store, id: string) {
  store.put("deliveries", {
    ...store.require("deliveries", id),
    autoRetry: "spent",
  });
}
export function finish(
  domain: Domain,
  job: NonNullable<ReturnType<Domain["claim"]>>,
  options: object = {},
) {
  return domain.complete(job.execution.id, job.execution.leaseToken!, {
    status: "succeeded",
    output: "Done",
    revision: "a".repeat(40),
    ...options,
  });
}
