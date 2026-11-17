// Apps implementing the operations contract, workbench-ops/1: the app a
// project builds, which trusts the project's key. Each app publishes its own
// checks, logs, queues and catalogue.
import type { IntegrationDescription } from "../../contract/integration.ts";

export const description: IntegrationDescription = {
  id: "ops-app",
  name: "App",
  summary:
    "Follow an app that implements the operations contract: its health, logs, queues and operations.",
  auth: { type: "key" },
  profiles: {
    platform: ["health", "conformance", "logs"],
    queues: ["queues", "apply"],
    actions: ["catalogue", "read", "apply"],
  },
  resources: [{ type: "app", name: "App" }],
  operations: "remote",
  hosts: ["{address}"],
  // Its checks, logs, queues, catalogue and reads, as before access grants.
  builtIn: "*",
  capabilities: ["operable"],
};
