// Hosting platforms, such as Cloudflare: what the runner reports about them
// (named fields only), what the workbench collects about the resources on a
// platform connection, and how the Production card shows it. Shared by the
// runner, the connections module and the UI.
import type { CheckState, SignalState } from "./operations.ts";
/** What a token was seen to read; platforms rarely report permissions. */
export type PlatformArea = "pages" | "workers" | "builds";
export interface PlatformDomain {
  host: string;
  /** `custom` is the owner's; `platform` the platform's own address. */
  kind: "custom" | "platform";
  /** The platform's word for it: active, pending, error… or enabled/disabled. */
  status?: string;
  /** The platform's message about a problem: its text, so untrusted. */
  message?: string;
  zone?: string;
}
export type DeploymentStatus =
  | "queued"
  | "building"
  | "deploying"
  | "live"
  | "failed"
  | "canceled"
  | "superseded";
/** A build not yet represented by a platform deployment has its own row. */
export const buildDeploymentId = (build: string) =>
  `build-${build}`.slice(0, 200);
export interface Deployment {
  id: string;
  environment: "production" | "preview";
  status: DeploymentStatus;
  /** The platform's own stage or outcome, as display text. */
  stage?: string;
  branch?: string;
  commit?: string;
  /** The commit's message: its text, so untrusted. */
  message?: string;
  url?: string;
  createdOn: string;
  /** How it got there: a build, or a client such as wrangler. */
  source?: string;
  /** A Worker's versions and their share of traffic, when split. */
  versions?: {
    id: string;
    percentage: number;
    commit?: string;
    /** The build represented by this version, even at a minority of traffic. */
    build?: string;
  }[];
  /** A build that the platform can return a log for. */
  build?: string;
}
export const platformNames: Record<string, string> = {
  cloudflare: "Cloudflare",
};
export type ResourceType = "pages-project" | "worker";
export const resourceNames: Record<string, string> = {
  "pages-project": "Pages project",
  worker: "Worker",
};
export const areaNames: Record<PlatformArea, string> = {
  pages: "Pages",
  workers: "Workers",
  builds: "Workers builds",
};
/** What a platform says about a resource, besides its domains: not secrets. */
export interface PlatformDetails {
  framework?: string;
  usesFunctions?: boolean;
  hasAssets?: boolean;
  deployedFrom?: string;
  modifiedOn?: string;
}

export const deploymentActive = new Set<DeploymentStatus>([
  "queued",
  "building",
  "deploying",
]);
export interface DeploymentView extends Deployment {
  resourceId: string;
  resourceName: string;
  /** The workbench delivery whose main merge pushed this commit. */
  delivery?: { id: string; sessionId: string };
  hasLog: boolean;
}
export interface BuildLog {
  resourceId: string;
  deploymentId: string;
  fetchedAt: string;
  lines: { ts?: string; line: string }[];
  /** Its start was left out to keep the last lines. */
  truncated?: boolean;
  /** The platform had more than was read: its end may be missing. */
  incomplete?: boolean;
}

/** What the Production card shows about one hostname. */
export interface DomainRow {
  host: string;
  url: string;
  servedBy: {
    kind: "pages-project" | "worker" | "app" | "site" | string;
    name: string;
    resourceId: string;
  }[];
  /** The platform's status, where a platform serves it. */
  status?: string;
  problem?: string;
  /** From a site check, when one watches it. */
  reachable?: SignalState;
  tls?: { state: SignalState; output?: string };
  zone?: string;
  primary: boolean;
}
export interface HostingRow {
  resourceId: string;
  platform: string;
  type: string;
  name: string;
  account?: string;
  repository?: string;
  productionBranch?: string;
  details: PlatformDetails;
  live?: DeploymentView;
  dashboardUrl?: string;
}
export interface ProductionSummary {
  primaryHost?: string;
  domains: DomainRow[];
  hosting: HostingRow[];
}

/** A platform resource, and which projects it went to or why it didn't. */
export interface ResourcePlacement {
  resourceId: string;
  connectionId: string;
  type: string;
  name: string;
  externalAccountName?: string;
  repository?: string;
  hosts: string[];
  /** The projects it's linked to. */
  projects: { id: string; name: string }[];
  /** Why it wasn't linked by itself, when it wasn't. */
  reason?: string;
}

/** Platform deployments' production state as a check: no debounce, it's a fact. */
export function settleCheck<
  T extends { state: CheckState; sinceAt?: string; okAt?: string },
>(
  check: T,
  state: Exclude<CheckState, "unknown">,
  at: string,
  detail: { output?: string } = {},
): T {
  return {
    ...check,
    state,
    observedAt: at,
    output: detail.output,
    pending: undefined,
    pendingCount: undefined,
    ...(state === "ok" && { okAt: at }),
    ...(state !== check.state && { sinceAt: at }),
  };
}
/** `owner/name` from a GitHub remote, lowercased, or nothing. */
export function githubRepository(remote: string): string | undefined {
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      remote.trim(),
    );
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined;
}
export const hostOf = (url?: string) => {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
};
