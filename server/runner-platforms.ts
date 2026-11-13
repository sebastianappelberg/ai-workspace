// Hosting platforms, as the runner reaches them. Each platform is one module
// behind the same small interface: how to sign a request, how to list what a
// token can see, and how to collect one resource's deployments and build logs.
// Only named fields leave here: a platform's build settings, environment
// variables and personal data are never read into a report.
import { redact } from "./domain-error.ts";
import { guardedFetch, type EgressOptions } from "./runner-egress.ts";
import type {
  PlatformResourceReport,
  ResourceAddress,
} from "./runner-protocol.ts";
import {
  buildDeploymentId,
  type Deployment,
  type DeploymentStatus,
  type PlatformArea,
  type PlatformDomain,
} from "../shared/platforms.ts";

export class PlatformError extends Error {
  constructor(
    readonly outcome: "unauthorized" | "unreachable" | "invalid" | "not_found",
    message: string,
    /** Refused for one area only, such as builds; the rest still works. */
    readonly area?: PlatformArea,
  ) {
    super(message);
  }
}
export interface PlatformApi {
  /** A GET to the platform's API, answering its parsed body. */
  get(path: string, query?: Record<string, string>): Promise<any>;
}
export interface Discovery {
  accounts: { id: string; name: string }[];
  proven: PlatformArea[];
  missing: PlatformArea[];
  complete: PlatformArea[];
  resources: PlatformResourceReport[];
}
export interface Collected {
  deployments: Deployment[];
  live?: string;
  domains?: PlatformDomain[];
  missing: PlatformArea[];
}
export interface Platform {
  id: string;
  /** Its API's address; only a test may point it elsewhere. */
  apiBase: string;
  /** Headers that authenticate a request with the token. */
  authorize(token: string): Record<string, string>;
  /** Raises `unauthorized` when the platform no longer accepts the token. */
  verify(api: PlatformApi): Promise<{ id: string; name: string }[]>;
  discover(api: PlatformApi): Promise<Discovery>;
  collect(api: PlatformApi, address: ResourceAddress): Promise<Collected>;
  buildLog(
    api: PlatformApi,
    address: ResourceAddress,
    deploymentId: string,
    build?: string,
  ): Promise<{
    lines: { ts?: string; line: string }[];
    /** Its start was left out to keep the last lines. */
    truncated?: boolean;
    /** The platform had more than was read, so its end may be missing. */
    incomplete?: boolean;
  }>;
}

const clip = (value: unknown, max: number) =>
  typeof value === "string" && value ? redact(value).slice(0, max) : undefined;
const time = (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
const hash = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value)
    ? value.toLowerCase()
    : undefined;
const hostName = (value: unknown) =>
  typeof value === "string" && /^[a-z0-9.*-]{1,253}$/i.test(value)
    ? value.toLowerCase()
    : undefined;
const nameOf = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= 200
    ? value
    : undefined;
/** The most lines of one build log kept, newest last. */
export const buildLogLines = 2000;
/** The most pages of one build log read. */
export const buildLogPages = 50;
export function logLinesOf(entries: unknown): {
  lines: { ts?: string; line: string }[];
  truncated?: boolean;
} {
  const list = Array.isArray(entries) ? entries : [];
  const lines = list.flatMap((entry) => {
    // Seen as {line, ts}, [ts, line] or a plain string.
    const [ts, line] = Array.isArray(entry)
      ? [entry[0], entry[1]]
      : typeof entry === "string"
        ? [undefined, entry]
        : [entry?.ts ?? entry?.timestamp, entry?.line ?? entry?.message];
    if (typeof line !== "string") return [];
    const at = time(ts);
    return [{ ...(at && { ts: at }), line: redact(line).slice(0, 2000) }];
  });
  return lines.length > buildLogLines
    ? { lines: lines.slice(-buildLogLines), truncated: true }
    : { lines };
}

// Cloudflare: Pages projects and Workers. One user token reads both (Workers
// Builds refuses account-owned tokens), across every account it reaches.
const pageSize = 25;
const resourcesMax = 200;
const enc = encodeURIComponent;
const pagesStatus = (
  d: any,
  canonical: string | undefined,
): DeploymentStatus => {
  const stage = d?.latest_stage?.name,
    status = d?.latest_stage?.status;
  if (status === "failure") return "failed";
  if (status === "canceled" || status === "skipped") return "canceled";
  if (status === "success" && stage === "deploy")
    return d?.environment === "production" && canonical && d.id !== canonical
      ? "superseded"
      : "live";
  if (stage === "queued" || status === "idle") return "queued";
  if (stage === "deploy") return "deploying";
  return "building";
};
function pagesDeployment(d: any, canonical?: string): Deployment[] {
  const id = nameOf(d?.id),
    createdOn = time(d?.created_on);
  if (!id || !createdOn) return [];
  const meta = d?.deployment_trigger?.metadata ?? {};
  const stage = [d?.latest_stage?.name, d?.latest_stage?.status]
    .filter((v) => typeof v === "string")
    .join(" · ");
  const status = pagesStatus(d, canonical);
  return [
    {
      id,
      environment: d?.environment === "production" ? "production" : "preview",
      status,
      ...(stage && { stage: stage.slice(0, 100) }),
      ...(clip(meta.branch, 200) && { branch: clip(meta.branch, 200) }),
      ...(hash(meta.commit_hash) && { commit: hash(meta.commit_hash) }),
      ...(clip(meta.commit_message, 500) && {
        message: clip(meta.commit_message, 500),
      }),
      ...(typeof d?.url === "string" &&
        /^https:\/\//.test(d.url) && { url: d.url.slice(0, 500) }),
      createdOn,
      ...(clip(d?.deployment_trigger?.type, 100) && {
        source: clip(d.deployment_trigger.type, 100),
      }),
      build: id,
    },
  ];
}
/** A build's state, in the shared words; a success is shown by its deployment. */
const buildStatus = (b: any): DeploymentStatus | undefined => {
  if (b?.status === "queued") return "queued";
  if (b?.status === "initializing" || b?.status === "running")
    return "building";
  if (b?.build_outcome === "fail" || b?.build_outcome === "terminated")
    return "failed";
  if (b?.build_outcome === "cancelled") return "canceled";
  if (b?.build_outcome === "success") return "live";
  return undefined;
};
/** Builds come back as a list, or a map keyed by version or build. */
const buildsOf = (result: any): any[] => {
  const value = result?.builds ?? result;
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return Object.values(value);
  return [];
};
const versionOf = (b: any) =>
  nameOf(b?.version_id) ??
  nameOf(b?.build_trigger_metadata?.version_id) ??
  nameOf(b?.worker_version_id);
/**
 * Builds by the Worker version each made. Cloudflare documents
 * `result.builds` as a map keyed by version id, with no version in the build
 * itself, so the key is what ties them; a list falls back to embedded ids.
 */
export function buildsByVersion(
  result: any,
  asked: readonly string[],
): Map<string, any> {
  const found = new Map<string, any>();
  const wanted = new Set(asked);
  const value = result?.builds ?? result;
  const entries: [string | undefined, any][] = Array.isArray(value)
    ? value.map((b) => [versionOf(b), b])
    : value && typeof value === "object"
      ? Object.entries(value).map(([key, b]) => [
          wanted.has(key) ? key : versionOf(b),
          b,
        ])
      : [];
  for (const [version, b] of entries)
    if (version && wanted.has(version) && b && typeof b === "object")
      found.set(version, b);
  return found;
}

/**
 * One report's 50, newest first: what's live and the production ones down to
 * the newest that finished come first, so previews can't push them out.
 */
function withinReport(deployments: Deployment[], max = 50): Deployment[] {
  const all = [...deployments].sort((a, b) =>
    b.createdOn.localeCompare(a.createdOn),
  );
  // Two at most, so a backlog of builds still fits; the newer ones in
  // progress come next by age.
  const pinned = new Set<Deployment>();
  const settled = all.find(
    (d) =>
      d.environment === "production" &&
      (d.status === "live" ||
        d.status === "failed" ||
        d.status === "superseded"),
  );
  const live = all.find(
    (d) => d.environment === "production" && d.status === "live",
  );
  if (live) pinned.add(live);
  if (settled) pinned.add(settled);
  const rest = all.filter((d) => !pinned.has(d));
  const kept = new Set([
    ...pinned,
    ...rest.slice(0, Math.max(0, max - pinned.size)),
  ]);
  return all.filter((d) => kept.has(d));
}
/** Pages of a Worker's build list read, at most, to find its latest production outcome. */
export const buildPagesRead = 5;
const buildsPerPage = 50;
/**
 * A Worker's newest builds, plus every production build down to the newest
 * that finished, however many previews came after it. Cloudflare can't filter
 * the list by branch, so it's paged, newest first.
 */
async function workerBuilds(
  api: PlatformApi,
  path: string,
  production: string | undefined,
): Promise<any[]> {
  const kept: any[] = [];
  const isProduction = (b: any) =>
    !production || b?.build_trigger_metadata?.branch === production;
  const finished = (b: any) => {
    const status = buildStatus(b);
    return !!status && status !== "queued" && status !== "building";
  };
  for (let page = 1; page <= buildPagesRead; page++) {
    const answer = await api.get(path, {
      page: String(page),
      per_page: String(buildsPerPage),
    });
    const list = buildsOf(answer?.result);
    let found = false;
    for (const b of list) {
      if (kept.length < pageSize) kept.push(b);
      else if (found) break;
      else if (isProduction(b)) kept.push(b);
      if (isProduction(b) && finished(b)) found = true;
    }
    if (found) break;
    const pages = answer?.result_info?.total_pages;
    if (
      list.length < buildsPerPage ||
      (typeof pages === "number" && page >= pages)
    )
      break;
  }
  return kept;
}

export const cloudflare: Platform = {
  id: "cloudflare",
  apiBase: "https://api.cloudflare.com/client/v4",
  authorize: (token) => ({ Authorization: `Bearer ${token}` }),
  async verify(api) {
    const verified = await api.get("/user/tokens/verify");
    if (verified?.result?.status && verified.result.status !== "active")
      throw new PlatformError(
        "unauthorized",
        `Cloudflare says this token is ${clip(verified.result.status, 40)}.`,
      );
    const accounts = await api.get("/accounts", { per_page: "50" });
    return (Array.isArray(accounts?.result) ? accounts.result : []).flatMap(
      (a: any) =>
        nameOf(a?.id) && /^[\w-]{1,64}$/.test(a.id)
          ? [{ id: a.id, name: clip(a?.name, 200) ?? a.id }]
          : [],
    );
  },
  async discover(api) {
    const accounts = await this.verify(api);
    const proven = new Set<PlatformArea>(),
      missing = new Set<PlatformArea>(),
      complete = new Set<PlatformArea>(["pages", "workers"]);
    const resources: PlatformResourceReport[] = [];
    /** One area's listing; a refusal marks it missing and leaves the rest. */
    const area = async <T>(which: PlatformArea, read: () => Promise<T>) => {
      try {
        const value = await read();
        proven.add(which);
        return value;
      } catch (error) {
        if (
          !(error instanceof PlatformError) ||
          error.outcome === "unauthorized"
        )
          throw error;
        if (error.area || error.outcome === "not_found") missing.add(which);
        complete.delete(which);
        return undefined;
      }
    };
    for (const account of accounts) {
      const base = `/accounts/${enc(account.id)}`;
      const owner = {
        externalAccountId: account.id,
        externalAccountName: account.name,
      };
      // Pages: the repository a project builds from is on the project.
      await area("pages", async () => {
        for (let page = 1; page <= 20; page++) {
          const listed = await api.get(`${base}/pages/projects`, {
            page: String(page),
            per_page: "10",
          });
          const list = Array.isArray(listed?.result) ? listed.result : [];
          for (const p of list) {
            const name = nameOf(p?.name);
            if (!name || resources.length >= resourcesMax) continue;
            const source = p?.source?.config ?? {};
            const repository =
              nameOf(source.owner) && nameOf(source.repo_name)
                ? {
                    provider: clip(p.source.type, 40) ?? "git",
                    owner: source.owner,
                    name: source.repo_name,
                  }
                : undefined;
            const domains: PlatformDomain[] = [
              ...(Array.isArray(p?.domains) ? p.domains : []).flatMap(
                (d: unknown) => {
                  const host = hostName(d);
                  return host && !host.endsWith(".pages.dev")
                    ? [{ host, kind: "custom" as const }]
                    : [];
                },
              ),
              ...(hostName(p?.subdomain)
                ? [
                    {
                      host: hostName(p.subdomain)!,
                      kind: "platform" as const,
                      status: "active",
                    },
                  ]
                : []),
            ];
            resources.push({
              type: "pages-project",
              ...owner,
              name,
              ...(repository && { repository }),
              ...(clip(
                source.production_branch ?? p?.production_branch,
                200,
              ) && {
                productionBranch: clip(
                  source.production_branch ?? p.production_branch,
                  200,
                ),
              }),
              domains: domains.slice(0, 50),
              details: {
                ...(clip(p?.framework, 100) && {
                  framework: clip(p.framework, 100),
                }),
                ...(typeof p?.uses_functions === "boolean" && {
                  usesFunctions: p.uses_functions,
                }),
              },
            });
          }
          const pages = Number(listed?.result_info?.total_pages);
          if (!list.length || (pages && page >= pages)) break;
        }
      });
      // Workers: the repository comes from the build of the version that's live.
      const scripts = await area("workers", async () => {
        const listed = await api.get(`${base}/workers/scripts`);
        return Array.isArray(listed?.result) ? listed.result : [];
      });
      if (!scripts?.length) continue;
      const hosts = new Map<string, PlatformDomain[]>();
      let subdomain: string | undefined;
      await area("workers", async () => {
        const listed = await api.get(`${base}/workers/domains`);
        for (const d of Array.isArray(listed?.result) ? listed.result : []) {
          const host = hostName(d?.hostname),
            service = nameOf(d?.service);
          if (!host || !service) continue;
          hosts.set(service, [
            ...(hosts.get(service) ?? []),
            {
              host,
              kind: "custom",
              status: d?.enabled === false ? "disabled" : "enabled",
              ...(clip(d?.zone_name, 253) && { zone: clip(d.zone_name, 253) }),
            },
          ]);
        }
        const sub = await api.get(`${base}/workers/subdomain`);
        subdomain = hostName(sub?.result?.subdomain);
      });
      for (const s of scripts) {
        const name = nameOf(s?.id);
        if (!name || resources.length >= resourcesMax) continue;
        const domains = [...(hosts.get(name) ?? [])];
        if (subdomain) {
          const enabled = await area("workers", () =>
            api.get(`${base}/workers/scripts/${enc(name)}/subdomain`),
          );
          if (enabled?.result?.enabled)
            domains.push({
              host: `${name}.${subdomain}.workers.dev`.toLowerCase(),
              kind: "platform",
              status: "enabled",
            });
        }
        let repository: PlatformResourceReport["repository"],
          productionBranch: string | undefined;
        if (!missing.has("builds")) {
          const deployments = await area("workers", () =>
            api.get(`${base}/workers/scripts/${enc(name)}/deployments`),
          );
          const versions = (
            deployments?.result?.deployments?.[0]?.versions ?? []
          )
            .map((v: any) => nameOf(v?.version_id))
            .filter(Boolean)
            .slice(0, 20);
          const builds = versions.length
            ? await area("builds", () =>
                api.get(`${base}/builds/builds`, {
                  version_ids: versions.join(","),
                }),
              )
            : undefined;
          const meta = buildsOf(builds?.result).find(
            (b) => b?.build_trigger_metadata?.repo_name,
          )?.build_trigger_metadata;
          if (
            meta &&
            nameOf(meta.repo_name) &&
            nameOf(meta.provider_account_name)
          )
            repository = {
              provider: clip(meta.provider_type, 40) ?? "git",
              owner: meta.provider_account_name,
              name: meta.repo_name,
            };
          productionBranch = clip(meta?.branch, 200);
        }
        resources.push({
          type: "worker",
          ...owner,
          name,
          ...(nameOf(s?.tag) && /^[\w-]{1,64}$/.test(s.tag) && { tag: s.tag }),
          ...(repository && { repository }),
          ...(productionBranch && { productionBranch }),
          domains: domains.slice(0, 50),
          details: {
            ...(typeof s?.has_assets === "boolean" && {
              hasAssets: s.has_assets,
            }),
            ...(clip(s?.last_deployed_from, 100) && {
              deployedFrom: clip(s.last_deployed_from, 100),
            }),
            ...(time(s?.modified_on) && { modifiedOn: time(s.modified_on) }),
          },
        });
      }
    }
    return {
      accounts,
      proven: [...proven],
      missing: [...missing].filter((a) => !proven.has(a) || a === "builds"),
      complete: [...complete],
      resources,
    };
  },
  async collect(api, address) {
    const base = `/accounts/${enc(address.externalAccountId)}`;
    const missing: PlatformArea[] = [];
    if (address.resourceType === "pages-project") {
      const path = `${base}/pages/projects/${enc(address.name)}`;
      const project = await api.get(path);
      const canonical = nameOf(project?.result?.canonical_deployment?.id);
      // Each environment is listed on its own, so a run of previews can't
      // push a failed production build out of the page.
      const byId = new Map<string, Deployment>();
      for (const env of ["production", "preview"]) {
        const listed = await api.get(`${path}/deployments`, {
          env,
          per_page: String(pageSize),
        });
        for (const d of (Array.isArray(listed?.result)
          ? listed.result
          : []
        ).flatMap((d: any) => pagesDeployment(d, canonical)))
          if (!byId.has(d.id)) byId.set(d.id, d);
      }
      // What's live is kept even when it's older than every listed one.
      if (canonical && !byId.has(canonical)) {
        const [embedded] = pagesDeployment(
          project?.result?.canonical_deployment,
          canonical,
        );
        const live =
          embedded ??
          pagesDeployment(
            (await api.get(`${path}/deployments/${enc(canonical)}`))?.result,
            canonical,
          )[0];
        if (live) byId.set(live.id, live);
      }
      const deployments = withinReport([...byId.values()]);
      const statuses = await api.get(`${path}/domains`);
      const domains: PlatformDomain[] = (
        Array.isArray(statuses?.result) ? statuses.result : []
      ).flatMap((d: any) => {
        const host = hostName(d?.name);
        if (!host) return [];
        const message =
          clip(d?.validation_data?.error_message, 500) ??
          clip(d?.verification_data?.error_message, 500);
        return [
          {
            host,
            kind: "custom" as const,
            ...(clip(d?.status, 40) && { status: clip(d.status, 40) }),
            ...(message && { message }),
            ...(nameOf(d?.zone_tag) && { zone: "Cloudflare" }),
          },
        ];
      });
      const sub = hostName(project?.result?.subdomain);
      if (sub) domains.push({ host: sub, kind: "platform", status: "active" });
      return {
        deployments,
        ...(canonical && { live: canonical }),
        domains: domains.slice(0, 50),
        missing,
      };
    }
    if (address.resourceType !== "worker")
      throw new PlatformError(
        "invalid",
        `This runner can't collect ${address.resourceType}.`,
      );
    const path = `${base}/workers/scripts/${enc(address.name)}`;
    const listed = await api.get(`${path}/deployments`);
    const raw = (listed?.result?.deployments ?? []).slice(0, pageSize);
    // Which commit each live version came from, where Workers Builds made it.
    const versions = [
      ...new Set(
        raw.flatMap((d: any) =>
          (d?.versions ?? []).map((v: any) => nameOf(v?.version_id)),
        ),
      ),
    ]
      .filter((v): v is string => !!v)
      .slice(0, 20);
    const byVersion = new Map<string, any>();
    let builds: any[] = [];
    try {
      if (versions.length)
        for (const [v, b] of buildsByVersion(
          (
            await api.get(`${base}/builds/builds`, {
              version_ids: versions.join(","),
            })
          )?.result,
          versions,
        ))
          byVersion.set(v, b);
      if (address.tag)
        builds = await workerBuilds(
          api,
          `${base}/builds/workers/${enc(address.tag)}/builds`,
          address.productionBranch ??
            byVersion.values().next().value?.build_trigger_metadata?.branch,
        );
    } catch (error) {
      if (!(error instanceof PlatformError) || !error.area) throw error;
      missing.push("builds");
    }
    // A build list that names its versions fills in what the map left out.
    for (const b of builds) {
      const v = versionOf(b);
      if (v && versions.includes(v) && !byVersion.has(v)) byVersion.set(v, b);
    }
    const production =
      address.productionBranch ??
      byVersion.values().next().value?.build_trigger_metadata?.branch;
    const deployments: Deployment[] = raw.flatMap((d: any, index: number) => {
      const id = nameOf(d?.id),
        createdOn = time(d?.created_on);
      if (!id || !createdOn) return [];
      const split = (d?.versions ?? []).flatMap((v: any) => {
        const vid = nameOf(v?.version_id);
        if (!vid || typeof v?.percentage !== "number") return [];
        const built = byVersion.get(vid);
        const commit = hash(built?.build_trigger_metadata?.commit_hash);
        return [
          {
            id: vid,
            percentage: Math.max(0, Math.min(100, v.percentage)),
            ...(commit && { commit }),
            ...(nameOf(built?.build_uuid) && { build: built.build_uuid }),
          },
        ];
      });
      const main = [...split].sort((a, b) => b.percentage - a.percentage)[0];
      const build = main && byVersion.get(main.id);
      const meta = build?.build_trigger_metadata ?? {};
      return [
        {
          id,
          environment: "production" as const,
          status: index === 0 ? ("live" as const) : ("superseded" as const),
          stage: clip(d?.source, 100) ?? "deployment",
          ...(clip(meta.branch, 200) && { branch: clip(meta.branch, 200) }),
          ...(main?.commit && { commit: main.commit }),
          ...(clip(
            meta.commit_message ?? d?.annotations?.["workers/message"],
            500,
          ) && {
            message: clip(
              meta.commit_message ?? d.annotations["workers/message"],
              500,
            ),
          }),
          createdOn,
          ...(clip(d?.source, 100) && { source: clip(d.source, 100) }),
          ...(split.length > 1 && { versions: split.slice(0, 10) }),
          ...(nameOf(build?.build_uuid) && { build: build.build_uuid }),
        },
      ];
    });
    // Builds that never became a deployment: on their way, failed, or previews.
    const deployed = new Set(
      [...byVersion.values()].map((b) => nameOf(b?.build_uuid)),
    );
    for (const b of builds) {
      const uuid = nameOf(b?.build_uuid),
        status = buildStatus(b),
        createdOn = time(b?.created_on);
      if (!uuid || !status || !createdOn || deployed.has(uuid)) continue;
      const meta = b?.build_trigger_metadata ?? {};
      const branch = clip(meta.branch, 200);
      const environment =
        production && branch && branch !== production
          ? ("preview" as const)
          : ("production" as const);
      // A production build that succeeded shows as the deployment it made.
      if (status === "live" && environment === "production") continue;
      deployments.push({
        id: buildDeploymentId(uuid),
        environment,
        status,
        stage:
          status === "live"
            ? "version uploaded"
            : [b?.status, b?.build_outcome]
                .filter((v) => typeof v === "string")
                .join(" · ")
                .slice(0, 100) || "build",
        ...(branch && { branch }),
        ...(hash(meta.commit_hash) && { commit: hash(meta.commit_hash) }),
        ...(clip(meta.commit_message, 500) && {
          message: clip(meta.commit_message, 500),
        }),
        createdOn,
        source: "workers builds",
        build: uuid,
      });
    }
    deployments.sort((a, b) => b.createdOn.localeCompare(a.createdOn));
    const domains: PlatformDomain[] = [];
    const custom = await api.get(`${base}/workers/domains`, {
      service: address.name,
    });
    for (const d of Array.isArray(custom?.result) ? custom.result : []) {
      const host = hostName(d?.hostname);
      if (!host || (d?.service && d.service !== address.name)) continue;
      domains.push({
        host,
        kind: "custom",
        status: d?.enabled === false ? "disabled" : "enabled",
        ...(clip(d?.zone_name, 253) && { zone: clip(d.zone_name, 253) }),
      });
    }
    const sub = hostName(
      (await api.get(`${base}/workers/subdomain`))?.result?.subdomain,
    );
    if (sub && (await api.get(`${path}/subdomain`))?.result?.enabled)
      domains.push({
        host: `${address.name}.${sub}.workers.dev`.toLowerCase(),
        kind: "platform",
        status: "enabled",
      });
    return {
      deployments: withinReport(deployments),
      ...(nameOf(raw[0]?.id) && { live: raw[0].id }),
      domains: domains.slice(0, 50),
      missing,
    };
  },
  async buildLog(api, address, deploymentId, build) {
    const base = `/accounts/${enc(address.externalAccountId)}`;
    if (address.resourceType === "pages-project") {
      const logs = await api.get(
        `${base}/pages/projects/${enc(address.name)}/deployments/${enc(build ?? deploymentId)}/history/logs`,
      );
      return logLinesOf(logs?.result?.data);
    }
    if (!build)
      throw new PlatformError(
        "not_found",
        "This deployment wasn't made by Workers Builds, so it has no build log.",
      );
    // Cloudflare pages the log: each answer names a cursor for the rest and
    // says whether it was cut. The failure is at the end, so every page is
    // read (up to a bound) and the last lines are kept.
    const kept: unknown[] = [];
    let total = 0,
      cursor: string | undefined,
      incomplete = false;
    const seen = new Set<string>();
    for (let page = 0; ; page++) {
      if (page >= buildLogPages) {
        incomplete = true;
        break;
      }
      const result = (
        await api.get(
          `${base}/builds/builds/${enc(build)}/logs`,
          cursor ? { cursor } : undefined,
        )
      )?.result;
      const entries = Array.isArray(result)
        ? result
        : Array.isArray(result?.lines)
          ? result.lines
          : Array.isArray(result?.data)
            ? result.data
            : [];
      total += entries.length;
      kept.push(...entries);
      if (kept.length > buildLogLines)
        kept.splice(0, kept.length - buildLogLines);
      const next = nameOf(result?.cursor);
      // Explicitly whole, or nothing more to ask for.
      if (Array.isArray(result) || result?.truncated === false) break;
      if (!next || seen.has(next) || !entries.length) {
        if (result?.truncated === true) incomplete = true;
        break;
      }
      seen.add(next);
      cursor = next;
    }
    const log = logLinesOf(kept);
    return {
      lines: log.lines,
      ...((log.truncated || total > kept.length) && { truncated: true }),
      ...(incomplete && { incomplete: true }),
    };
  },
};

/** Areas of Cloudflare's API, for telling the owner what a token can't read. */
const areaOf = (path: string): PlatformArea | undefined =>
  /\/builds\//.test(path)
    ? "builds"
    : /\/workers\//.test(path)
      ? "workers"
      : /\/pages\//.test(path)
        ? "pages"
        : undefined;
/** A platform's API with one token, through the egress guard. */
export function platformApi(
  platform: Platform,
  token: string,
  egress: EgressOptions,
  apiBase = platform.apiBase,
): PlatformApi {
  const fetcher = guardedFetch({ ...egress, maxBytes: 5 * 1024 * 1024 });
  return {
    async get(path, query) {
      const url = new URL(`${apiBase.replace(/\/+$/, "")}${path}`);
      for (const [k, v] of Object.entries(query ?? {}))
        url.searchParams.set(k, v);
      let response: Response;
      try {
        response = await fetcher(url.toString(), {
          headers: { Accept: "application/json", ...platform.authorize(token) },
        });
      } catch (error) {
        throw new PlatformError(
          "unreachable",
          redact(String((error as Error)?.message ?? error)).slice(0, 500),
        );
      }
      let body: any;
      try {
        body = JSON.parse(await response.text());
      } catch {}
      const said =
        Array.isArray(body?.errors) &&
        typeof body.errors[0]?.message === "string"
          ? `: ${redact(body.errors[0].message).slice(0, 300)}`
          : "";
      if (response.status === 401)
        throw new PlatformError(
          "unauthorized",
          `${platformLabel(platform)} no longer accepts the token${said}`,
        );
      if (response.status === 403) {
        const area = areaOf(path);
        // Refused everywhere means the token is no good at all.
        if (!area)
          throw new PlatformError(
            "unauthorized",
            `${platformLabel(platform)} refused the token${said}`,
          );
        throw new PlatformError(
          "invalid",
          `The token can't read ${area}${said}`,
          area,
        );
      }
      if (response.status === 404)
        throw new PlatformError(
          "not_found",
          `Not found on ${platformLabel(platform)}${said}`,
        );
      if (response.status >= 400 || body === undefined)
        throw new PlatformError(
          "unreachable",
          `${platformLabel(platform)} answered HTTP ${response.status}${said}`,
        );
      return body;
    },
  };
}
const platformLabel = (p: Platform) =>
  p.id === "cloudflare" ? "Cloudflare" : p.id;
export const platforms: Record<string, Platform> = { cloudflare };
