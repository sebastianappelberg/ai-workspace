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

/**
 * A stand-in for a service whose description lists its own reads and writes
 * on platform resources, which its adapter runs: a release service's tags.
 * The runner's tests give it to the runner; the application's register it
 * with `registerDescription` and seed its connection and resource directly.
 */
export const standInId = "stand-in";
export const standInDescription = (
  more: Partial<IntegrationDescription> = {},
): IntegrationDescription => ({
  id: standInId,
  name: "Stand-in",
  summary: "A test's service with its own operations",
  auth: {
    type: "token",
    header: "Authorization",
    scheme: "Bearer",
    setup: {
      steps: [{ text: "Make a token." }],
      field: { label: "Token", placeholder: "Paste it" },
    },
  },
  profiles: { actions: ["read", "apply"] },
  resources: [{ type: "repository", name: "Repository" }],
  operations: [
    {
      id: "tags",
      title: "Tags",
      kind: "read",
      fields: [
        {
          name: "limit",
          kind: "integer",
          required: false,
          minimum: 1,
          maximum: 50,
        },
      ],
    },
    { id: "releases", title: "Releases", kind: "read", fields: [] },
    {
      id: "create_tag",
      title: "Create tag",
      kind: "write",
      reversible: false,
      destructive: false,
      fields: [
        { name: "name", kind: "string", required: true, maxLength: 100 },
      ],
    },
    {
      id: "delete_tag",
      title: "Delete tag",
      kind: "write",
      destructive: true,
      fields: [
        { name: "name", kind: "string", required: true, maxLength: 100 },
      ],
    },
  ],
  api: "https://api.stand-in.example",
  hosts: ["api.stand-in.example"],
  builtIn: ["tags"],
  ...more,
});
