// A test's own integration: an adapter with the smallest description that
// declares what it runs, for a service that isn't registered.
import type {
  Adapter,
  Integration,
  IntegrationDescription,
} from "../contract/integration.ts";

export function fakeIntegration(
  adapter: Adapter,
  description: Partial<IntegrationDescription> = {},
): Integration {
  const ops = Object.keys(adapter.run);
  const platform = ops.filter((o) =>
    [
      "probe",
      "health",
      "conformance",
      "logs",
      "resources",
      "deployments",
      "build-log",
    ].includes(o),
  );
  const actions = ops.filter((o) => ["catalogue", "read", "apply"].includes(o));
  return {
    adapter,
    description: {
      id: adapter.id,
      name: adapter.id,
      summary: `A test's ${adapter.id}`,
      auth: { type: "none" },
      profiles: {
        ...(platform.length && { platform: platform as never }),
        ...(actions.length && { actions: actions as never }),
      },
      resources: [{ type: "thing", name: "Thing" }],
      hosts: ["{address}"],
      builtIn: [],
      ...description,
    },
  };
}
