// What an integration is: a description the application, the UI and the
// runner all read, and an adapter only the runner runs. Each integration is
// one folder, integrations/<id>/, with both; the core reads them generically
// and never names one (tests/integrations.test.ts holds it to that). Types and
// schemas only: nothing here calls a service.
import { z } from "zod";
import type { JobApproval, JobInputs, JobOutput } from "./runner-protocol.ts";
import {
  profileOperations,
  type ProfileName,
  type ProfileOperation,
} from "./profiles/index.ts";
import type { OperationSpec } from "./operations.ts";
import { platformReads } from "./profiles/platform.ts";
export { profileOperations, type ProfileName, type ProfileOperation };

/**
 * What the core may ask of an integration without knowing which it is:
 * `operable`, the app a project builds, which a Build session makes follow
 * the operations contract; `url_check`, plain checks of an address anyone
 * gives.
 */
export const capabilities = ["operable", "url_check"] as const;
export type Capability = (typeof capabilities)[number];

const id = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
const words = (max: number) => z.string().min(1).max(max);
/** A link built from named values: `{name}` is replaced, encoded. */
const template = z
  .string()
  .max(500)
  .regex(/^https:\/\/[^\s]+$/);
/** A host by name, or `{address}`: the host of the resource's own address. */
const host = z.string().regex(/^(?:\{address\}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/);
/** A host by name, or `*.` and the domain every host under is meant. */
const downloadHost = z.string().regex(/^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
const step = z.object({
  text: words(300),
  link: z.object({ label: words(100), url: template }).optional(),
});
/** How the owner signs in, and what the core needs to drive it. */
const auth = z.discriminatedUnion("type", [
  /** Nothing to sign in with: plain requests, such as site checks. */
  z.object({ type: z.literal("none") }),
  /**
   * The project's own key, which the runner makes and the app trusts:
   * every request is signed with it, as workbench-ops/1 says.
   */
  z.object({ type: z.literal("key") }),
  /**
   * The credential of the projects' sources, which the application already
   * holds: nothing to set up. The application seals it to the runner for
   * each job that needs it, and the runner never keeps it.
   */
  z
    .object({
      type: z.literal("source"),
      /** The header a request carries it in, and its scheme. */
      header: z.string().regex(/^[A-Za-z-]{1,40}$/),
      scheme: z
        .string()
        .regex(/^[A-Za-z]{1,20}$/)
        .optional(),
    })
    .strict(),
  /** A token the owner pastes, sealed in the browser to the runner. */
  z.object({
    type: z.literal("token"),
    /** The header a request carries it in, and its scheme. */
    header: z.string().regex(/^[A-Za-z-]{1,40}$/),
    scheme: z
      .string()
      .regex(/^[A-Za-z]{1,20}$/)
      .optional(),
    /** What the "Add …" form shows. */
    setup: z.object({
      steps: z.array(step).min(1).max(6),
      field: z.object({ label: words(60), placeholder: words(100) }),
    }),
  }),
]);
export type AuthDescription = z.infer<typeof auth>;
const resourceType = z.object({
  type: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  /** Its name, as the service calls it: "Pages project". */
  name: words(60),
  /** The area of the service it's in, for what a credential can't read. */
  area: z.string().max(40).optional(),
  /**
   * Where the service's own site shows one, over its `account` (the
   * service's account id) and `name`.
   */
  link: template.optional(),
});
export const integrationDescriptionSchema = z
  .object({
    id,
    /** Its name, as the owner knows it. */
    name: words(60),
    /** One line on what connecting it does. */
    summary: words(300),
    auth,
    /** Which of each profile's operations it implements. */
    profiles: z
      .object({
        platform: z.array(z.enum(profileOperations.platform)).min(1).optional(),
        queues: z.array(z.enum(profileOperations.queues)).min(1).optional(),
        actions: z.array(z.enum(profileOperations.actions)).min(1).optional(),
      })
      .strict(),
    resources: z.array(resourceType).min(1).max(20),
    /**
     * Parts of the service a credential may or may not reach, by id, with
     * their names: what's shown when a token is refused for one.
     */
    areas: z
      .array(
        z.object({ id: z.string().regex(/^[a-z]{1,20}$/), name: words(60) }),
      )
      .max(10)
      .optional(),
    /**
     * Its own operations, in the workbench-ops/1 shape: each resource's
     * catalogue. A read its platform profile collects is answered by the
     * core from that; any other read, and every write, its adapter runs
     * (`actions`: `read`, `apply`), as it would an app's. Or `remote`, when
     * each resource publishes its catalogue itself, as an app does.
     */
    operations: z
      .union([z.literal("remote"), z.array(z.custom<OperationSpec>())])
      .optional(),
    /** Its API's address: relative requests go there. */
    api: template.optional(),
    /** The only hosts its adapter may reach. */
    hosts: z.array(host).min(1).max(20),
    /**
     * Hosts its API may redirect a download to (`ApiOptions.download`), such
     * as a file store: reached only that way, never with the credential.
     */
    downloads: z.array(downloadHost).min(1).max(10).optional(),
    /**
     * What runs with no access grant: these operations (a read by its own
     * name), or all of them. Writes never do: each needs an approval.
     */
    builtIn: z.union([z.literal("*"), z.array(z.string().max(64)).max(50)]),
    capabilities: z.array(z.enum(capabilities)).max(5).optional(),
  })
  .strict();
export type IntegrationDescription = z.infer<
  typeof integrationDescriptionSchema
>;

/** The operations a description says it runs, from all its profiles. */
export const declaredOperations = (d: IntegrationDescription) =>
  new Set<string>(
    Object.values(d.profiles).flatMap((ops) => (ops ?? []) as string[]),
  );
/**
 * A description's own operations, as the core treats them: reads it answers
 * from what the platform profile collects, and the operations its adapter
 * runs, which act as each of its resources' catalogue. One its adapter can't
 * run (a read without `read`, a write without `apply`) is in neither.
 */
export function describedOperations(d: IntegrationDescription): {
  collected: OperationSpec[];
  run: OperationSpec[];
} {
  const listed = Array.isArray(d.operations) ? d.operations : [];
  const offered = declaredOperations(d);
  const isCollected = (o: OperationSpec) =>
    o.kind === "read" &&
    o.id in platformReads &&
    offered.has(platformReads[o.id as keyof typeof platformReads]);
  return {
    collected: listed.filter(isCollected),
    run: listed.filter(
      (o) =>
        !isCollected(o) && offered.has(o.kind === "read" ? "read" : "apply"),
    ),
  };
}
/** Whether a description declares an operation, so the core may schedule it. */
export const declares = (
  d: IntegrationDescription | undefined,
  operation: ProfileOperation,
) => !!d && declaredOperations(d).has(operation);
/** Whether its requests carry a credential the runner adds to a header. */
export const sendsCredential = (d: IntegrationDescription) =>
  d.auth.type === "token" || d.auth.type === "source";
/** Whether a description offers a profile. */
export const offers = (d: IntegrationDescription, profile: ProfileName) =>
  !!d.profiles[profile]?.length;
/** A description's link template, filled in with encoded values. */
export function fillTemplate(
  url: string,
  values: Record<string, string | undefined>,
): string | undefined {
  let missing = false;
  const out = url.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = values[name];
    if (value === undefined) missing = true;
    return encodeURIComponent(value ?? "");
  });
  return missing ? undefined : out;
}

/** A response through the runner's egress guard. */
export type ApiResponse = Response & {
  tlsExpiresAt?: string;
  dropped?: boolean;
};
export interface ApiOptions {
  /** The most a response may be. */
  maxBytes?: number;
  /** Same-origin redirects to follow. */
  redirects?: number;
  /** How long the whole request may take. */
  timeoutMs?: number;
  /**
   * A longer response isn't refused: its last `maxBytes` are kept, and the
   * response says it `dropped` the rest.
   */
  tail?: boolean;
  /**
   * A GET answered with a redirect to one of the description's `downloads`
   * is followed there once, over HTTPS, with none of the request's headers.
   */
  download?: boolean;
}
/**
 * How an adapter reaches its service. The runner adds the credential, sends
 * it through the egress guard, and refuses any host the description doesn't
 * declare; a relative path goes to the description's `api`.
 */
export interface ApiInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}
export interface Api {
  fetch(
    url: string,
    init?: ApiInit,
    options?: ApiOptions,
  ): Promise<ApiResponse>;
  /** Whether the runner holds the credential this job names. */
  readonly hasCredential: boolean;
}
/**
 * The project's key, for an integration that signs in with it: it signs,
 * and never hands over its private half.
 */
export interface Signer {
  kid: string;
  /** Its public half, as the app trusts it. */
  x: string;
  token(
    audience: string,
    options?: {
      claims?: Record<string, unknown>;
      header?: Record<string, unknown>;
      at?: number;
    },
  ): string;
}
/** A write's approval, checked by the runner before the adapter runs. */
export type Approved = JobApproval & {
  /** Whether it ran before: an interrupted one resumes. */
  state: "start" | "resume";
};
export interface AdapterContext {
  api: Api;
  /** The project's key, when the integration signs in with one and it's kept. */
  signer?: Signer;
  /** A write's approval: the adapter runs these items, as signed, and nothing else. */
  approval?: Approved;
  /** Reports output as it goes, for an operation such as `apply`. */
  report(output: JobOutput): Promise<void>;
  /** How long to wait before sending a failed request again. */
  retryMs: number;
}
/** The operations an adapter may implement: its profiles'. */
export type AdapterOperation = ProfileOperation;
export type Handler<O extends AdapterOperation> = (
  input: JobInputs[O],
  ctx: AdapterContext,
) => Promise<JobOutput<O> | void> | JobOutput<O>;
/**
 * The runner's side of an integration: the only code that talks to the
 * service. It implements exactly the operations its description declares.
 */
export interface Adapter {
  id: string;
  run: { [O in AdapterOperation]?: Handler<O> };
  /**
   * A token's check before it's kept: the accounts it reaches, or a thrown
   * error saying why the service refused it.
   */
  verify?(ctx: AdapterContext): Promise<{ id: string; name: string }[]>;
  /**
   * Whether a write may run with no passkey, from what the service itself
   * says of its operations now: never one that's destructive or external,
   * or that takes or gives secrets. Without it, nothing runs on its own.
   */
  automatic?(
    approval: JobApproval,
    ctx: AdapterContext,
  ): Promise<true | string>;
}
/** One registered integration, as the runner loads it. */
export interface Integration {
  description: IntegrationDescription;
  adapter: Adapter;
}
