// Access grants: what the owner's passkey lets work use on a connection,
// without asking each time. The browser builds the statement
// (`workbench-access/1`), the application keeps it, and the runner checks it
// on every job that isn't built in, so a changed application can't widen
// what anyone may reach. Narrowing or revoking takes nothing away from the
// owner, so it needs no passkey: the runner intersects what it's told.
import type { Entity, HostOrigin } from "./records.ts";
import type { PasskeyAssertion } from "./approvals.ts";

/** How long a new grant lasts unless the owner picks otherwise. */
export const accessDefaultMs = 90 * 24 * 3600_000;
/** The longest a grant may last. */
export const accessMaxMs = 365 * 24 * 3600_000;
/** How long before it expires a grant is offered for renewal. */
export const accessRenewMs = 14 * 24 * 3600_000;
/** The most resources a grant names one by one; past that, it's all of them. */
export const accessResourcesMax = 200;
/** Why a grant may not name no resources: it's never "all" by omission. */
export const accessResourcesNone =
  "Choose the resources it covers, or all of them, including any found later.";
/** Why a grant may not name more than `accessResourcesMax` one by one. */
export const accessResourcesTooMany = `Access can name at most ${accessResourcesMax} resources one by one. Choose fewer, or all of them, including any found later.`;
/**
 * What's wrong with a grant's resources, if anything: it names at least one
 * and at most `accessResourcesMax`, or explicitly all of them. The server's
 * schema and the editor both hold to it.
 */
export function accessResourcesProblem(
  resources: "*" | readonly unknown[],
): string | undefined {
  if (resources === "*") return undefined;
  if (!resources.length) return accessResourcesNone;
  if (resources.length > accessResourcesMax) return accessResourcesTooMany;
  return undefined;
}

/** One resource a grant covers, at the address it was signed for, if any. */
export interface AccessResource {
  id: string;
  /** Where it's reached, such as an app's base URL: signed, so it can't move. */
  address?: string;
}
/** Whose work a grant covers: a project's turns, or automations by id. */
export interface AccessTo {
  /** Your own and the Workspace's turns acting on these projects. */
  projects: "*" | string[];
  /** These automations' runs, named one by one. */
  automations: string[];
}
/** What a grant covers. Every list is kept sorted and without repeats. */
export interface AccessScope {
  resources: "*" | AccessResource[];
  /** Reads the work may run. */
  reads: "*" | string[];
  /** Writes the work may propose for the owner to approve. */
  writes: string[];
  /**
   * Those of `writes` that run with no passkey each time. Never an
   * operation that's external or destructive, or that takes secrets.
   */
  autoApprove: string[];
  to: AccessTo;
}
/** The work a job is for, as the application says. */
export interface AccessPrincipal {
  projectId: string;
  /** An automation's run: only grants that name it cover it. */
  automationId?: string;
}

/**
 * The resources a new grant starts from: those linked to the projects it's
 * for, none until there's one. All of a connection's, including those found
 * later, is only ever the owner's own choice.
 */
export function linkedResources(
  resources: { id: string; address?: string; projects: string[] }[],
  projects: "*" | string[],
): AccessResource[] {
  return resources
    .filter((r) =>
      projects === "*"
        ? r.projects.length > 0
        : r.projects.some((p) => projects.includes(p)),
    )
    .map((r) => ({ id: r.id, ...(r.address && { address: r.address }) }));
}
const sorted = (list: string[]) => [...new Set(list)].sort();
/** A scope in its one canonical form: what's signed, stored and compared. */
export function normalScope(s: AccessScope): AccessScope {
  const resources =
    s.resources === "*"
      ? "*"
      : [
          ...new Map(
            s.resources.map((r) => [
              r.id,
              { id: r.id, ...(r.address && { address: r.address }) },
            ]),
          ).values(),
        ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    resources,
    reads: s.reads === "*" ? "*" : sorted(s.reads),
    writes: sorted(s.writes),
    autoApprove: sorted(s.autoApprove),
    to: {
      projects: s.to.projects === "*" ? "*" : sorted(s.to.projects),
      automations: sorted(s.to.automations),
    },
  };
}

/**
 * What the owner's passkey signs to grant access: which grant, on which
 * connection and credential, over which resources (with their addresses),
 * reads and writes, which writes run on their own, for whose work, until
 * when. The credential binds it to the vault entry jobs on the connection
 * use, so it can't be presented for another connection's.
 */
export function accessStatement(a: {
  accessId: string;
  connectionId: string;
  /** The vault entry the connection's jobs run with; empty for none. */
  credential: string;
  scope: AccessScope;
  expiresAt: string;
}) {
  const s = normalScope(a.scope);
  return JSON.stringify({
    format: "workbench-access/1",
    access: a.accessId,
    connection: a.connectionId,
    credential: a.credential,
    resources:
      s.resources === "*"
        ? "*"
        : s.resources.map((r) => (r.address ? [r.id, r.address] : [r.id])),
    reads: s.reads,
    writes: s.writes,
    autoApprove: s.autoApprove,
    to: s.to,
    expires: a.expiresAt,
  });
}

const within = (part: "*" | string[], whole: "*" | string[]) =>
  whole === "*" || (part !== "*" && part.every((x) => whole.includes(x)));
/** Whether `next` takes nothing beyond `current`: a narrowing, not a widening. */
export function scopeWithin(next: AccessScope, current: AccessScope) {
  const resources =
    current.resources === "*" ||
    (next.resources !== "*" &&
      next.resources.every((r) =>
        (current.resources as AccessResource[]).some(
          (c) => c.id === r.id && (c.address ?? "") === (r.address ?? ""),
        ),
      ));
  return (
    resources &&
    within(next.reads, current.reads) &&
    within(next.writes, current.writes) &&
    within(next.autoApprove, current.autoApprove) &&
    within(next.autoApprove, next.writes) &&
    within(next.to.projects, current.to.projects) &&
    within(next.to.automations, current.to.automations)
  );
}
const meet = (a: "*" | string[], b: "*" | string[]) =>
  a === "*" ? b : b === "*" ? a : a.filter((x) => b.includes(x));
/** What both scopes allow: how the runner applies a narrowing it was told. */
export function scopeMeet(a: AccessScope, b: AccessScope): AccessScope {
  const resources =
    a.resources === "*"
      ? b.resources
      : b.resources === "*"
        ? a.resources
        : a.resources.filter((r) =>
            (b.resources as AccessResource[]).some(
              (x) => x.id === r.id && (x.address ?? "") === (r.address ?? ""),
            ),
          );
  const writes = meet(a.writes, b.writes) as string[];
  return normalScope({
    resources,
    reads: meet(a.reads, b.reads),
    writes,
    autoApprove: (meet(a.autoApprove, b.autoApprove) as string[]).filter((x) =>
      writes.includes(x),
    ),
    to: {
      projects: meet(a.to.projects, b.to.projects),
      automations: meet(a.to.automations, b.to.automations) as string[],
    },
  });
}

/** What a piece of work asks of a connection. */
export interface AccessAsk {
  resourceId: string;
  /** Where the job goes, when the resource has an address. */
  address?: string;
  kind: "read" | "write";
  operations: string[];
  /** A write that would run with no passkey: it must be in `autoApprove`. */
  auto?: boolean;
  principal: AccessPrincipal;
}
/**
 * Whether a scope covers what's asked: `true`, or why not, in words the
 * owner and agents read. The application and the runner both decide with it.
 */
export function accessCovers(
  scope: AccessScope,
  ask: AccessAsk,
): true | string {
  const p = ask.principal;
  if (p.automationId) {
    if (!scope.to.automations.includes(p.automationId))
      return "This access doesn't name this automation";
  } else if (
    scope.to.projects !== "*" &&
    !scope.to.projects.includes(p.projectId)
  )
    return "This access doesn't cover this project";
  if (scope.resources !== "*") {
    const r = scope.resources.find((x) => x.id === ask.resourceId);
    if (!r) return "This access doesn't cover this resource";
    if ((r.address ?? "") !== (ask.address ?? ""))
      return "This access was signed for the resource at another address";
  }
  for (const operation of ask.operations) {
    if (ask.kind === "read") {
      if (scope.reads !== "*" && !scope.reads.includes(operation))
        return `This access doesn't cover reading "${operation}"`;
    } else if (ask.auto) {
      if (!scope.autoApprove.includes(operation))
        return `This access doesn't let "${operation}" run without your approval`;
    } else if (!scope.writes.includes(operation))
      return `This access doesn't cover "${operation}"`;
  }
  return true;
}

export type AccessStatus =
  "verifying" | "active" | "refused" | "revoked" | "expired";
/** One grant, as the connections module keeps it. */
export interface AccessGrant extends Entity {
  ownerId: string;
  connectionId: string;
  connectionName: string;
  adapter: string;
  /** The vault entry the connection's jobs run with, as signed. */
  credential: string;
  /** What the owner signed. */
  signed: AccessScope;
  /** What it covers now: the signed scope, or a narrowing of it. */
  scope: AccessScope;
  expiresAt: string;
  assertion: PasskeyAssertion;
  status: AccessStatus;
  error?: string;
  /** The grant this one renews or widens, revoked once this one is verified. */
  replaces?: string;
  /** The request from work this answers, granted once this one is verified. */
  request?: string;
  /** Raised by each narrowing; the runner is told until it has caught up. */
  version: number;
  /** The version the runner last confirmed: a narrowing or a revocation. */
  runnerVersion: number;
  /** The version the job out now tells the runner. */
  leaseVersion?: number;
  verifiedAt?: string;
  /** The owner turned down the inbox's offer to renew it. */
  renewalDismissedAt?: string;
  narrowedAt?: string;
  revokedAt?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
}
export type AccessGrantView = Omit<
  AccessGrant,
  "assertion" | "leaseToken" | "leaseExpiresAt" | "leaseVersion"
> & {
  /** Narrowed or revoked, and the runner hasn't confirmed it yet. */
  syncing: boolean;
  /** Close to expiring: renewing it takes one passkey. */
  renewable: boolean;
};
export function accessGrantView({
  assertion: _a,
  leaseToken: _l,
  leaseExpiresAt: _e,
  leaseVersion: _v,
  ...g
}: AccessGrant): AccessGrantView {
  const status =
    g.status === "active" && Date.parse(g.expiresAt) <= Date.now()
      ? "expired"
      : g.status;
  return {
    ...g,
    status,
    syncing: g.runnerVersion < g.version,
    renewable:
      status === "active" &&
      Date.parse(g.expiresAt) - Date.now() < accessRenewMs,
  };
}
/**
 * Work asking the owner for access: what it would like to use on one
 * connection, and why. Only the owner's passkey makes it a grant; until then
 * it covers nothing. It waits 7 days, as other proposals do.
 */
export interface AccessRequest extends Entity {
  ownerId: string;
  connectionId: string;
  connectionName: string;
  /** The project whose work asked. */
  projectId: string;
  /** The turn or run that asked, as the host recorded it. */
  proposedBy?: HostOrigin;
  /** What it asks for: a scope for the work that asked, which the owner may change. */
  scope: AccessScope;
  reason: string;
  status: "pending" | "granted" | "discarded" | "expired";
  expiresAt: string;
  /** The grant the owner signed for it. */
  grantId?: string;
  decidedAt?: string;
}
/** A request as it's shown: past its expiry, it's expired. */
export function accessRequestView(r: AccessRequest): AccessRequest {
  return r.status === "pending" && Date.parse(r.expiresAt) <= Date.now()
    ? { ...r, status: "expired", decidedAt: r.expiresAt }
    : r;
}
/** Words for a scope, for lists and agents. */
export function scopeWords(s: AccessScope, names: (id: string) => string) {
  const list = (x: "*" | string[], all: string) =>
    x === "*" ? all : x.length ? x.join(", ") : "none";
  return [
    `Resources: ${s.resources === "*" ? "all, including any found later" : s.resources.map((r) => names(r.id)).join(", ") || "none"}`,
    `Reads: ${list(s.reads, "all")}`,
    `Writes: ${list(s.writes, "all")}`,
    ...(s.autoApprove.length
      ? [`Without asking: ${s.autoApprove.join(", ")}`]
      : []),
    `For: ${
      [
        s.to.projects === "*"
          ? "all projects"
          : s.to.projects.length
            ? s.to.projects.map(names).join(", ")
            : "",
        ...s.to.automations.map((a) => `automation ${names(a)}`),
      ]
        .filter(Boolean)
        .join(", ") || "no one"
    }`,
  ];
}
/**
 * What the owner sees each thing called: its own name, with its id when that
 * could be taken for another beside it, so no two ever read the same. `gone`
 * names what access still covers but is no longer there, by id and a note.
 */
export function distinctLabels(
  items: readonly { id: string; name: string }[],
  gone?: { ids: readonly string[]; note: string },
): Map<string, string> {
  const known = new Set(items.map((x) => x.id));
  const all = [
    ...items,
    ...[...new Set(gone?.ids)]
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: `${id} (${gone!.note})` })),
  ];
  const read = (s: string) =>
    s.trim().replace(/\s+/g, " ").replace(/[“”]/g, '"').toLowerCase();
  const withId = (x: { id: string; name: string }) => `${x.name} (${x.id})`;
  const seen = new Map<string, Set<string>>();
  // A name is only shown alone if it's no other's name, id, or name with id.
  for (const x of all)
    for (const words of [x.name, x.id, withId(x)].map(read))
      seen.set(words, (seen.get(words) ?? new Set()).add(x.id));
  return new Map(
    all.map((x) => [
      x.id,
      seen.get(read(x.name))!.size > 1 ? withId(x) : x.name,
    ]),
  );
}
/** A name in a sentence, in quotes nothing within it can close. */
export const quoted = (name: string) => `“${name.replace(/[“”]/g, '"')}”`;
/** Names in a sentence: all of them, or `most` and a count of the rest. */
function listed(all: string[], most: number) {
  const names = all.map(quoted);
  const shown = names.length > most + 1 ? names.slice(0, most) : names;
  const last =
    shown.length < names.length
      ? `${names.length - shown.length} more`
      : shown[shown.length - 1];
  const rest = shown.length < names.length ? shown : shown.slice(0, -1);
  return rest.length ? `${rest.join(", ")} and ${last}` : last;
}
/**
 * A scope in sentences the owner reads. They name everything it covers, and
 * quote each name so it can't pass for several or for the sentence's own words
 * ("everything"): two scopes never read the same, unless `most` shortens each list where the
 * whole of it is shown beside them.
 */
export function scopeSentences(
  s: AccessScope,
  names: {
    connection: string;
    resource: (id: string) => string;
    project: (id: string) => string;
    automation: (id: string) => string;
    operation: (id: string) => string;
  },
  most = Infinity,
): string[] {
  const few = (list: string[]) => listed(list, most);
  const who = [
    ...(s.to.projects === "*"
      ? ["work in all projects"]
      : s.to.projects.length
        ? [`work in ${few(s.to.projects.map(names.project))}`]
        : []),
    ...(s.to.automations.length
      ? [
          `the ${s.to.automations.length === 1 ? "automation" : "automations"} ${few(s.to.automations.map(names.automation))}`,
        ]
      : []),
  ].join(
    s.to.projects !== "*" && s.to.projects.length > 1 ? ", and " : " and ",
  );
  const on =
    s.resources === "*"
      ? `all of ${names.connection}, including anything added later`
      : few(s.resources.map((r) => names.resource(r.id)));
  const what =
    s.reads === "*"
      ? "read everything"
      : s.reads.length
        ? `read ${few(s.reads.map(names.operation))}`
        : "make changes";
  const asks = s.writes.filter((w) => !s.autoApprove.includes(w));
  const first = who || "no one";
  return [
    `${first[0].toUpperCase()}${first.slice(1)} can ${what} on ${on}.`,
    ...(asks.length
      ? [`Asks you each time: ${few(asks.map(names.operation))}.`]
      : []),
    ...(s.autoApprove.length
      ? [
          `Runs without asking: ${listed(s.autoApprove.map(names.operation), Infinity)}.`,
        ]
      : []),
  ];
}
