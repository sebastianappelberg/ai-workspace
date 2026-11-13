// Hosting platforms, such as Cloudflare: accounts the owner connects once, the
// resources on them, and what the workbench collects about each. The runner
// holds the tokens and makes the calls; the application keeps these records,
// with named fields only, and matches resources to projects.
import type { Entity } from "./types.ts";
import type { CheckState, SignalState } from "./operations.ts";

export const platformNames: Record<string, string> = {
  cloudflare: "Cloudflare",
};
export type ResourceType = "pages-project" | "worker";
export const resourceNames: Record<string, string> = {
  "pages-project": "Pages project",
  worker: "Worker",
};
/** What a token was seen to read; platforms rarely report permissions. */
export type PlatformArea = "pages" | "workers" | "builds";
export const areaNames: Record<PlatformArea, string> = {
  pages: "Pages",
  workers: "Workers",
  builds: "Workers builds",
};
export interface ProviderAccount extends Entity {
  ownerId: string;
  platform: string;
  name: string;
  status: "connecting" | "connected" | "needs_sign_in" | "failing";
  /** The platform's own accounts this token reaches; not secrets. */
  accounts: { id: string; name: string }[];
  proven: PlatformArea[];
  /** Areas the token was refused, so what they'd show is missing. */
  missing: PlatformArea[];
  /** Raised each time a token is stored, so a report on an old one is ignored. */
  credentialVersion: number;
  checkedAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  errors?: number;
  nextCheckAt?: string;
  discoverRequestedAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
export type ProviderAccountView = Omit<
  ProviderAccount,
  "leaseToken" | "leaseExpiresAt" | "errors" | "nextCheckAt"
> & { refreshing: boolean };

/** A token as only the runner can read it (ECDH P-256, HKDF, AES-GCM). */
export interface SealedSecret {
  /** The browser's one-off public key. */
  epk: { kty: "EC"; crv: "P-256"; x: string; y: string };
  iv: string;
  /** Ciphertext with its tag, base64url. */
  data: string;
}
export const sealInfo = "workbench-intake/1";
/** Binds a sealed token to its one request, so it can't be moved to another. */
export const sealContext = (requestId: string, platform: string) =>
  `${sealInfo}|${requestId}|${platform}`;
export interface AccountRequest extends Entity {
  ownerId: string;
  accountId: string;
  platform: string;
  action: "add" | "remove";
  status: "queued" | "done" | "refused";
  /** Gone once the runner has answered. */
  sealed?: SealedSecret;
  credentialVersion: number;
  error?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}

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
/** One resource on a platform, with named fields only. */
export interface PlatformResource extends Entity {
  ownerId: string;
  accountId: string;
  platform: string;
  type: ResourceType | string;
  externalAccountId: string;
  externalAccountName?: string;
  /** Its name on the platform, which its API addresses it by. */
  name: string;
  /** A Worker's tag, which its builds are addressed by. */
  tag?: string;
  repository?: { provider: string; owner: string; name: string };
  productionBranch?: string;
  domains: PlatformDomain[];
  details: {
    framework?: string;
    usesFunctions?: boolean;
    hasAssets?: boolean;
    deployedFrom?: string;
    modifiedOn?: string;
  };
  seenAt: string;
}
/** Removing a discovered connection leaves this, so discovery doesn't add it back. */
export interface OpsDismissal extends Entity {
  ownerId: string;
  projectId: string;
  resourceId: string;
}

export type DeploymentStatus =
  | "queued"
  | "building"
  | "deploying"
  | "live"
  | "failed"
  | "canceled"
  | "superseded";
export const deploymentActive = new Set<DeploymentStatus>([
  "queued",
  "building",
  "deploying",
]);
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
export interface DeploymentView extends Deployment {
  connectionId: string;
  connectionName: string;
  /** The workbench delivery whose main merge pushed this commit. */
  delivery?: { id: string; sessionId: string };
  hasLog: boolean;
}
export interface BuildLog {
  connectionId: string;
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
    kind: "pages-project" | "worker" | "app" | "probe" | string;
    name: string;
    connectionId: string;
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
  connectionId: string;
  platform: string;
  type: string;
  name: string;
  account?: string;
  repository?: string;
  productionBranch?: string;
  details: PlatformResource["details"];
  live?: DeploymentView;
  dashboardUrl?: string;
}
export interface ProductionSummary {
  primaryHost?: string;
  domains: DomainRow[];
  hosting: HostingRow[];
}

/** A resource a token can see, and where it went or why it didn't. */
export interface ResourcePlacement {
  resourceId: string;
  accountId: string;
  type: string;
  name: string;
  externalAccountName?: string;
  repository?: string;
  hosts: string[];
  projects: { id: string; name: string; connectionId: string }[];
  /** Why it wasn't connected by itself, when it wasn't. */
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
