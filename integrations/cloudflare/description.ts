// Cloudflare: Pages projects and Workers, read with a user token, as a
// hosting platform: what the token can see, each resource's deployments and
// build logs.
import type { IntegrationDescription } from "../../contract/integration.ts";

/** The token template: read-only Pages and Workers, every account, no zones. */
const template = `https://dash.cloudflare.com/profile/api-tokens?${new URLSearchParams(
  {
    permissionGroupKeys: JSON.stringify([
      { key: "page", type: "read" },
      { key: "workers_scripts", type: "read" },
    ]),
    accountId: "*",
    zoneId: "all",
    name: "Workbench operations (read)",
  },
)}`;

export const description: IntegrationDescription = {
  id: "cloudflare",
  name: "Cloudflare",
  summary:
    "Follow Pages projects and Workers: their domains, what's live, deployments and build logs.",
  auth: {
    type: "token",
    header: "Authorization",
    scheme: "Bearer",
    setup: {
      steps: [
        {
          text: "Create a user API token in Cloudflare (My Profile → API Tokens) with read access to Pages and Workers. To see builds made by Workers Builds, also add read access to Workers CI (Workers Builds).",
          link: {
            label: "Open Cloudflare with these permissions filled in",
            url: template,
          },
        },
      ],
      field: { label: "API token", placeholder: "Paste the token" },
    },
  },
  profiles: { platform: ["resources", "deployments", "build-log"] },
  resources: [
    {
      type: "pages-project",
      name: "Pages project",
      area: "pages",
      link: "https://dash.cloudflare.com/{account}/pages/view/{name}",
    },
    {
      type: "worker",
      name: "Worker",
      area: "workers",
      link: "https://dash.cloudflare.com/{account}/workers/services/view/{name}/production",
    },
  ],
  areas: [
    { id: "pages", name: "Pages" },
    { id: "workers", name: "Workers" },
    { id: "builds", name: "Workers builds" },
  ],
  // Answered from what the platform profile collects, in any turn.
  operations: [
    {
      id: "deployments",
      title: "Deployments",
      description:
        "Recent deployments of the project's resources: status, branch, commit and the delivery that shipped each.",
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
    {
      id: "build_log",
      title: "Build log",
      description:
        "A deployment's build log; without deploymentId, the latest failed production build's.",
      kind: "read",
      fields: [
        {
          name: "deploymentId",
          kind: "string",
          required: false,
          maxLength: 200,
        },
      ],
    },
  ],
  api: "https://api.cloudflare.com/client/v4",
  hosts: ["api.cloudflare.com"],
  builtIn: ["resources", "deployments", "build-log"],
};
