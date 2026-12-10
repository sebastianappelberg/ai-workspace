// Cloudflare: Pages projects and Workers, read with a user token. Only named
// fields leave here: build settings, environment variables and personal data
// are never read into a report.
import { redact } from "../../contract/redact.ts";
import type { PlatformResourceReport } from "../../contract/runner-protocol.ts";
import {
  buildDeploymentId,
  type Deployment,
  type DeploymentStatus,
  type PlatformArea,
  type PlatformDomain,
} from "../../contract/platforms.ts";
import {
  PlatformError,
  tokenAdapter,
  type Platform,
  type PlatformApi,
} from "../shared/token.ts";

/** Areas of Cloudflare's API, for telling the owner what a token can't read. */
const areaOf = (path: string): PlatformArea | undefined =>
  /\/builds\//.test(path)
    ? "builds"
    : /\/workers\//.test(path)
      ? "workers"
      : /\/pages\//.test(path)
        ? "pages"
        : undefined;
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

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const asList = <T>(value: unknown): T[] =>
  Array.isArray(value) ? (value as T[]) : [];

interface CfEnvelope<T = unknown> {
  result?: T;
  result_info?: { total_pages?: unknown };
}
interface CfVerifyResult {
  status?: unknown;
}
interface CfAccount {
  id?: unknown;
  name?: unknown;
}
interface CfPagesDeployment {
  id?: unknown;
  created_on?: unknown;
  environment?: unknown;
  url?: unknown;
  latest_stage?: { name?: unknown; status?: unknown };
  deployment_trigger?: {
    type?: unknown;
    metadata?: {
      branch?: unknown;
      commit_hash?: unknown;
      commit_message?: unknown;
    };
  };
}
interface CfPagesProject {
  name?: unknown;
  subdomain?: unknown;
  production_branch?: unknown;
  framework?: unknown;
  uses_functions?: unknown;
  domains?: unknown;
  canonical_deployment?: CfPagesDeployment;
  source?: {
    type?: unknown;
    config?: {
      owner?: unknown;
      repo_name?: unknown;
      production_branch?: unknown;
    };
  };
}
interface CfPagesDomain {
  name?: unknown;
  status?: unknown;
  zone_tag?: unknown;
  validation_data?: { error_message?: unknown };
  verification_data?: { error_message?: unknown };
}
interface CfWorkerScript {
  id?: unknown;
  tag?: unknown;
  has_assets?: unknown;
  last_deployed_from?: unknown;
  modified_on?: unknown;
}
interface CfWorkerDomain {
  hostname?: unknown;
  service?: unknown;
  enabled?: unknown;
  zone_name?: unknown;
}
interface CfWorkerVersionRef {
  version_id?: unknown;
  percentage?: unknown;
}
interface CfWorkerDeployment {
  id?: unknown;
  created_on?: unknown;
  source?: unknown;
  versions?: CfWorkerVersionRef[];
  annotations?: Record<string, unknown>;
}
interface CfBuildTriggerMeta {
  version_id?: unknown;
  branch?: unknown;
  commit_hash?: unknown;
  commit_message?: unknown;
  repo_name?: unknown;
  provider_account_name?: unknown;
  provider_type?: unknown;
}
export interface CfBuild {
  version_id?: unknown;
  worker_version_id?: unknown;
  build_uuid?: unknown;
  status?: unknown;
  build_outcome?: unknown;
  created_on?: unknown;
  build_trigger_metadata?: CfBuildTriggerMeta;
}
interface CfBuildsLogsResult {
  lines?: unknown;
  data?: unknown;
  cursor?: unknown;
  truncated?: unknown;
}

const envelope = <T = unknown>(value: unknown): CfEnvelope<T> =>
  (asRecord(value) as CfEnvelope<T> | undefined) ?? {};

// Cloudflare: Pages projects and Workers. One user token reads both (Workers
// Builds refuses account-owned tokens), across every account it reaches.
const pageSize = 25;
const resourcesMax = 200;
const enc = encodeURIComponent;
const pagesStatus = (
  d: CfPagesDeployment | undefined,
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
function pagesDeployment(raw: unknown, canonical?: string): Deployment[] {
  const d = asRecord(raw) as CfPagesDeployment | undefined;
  const id = nameOf(d?.id),
    createdOn = time(d?.created_on);
  if (!d || !id || !createdOn) return [];
  const meta = d.deployment_trigger?.metadata ?? {};
  const stage = [d.latest_stage?.name, d.latest_stage?.status]
    .filter((v) => typeof v === "string")
    .join(" · ");
  const status = pagesStatus(d, canonical);
  const branch = clip(meta.branch, 200);
  const commit = hash(meta.commit_hash);
  const message = clip(meta.commit_message, 500);
  const source = clip(d.deployment_trigger?.type, 100);
  return [
    {
      id,
      environment: d.environment === "production" ? "production" : "preview",
      status,
      ...(stage && { stage: stage.slice(0, 100) }),
      ...(branch && { branch }),
      ...(commit && { commit }),
      ...(message && { message }),
      ...(typeof d.url === "string" &&
        d.url.startsWith("https://") && { url: d.url.slice(0, 500) }),
      createdOn,
      ...(source && { source }),
      build: id,
    },
  ];
}
/** A build's state, in the shared words; a success is shown by its deployment. */
const buildStatus = (b: CfBuild): DeploymentStatus | undefined => {
  if (b.status === "queued") return "queued";
  if (b.status === "initializing" || b.status === "running") return "building";
  if (b.build_outcome === "fail" || b.build_outcome === "terminated")
    return "failed";
  if (b.build_outcome === "cancelled") return "canceled";
  if (b.build_outcome === "success") return "live";
  return undefined;
};
/** Builds come back as a list, or a map keyed by version or build. */
const buildsOf = (result: unknown): CfBuild[] => {
  const root = asRecord(result);
  const value = root && "builds" in root ? root.builds : result;
  if (Array.isArray(value))
    return value.flatMap((b) => {
      const rec = asRecord(b);
      return rec ? [rec as CfBuild] : [];
    });
  const map = asRecord(value);
  if (map)
    return Object.values(map).flatMap((b) => {
      const rec = asRecord(b);
      return rec ? [rec as CfBuild] : [];
    });
  return [];
};
const versionOf = (b: CfBuild) =>
  nameOf(b.version_id) ??
  nameOf(b.build_trigger_metadata?.version_id) ??
  nameOf(b.worker_version_id);
/**
 * Builds by the Worker version each made. Cloudflare documents
 * `result.builds` as a map keyed by version id, with no version in the build
 * itself, so the key is what ties them; a list falls back to embedded ids.
 */
export function buildsByVersion(
  result: unknown,
  asked: readonly string[],
): Map<string, CfBuild> {
  const found = new Map<string, CfBuild>();
  const wanted = new Set(asked);
  const root = asRecord(result);
  const value = root && "builds" in root ? root.builds : result;
  const entries: [string | undefined, unknown][] = Array.isArray(value)
    ? value.map((b) => {
        const rec = asRecord(b) as CfBuild | undefined;
        return [rec ? versionOf(rec) : undefined, b];
      })
    : asRecord(value)
      ? Object.entries(asRecord(value)!).map(([key, b]) => {
          const rec = asRecord(b) as CfBuild | undefined;
          return [wanted.has(key) ? key : rec ? versionOf(rec) : undefined, b];
        })
      : [];
  for (const [version, b] of entries) {
    const rec = asRecord(b);
    if (version && wanted.has(version) && rec)
      found.set(version, rec as CfBuild);
  }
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
): Promise<CfBuild[]> {
  const kept: CfBuild[] = [];
  const isProduction = (b: CfBuild) =>
    !production || b.build_trigger_metadata?.branch === production;
  const finished = (b: CfBuild) => {
    const status = buildStatus(b);
    return !!status && status !== "queued" && status !== "building";
  };
  for (let page = 1; page <= buildPagesRead; page++) {
    const answer = envelope(
      await api.get(path, {
        page: String(page),
        per_page: String(buildsPerPage),
      }),
    );
    const list = buildsOf(answer.result);
    let found = false;
    for (const b of list) {
      if (kept.length < pageSize) kept.push(b);
      else if (found) break;
      else if (isProduction(b)) kept.push(b);
      if (isProduction(b) && finished(b)) found = true;
    }
    if (found) break;
    const pages = answer.result_info?.total_pages;
    if (
      list.length < buildsPerPage ||
      (typeof pages === "number" && page >= pages)
    )
      break;
  }
  return kept;
}

export const cloudflare: Platform = {
  name: "Cloudflare",
  areaOf: (path) => areaOf(path),
  async verify(api) {
    const verified = envelope<CfVerifyResult>(
      await api.get("/user/tokens/verify"),
    );
    if (verified.result?.status && verified.result.status !== "active")
      throw new PlatformError(
        "unauthorized",
        `Cloudflare says this token is ${clip(verified.result.status, 40)}.`,
      );
    const accounts = envelope(await api.get("/accounts", { per_page: "50" }));
    return asList<CfAccount>(accounts.result).flatMap((a) => {
      const id = nameOf(a?.id);
      return id && /^[\w-]{1,64}$/.test(id)
        ? [{ id, name: clip(a?.name, 200) ?? id }]
        : [];
    });
  },
  async resources(api) {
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
          const listed = envelope(
            await api.get(`${base}/pages/projects`, {
              page: String(page),
              per_page: "10",
            }),
          );
          const list = asList<CfPagesProject>(listed.result);
          for (const p of list) {
            const name = nameOf(p?.name);
            if (!name || resources.length >= resourcesMax) continue;
            const source = p?.source?.config ?? {};
            const repoOwner = nameOf(source.owner);
            const repoName = nameOf(source.repo_name);
            const repository =
              repoOwner && repoName
                ? {
                    provider: clip(p.source?.type, 40) ?? "git",
                    owner: repoOwner,
                    name: repoName,
                  }
                : undefined;
            const subdomainHost = hostName(p?.subdomain);
            const domains: PlatformDomain[] = [
              ...asList(p?.domains).flatMap((d) => {
                const host = hostName(d);
                return host && !host.endsWith(".pages.dev")
                  ? [{ host, kind: "custom" as const }]
                  : [];
              }),
              ...(subdomainHost
                ? [
                    {
                      host: subdomainHost,
                      kind: "platform" as const,
                      status: "active",
                    },
                  ]
                : []),
            ];
            const productionBranch = clip(
              source.production_branch ?? p?.production_branch,
              200,
            );
            const framework = clip(p?.framework, 100);
            resources.push({
              type: "pages-project",
              ...owner,
              name,
              ...(repository && { repository }),
              ...(productionBranch && { productionBranch }),
              domains: domains.slice(0, 50),
              details: {
                ...(framework && { framework }),
                ...(typeof p?.uses_functions === "boolean" && {
                  usesFunctions: p.uses_functions,
                }),
              },
            });
          }
          const pages = Number(listed.result_info?.total_pages);
          if (!list.length || (pages && page >= pages)) break;
        }
      });
      // Workers: the repository comes from the build of the version that's live.
      const scripts = await area("workers", async () => {
        const listed = envelope(await api.get(`${base}/workers/scripts`));
        return asList<CfWorkerScript>(listed.result);
      });
      if (!scripts?.length) continue;
      const hosts = new Map<string, PlatformDomain[]>();
      let subdomain: string | undefined;
      await area("workers", async () => {
        const listed = envelope(await api.get(`${base}/workers/domains`));
        for (const d of asList<CfWorkerDomain>(listed.result)) {
          const host = hostName(d?.hostname),
            service = nameOf(d?.service);
          if (!host || !service) continue;
          const zone = clip(d?.zone_name, 253);
          hosts.set(service, [
            ...(hosts.get(service) ?? []),
            {
              host,
              kind: "custom",
              status: d?.enabled === false ? "disabled" : "enabled",
              ...(zone && { zone }),
            },
          ]);
        }
        const sub = envelope<{ subdomain?: unknown }>(
          await api.get(`${base}/workers/subdomain`),
        );
        subdomain = hostName(sub.result?.subdomain);
      });
      for (const s of scripts) {
        const name = nameOf(s?.id);
        if (!name || resources.length >= resourcesMax) continue;
        const domains = [...(hosts.get(name) ?? [])];
        if (subdomain) {
          const enabled = envelope<{ enabled?: unknown }>(
            await area("workers", () =>
              api.get(`${base}/workers/scripts/${enc(name)}/subdomain`),
            ),
          );
          if (enabled.result?.enabled)
            domains.push({
              host: `${name}.${subdomain}.workers.dev`.toLowerCase(),
              kind: "platform",
              status: "enabled",
            });
        }
        let repository: PlatformResourceReport["repository"],
          productionBranch: string | undefined;
        if (!missing.has("builds")) {
          const deployments = envelope<{ deployments?: CfWorkerDeployment[] }>(
            await area("workers", () =>
              api.get(`${base}/workers/scripts/${enc(name)}/deployments`),
            ),
          );
          const versions = asList<CfWorkerVersionRef>(
            deployments.result?.deployments?.[0]?.versions,
          )
            .map((v) => nameOf(v?.version_id))
            .filter((v): v is string => !!v)
            .slice(0, 20);
          const builds = versions.length
            ? envelope(
                await area("builds", () =>
                  api.get(`${base}/builds/builds`, {
                    version_ids: versions.join(","),
                  }),
                ),
              )
            : undefined;
          const meta = buildsOf(builds?.result).find(
            (b) => b.build_trigger_metadata?.repo_name,
          )?.build_trigger_metadata;
          const repoName = nameOf(meta?.repo_name);
          const accountName = nameOf(meta?.provider_account_name);
          if (meta && repoName && accountName)
            repository = {
              provider: clip(meta.provider_type, 40) ?? "git",
              owner: accountName,
              name: repoName,
            };
          productionBranch = clip(meta?.branch, 200);
        }
        const tag = nameOf(s?.tag);
        const deployedFrom = clip(s?.last_deployed_from, 100);
        const modifiedOn = time(s?.modified_on);
        resources.push({
          type: "worker",
          ...owner,
          name,
          ...(tag && /^[\w-]{1,64}$/.test(tag) && { tag }),
          ...(repository && { repository }),
          ...(productionBranch && { productionBranch }),
          domains: domains.slice(0, 50),
          details: {
            ...(typeof s?.has_assets === "boolean" && {
              hasAssets: s.has_assets,
            }),
            ...(deployedFrom && { deployedFrom }),
            ...(modifiedOn && { modifiedOn }),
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
      const project = envelope<CfPagesProject>(await api.get(path));
      const canonical = nameOf(project.result?.canonical_deployment?.id);
      // Each environment is listed on its own, so a run of previews can't
      // push a failed production build out of the page.
      const byId = new Map<string, Deployment>();
      for (const env of ["production", "preview"]) {
        const listed = envelope(
          await api.get(`${path}/deployments`, {
            env,
            per_page: String(pageSize),
          }),
        );
        for (const d of asList(listed.result).flatMap((item) =>
          pagesDeployment(item, canonical),
        ))
          if (!byId.has(d.id)) byId.set(d.id, d);
      }
      // What's live is kept even when it's older than every listed one.
      if (canonical && !byId.has(canonical)) {
        const [embedded] = pagesDeployment(
          project.result?.canonical_deployment,
          canonical,
        );
        const live =
          embedded ??
          pagesDeployment(
            envelope(await api.get(`${path}/deployments/${enc(canonical)}`))
              .result,
            canonical,
          )[0];
        if (live) byId.set(live.id, live);
      }
      const deployments = withinReport([...byId.values()]);
      const statuses = envelope(await api.get(`${path}/domains`));
      const domains: PlatformDomain[] = asList<CfPagesDomain>(
        statuses.result,
      ).flatMap((d) => {
        const host = hostName(d?.name);
        if (!host) return [];
        const message =
          clip(d?.validation_data?.error_message, 500) ??
          clip(d?.verification_data?.error_message, 500);
        const status = clip(d?.status, 40);
        return [
          {
            host,
            kind: "custom" as const,
            ...(status && { status }),
            ...(message && { message }),
            ...(nameOf(d?.zone_tag) && { zone: "Cloudflare" }),
          },
        ];
      });
      const sub = hostName(project.result?.subdomain);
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
    const listed = envelope<{ deployments?: CfWorkerDeployment[] }>(
      await api.get(`${path}/deployments`),
    );
    const raw = asList<CfWorkerDeployment>(listed.result?.deployments).slice(
      0,
      pageSize,
    );
    // Which commit each live version came from, where Workers Builds made it.
    const versions = [
      ...new Set(
        raw.flatMap((d) =>
          asList<CfWorkerVersionRef>(d?.versions).map((v) =>
            nameOf(v?.version_id),
          ),
        ),
      ),
    ]
      .filter((v): v is string => !!v)
      .slice(0, 20);
    const byVersion = new Map<string, CfBuild>();
    let builds: CfBuild[] = [];
    try {
      if (versions.length)
        for (const [v, b] of buildsByVersion(
          envelope(
            await api.get(`${base}/builds/builds`, {
              version_ids: versions.join(","),
            }),
          ).result,
          versions,
        ))
          byVersion.set(v, b);
      if (address.tag) {
        const inferredBranch = byVersion.values().next().value
          ?.build_trigger_metadata?.branch;
        builds = await workerBuilds(
          api,
          `${base}/builds/workers/${enc(address.tag)}/builds`,
          address.productionBranch ??
            (typeof inferredBranch === "string" ? inferredBranch : undefined),
        );
      }
    } catch (error) {
      if (!(error instanceof PlatformError) || !error.area) throw error;
      missing.push("builds");
    }
    // A build list that names its versions fills in what the map left out.
    for (const b of builds) {
      const v = versionOf(b);
      if (v && versions.includes(v) && !byVersion.has(v)) byVersion.set(v, b);
    }
    const firstBranch = byVersion.values().next().value
      ?.build_trigger_metadata?.branch;
    const production =
      address.productionBranch ??
      (typeof firstBranch === "string" ? firstBranch : undefined);
    const deployments: Deployment[] = raw.flatMap((d, index) => {
      const id = nameOf(d?.id),
        createdOn = time(d?.created_on);
      if (!id || !createdOn) return [];
      const split = asList<CfWorkerVersionRef>(d?.versions).flatMap((v) => {
        const vid = nameOf(v?.version_id);
        if (!vid || typeof v?.percentage !== "number") return [];
        const built = byVersion.get(vid);
        const commit = hash(built?.build_trigger_metadata?.commit_hash);
        const buildId = nameOf(built?.build_uuid);
        return [
          {
            id: vid,
            percentage: Math.max(0, Math.min(100, v.percentage)),
            ...(commit && { commit }),
            ...(buildId && { build: buildId }),
          },
        ];
      });
      const main = [...split].sort((a, b) => b.percentage - a.percentage)[0];
      const build = main && byVersion.get(main.id);
      const meta = build?.build_trigger_metadata ?? {};
      const branch = clip(meta.branch, 200);
      const message = clip(
        meta.commit_message ?? d?.annotations?.["workers/message"],
        500,
      );
      const source = clip(d?.source, 100);
      const buildUuid = nameOf(build?.build_uuid);
      return [
        {
          id,
          environment: "production" as const,
          status: index === 0 ? ("live" as const) : ("superseded" as const),
          stage: source ?? "deployment",
          ...(branch && { branch }),
          ...(main?.commit && { commit: main.commit }),
          ...(message && { message }),
          createdOn,
          ...(source && { source }),
          ...(split.length > 1 && { versions: split.slice(0, 10) }),
          ...(buildUuid && { build: buildUuid }),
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
      const commit = hash(meta.commit_hash);
      const message = clip(meta.commit_message, 500);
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
        ...(commit && { commit }),
        ...(message && { message }),
        createdOn,
        source: "workers builds",
        build: uuid,
      });
    }
    deployments.sort((a, b) => b.createdOn.localeCompare(a.createdOn));
    const domains: PlatformDomain[] = [];
    const custom = envelope(
      await api.get(`${base}/workers/domains`, {
        service: address.name,
      }),
    );
    for (const d of asList<CfWorkerDomain>(custom.result)) {
      const host = hostName(d?.hostname);
      if (!host || (d?.service && d.service !== address.name)) continue;
      const zone = clip(d?.zone_name, 253);
      domains.push({
        host,
        kind: "custom",
        status: d?.enabled === false ? "disabled" : "enabled",
        ...(zone && { zone }),
      });
    }
    const sub = hostName(
      envelope<{ subdomain?: unknown }>(
        await api.get(`${base}/workers/subdomain`),
      ).result?.subdomain,
    );
    if (
      sub &&
      envelope<{ enabled?: unknown }>(await api.get(`${path}/subdomain`)).result
        ?.enabled
    )
      domains.push({
        host: `${address.name}.${sub}.workers.dev`.toLowerCase(),
        kind: "platform",
        status: "enabled",
      });
    const liveId = nameOf(raw[0]?.id);
    return {
      deployments: withinReport(deployments),
      ...(liveId && { live: liveId }),
      domains: domains.slice(0, 50),
      missing,
    };
  },
  async buildLog(api, address, deploymentId, build) {
    const base = `/accounts/${enc(address.externalAccountId)}`;
    if (address.resourceType === "pages-project") {
      const logs = envelope<{ data?: unknown }>(
        await api.get(
          `${base}/pages/projects/${enc(address.name)}/deployments/${enc(build ?? deploymentId)}/history/logs`,
        ),
      );
      return logLinesOf(logs.result?.data);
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
      const result = envelope<unknown[] | CfBuildsLogsResult>(
        await api.get(
          `${base}/builds/builds/${enc(build)}/logs`,
          cursor ? { cursor } : undefined,
        ),
      ).result;
      const resultObj = asRecord(result) as CfBuildsLogsResult | undefined;
      const entries = Array.isArray(result)
        ? result
        : Array.isArray(resultObj?.lines)
          ? resultObj.lines
          : Array.isArray(resultObj?.data)
            ? resultObj.data
            : [];
      total += entries.length;
      kept.push(...entries);
      if (kept.length > buildLogLines)
        kept.splice(0, kept.length - buildLogLines);
      const next = nameOf(resultObj?.cursor);
      // Explicitly whole, or nothing more to ask for.
      if (Array.isArray(result) || resultObj?.truncated === false) break;
      if (!next || seen.has(next) || !entries.length) {
        if (resultObj?.truncated === true) incomplete = true;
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

export const adapter = tokenAdapter("cloudflare", cloudflare);
