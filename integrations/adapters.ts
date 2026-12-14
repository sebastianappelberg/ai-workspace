// The integrations the runner runs, one line each: each one's description
// with its adapter. Only the runner imports this.
import type { Integration } from "../contract/integration.ts";
import { description as cloudflare } from "./cloudflare/description.ts";
import { adapter as cloudflareAdapter } from "./cloudflare/adapter.ts";
import { description as github } from "./github-repos/description.ts";
import { adapter as githubAdapter } from "./github-repos/adapter.ts";
import { description as opsApp } from "./ops-app/description.ts";
import { adapter as opsAppAdapter } from "./ops-app/adapter.ts";
import { description as site } from "./site/description.ts";
import { adapter as siteAdapter } from "./site/adapter.ts";

export const integrations: readonly Integration[] = [
  { description: cloudflare, adapter: cloudflareAdapter },
  { description: github, adapter: githubAdapter },
  { description: opsApp, adapter: opsAppAdapter },
  { description: site, adapter: siteAdapter },
];
