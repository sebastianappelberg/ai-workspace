// Connections: an account and its credential, which only the runner holds.
// Each connection has resources (a Pages project, an app, a site), and projects
// link to the resources they use. One resource is collected once, however many
// projects link to it.
import type { Entity } from "./records.ts";
import type { PlatformArea } from "./platforms.ts";
import type { SealedSecret } from "./seal.ts";
import type { AccessGrant } from "./access.ts";
import type {
  ApprovalInputs,
  ConnectionApproval,
  OpsActivity,
  OpsRead,
  OpsSealed,
  PasskeyRequest,
  Resource,
} from "./operations.ts";

/**
 * Who answers a connection's resources: a hosting platform such as
 * `cloudflare`, an `ops-app` implementing the operations contract, or `site`
 * for plain site checks.
 */
export type Adapter = "cloudflare" | "ops-app" | "site";
export const adapterNames: Record<string, string> = {
  cloudflare: "Cloudflare",
  "ops-app": "App",
  site: "Site checks",
};
/** Adapters signed into with a token the owner pastes. */
export const tokenAdapters = new Set(["cloudflare"]);

export interface Connection extends Entity {
  ownerId: string;
  adapter: Adapter | string;
  name: string;
  status: "connecting" | "connected" | "needs_sign_in" | "failing";
  /** A token's: the platform's own accounts it reaches; not secrets. */
  accounts: { id: string; name: string }[];
  proven: PlatformArea[];
  /** Areas the token was refused, so what they'd show is missing. */
  missing: PlatformArea[];
  /** Raised each time a token is stored, so a report on an old one is ignored. */
  credentialVersion: number;
  /**
   * An app's: the key the runner signs its requests with, and its public half,
   * which the app trusts. The key is the project's, so every app the project
   * makes operable trusts the same one.
   */
  keyName?: string;
  publicKey?: string;
  keyId?: string;
  checkedAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  errors?: number;
  nextCheckAt?: string;
  discoverRequestedAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
export type ConnectionView = Omit<
  Connection,
  "leaseToken" | "leaseExpiresAt" | "errors" | "nextCheckAt"
> & { refreshing: boolean };
/** A token to store or forget in the runner, one at a time per connection. */
export interface CredentialRequest extends Entity {
  ownerId: string;
  connectionId: string;
  adapter: string;
  action: "add" | "remove";
  status: "queued" | "done" | "refused";
  /** Gone once the runner has answered. */
  sealed?: SealedSecret;
  credentialVersion: number;
  error?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
/** A project using a resource. Its id is `{projectId}:{resourceId}`. */
export interface ProjectLink extends Entity {
  ownerId: string;
  projectId: string;
  resourceId: string;
  /** Found by matching, linked by the owner, or added by an agent. */
  origin: "discovered" | "owner" | "agent";
  /** Removed by the owner: matching doesn't link it again until the owner does. */
  dismissed?: boolean;
}
export const linkId = (projectId: string, resourceId: string) =>
  `${projectId}:${resourceId}`;
/**
 * The connections module's records, by kind: the schema of its storage port.
 * While the module is hosted in the application, the application's store
 * keeps them, so both sides agree on them here.
 */
export interface ConnectionTables {
  connections: Connection;
  credentialRequests: CredentialRequest;
  resources: Resource;
  projectLinks: ProjectLink;
  approvals: ConnectionApproval;
  approvalInputs: ApprovalInputs;
  opsReads: OpsRead;
  opsSealed: OpsSealed;
  opsActivity: OpsActivity;
  passkeyRequests: PasskeyRequest;
  accessGrants: AccessGrant;
  /** Single values by key, such as the runner's last report. */
  meta: Entity & { value: string };
}
