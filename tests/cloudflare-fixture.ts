// A stand-in for Cloudflare's API: Pages projects, Workers, Workers Builds,
// domains and build logs, answering only a known token. Its data carries values
// the workbench must never collect, so tests can look for them everywhere.
import { createServer, type Server } from "node:http";

export const cfToken = "cf-test-token-0123456789abcdef";
/** Values that must never leave the runner: the tests search for each. */
export const neverCollected = [
  "SECRET-ANALYTICS-TOKEN",
  "SECRET-ENV-VALUE",
  "SECRET-BUILD-ENV",
  "SECRET-BUILD-TOKEN-UUID",
  "person@example.com",
  "SECRET-TXT-VALUE",
];
const commit = (c: string) => c.repeat(40).slice(0, 40);
export const commits = {
  live: commit("a"),
  failed: commit("b"),
  old: commit("c"),
  api2: commit("d"),
  api1: commit("e"),
  apiFailed: commit("f"),
};
const at = (minutesAgo: number) =>
  new Date(Date.now() - minutesAgo * 60_000).toISOString();

export function cloudflareState() {
  const pagesDeployment = (
    id: string,
    environment: string,
    stage: string,
    status: string,
    hash: string,
    minutesAgo: number,
    branch = "main",
  ) => ({
    id,
    environment,
    url: `https://${id}.site.pages.dev`,
    created_on: at(minutesAgo),
    latest_stage: { name: stage, status },
    deployment_trigger: {
      type: "github:push",
      metadata: { branch, commit_hash: hash, commit_message: `Commit ${id}` },
    },
    // Settings every deployment carries, never collected.
    build_config: { web_analytics_token: "SECRET-ANALYTICS-TOKEN" },
    env_vars: { API_KEY: { type: "plain_text", value: "SECRET-ENV-VALUE" } },
  });
  const build = (
    uuid: string,
    hash: string,
    branch: string,
    outcome: string | null,
    status: string,
    minutesAgo: number,
  ) => ({
    build_uuid: uuid,
    status,
    build_outcome: outcome,
    created_on: at(minutesAgo),
    build_trigger_metadata: {
      commit_hash: hash,
      branch,
      repo_name: "api",
      provider_account_name: "acme",
      provider_type: "github",
      commit_message: `Build ${uuid}`,
      author: "person",
      environment_variables: { SECRET: "SECRET-BUILD-ENV" },
      build_token_uuid: "SECRET-BUILD-TOKEN-UUID",
    },
  });
  return {
    token: cfToken,
    revoked: false,
    /** Areas answered with 403, as a token without that permission gets. */
    refuse: new Set<"pages" | "workers" | "builds">(),
    /** Every path asked for, to see what the runner reaches. */
    requests: [] as string[],
    accounts: [{ id: "acc1", name: "Acme" }],
    pages: [
      {
        id: "p-site",
        name: "site",
        subdomain: "site.pages.dev",
        domains: ["site.example", "site.pages.dev"],
        production_branch: "main",
        framework: "astro",
        uses_functions: false,
        canonical_deployment: { id: "dep-live" },
        source: {
          type: "github",
          config: {
            owner: "acme",
            repo_name: "site",
            production_branch: "main",
          },
        },
        build_config: { web_analytics_token: "SECRET-ANALYTICS-TOKEN" },
        deployment_configs: {
          production: {
            env_vars: {
              API_KEY: { type: "plain_text", value: "SECRET-ENV-VALUE" },
            },
          },
        },
      },
      {
        id: "p-shared",
        name: "shared",
        subdomain: "shared.pages.dev",
        domains: ["shared.pages.dev"],
        source: {
          type: "github",
          config: { owner: "acme", repo_name: "shared" },
        },
      },
      // A direct upload: no repository at all.
      {
        id: "p-loose",
        name: "loose",
        subdomain: "loose.pages.dev",
        domains: ["loose.pages.dev"],
      },
    ] as Record<string, any>[],
    pagesDeployments: {
      site: [
        pagesDeployment(
          "dep-new",
          "production",
          "build",
          "failure",
          commits.failed,
          2,
        ),
        pagesDeployment(
          "dep-live",
          "production",
          "deploy",
          "success",
          commits.live,
          60,
        ),
        pagesDeployment(
          "dep-old",
          "production",
          "deploy",
          "success",
          commits.old,
          600,
        ),
        pagesDeployment(
          "dep-prev",
          "preview",
          "deploy",
          "success",
          commits.old,
          30,
          "feature",
        ),
      ],
    } as Record<string, any[]>,
    pagesDomains: {
      site: [
        {
          name: "site.example",
          status: "active",
          zone_tag: "zone-1",
          validation_data: { status: "active", txt_value: "SECRET-TXT-VALUE" },
        },
      ],
    } as Record<string, any[]>,
    logs: {
      "dep-new": [
        { ts: at(3), line: "Installing dependencies" },
        { ts: at(2), line: `Error: build failed with token ${cfToken}` },
      ],
    } as Record<string, any[]>,
    scripts: [
      {
        id: "api",
        tag: "tag-api",
        has_assets: true,
        last_deployed_from: "workersci",
        modified_on: at(30),
      },
      {
        id: "docs",
        tag: "tag-docs",
        has_assets: true,
        last_deployed_from: "wrangler",
        modified_on: at(90),
      },
    ] as Record<string, any>[],
    workerDeployments: {
      api: [
        {
          id: "wd-2",
          created_on: at(30),
          source: "workersci",
          strategy: "percentage",
          author_email: "person@example.com",
          annotations: { "workers/triggered_by": "deployment" },
          versions: [
            { version_id: "v2", percentage: 90 },
            { version_id: "v1", percentage: 10 },
          ],
        },
        {
          id: "wd-1",
          created_on: at(300),
          source: "workersci",
          author_email: "person@example.com",
          versions: [{ version_id: "v1", percentage: 100 }],
        },
      ],
      docs: [
        {
          id: "wd-docs",
          created_on: at(90),
          source: "wrangler",
          author_email: "person@example.com",
          versions: [{ version_id: "v9", percentage: 100 }],
        },
      ],
    } as Record<string, any[]>,
    // As documented: a map keyed by version, with no version in the build.
    buildsByVersion: {
      v2: build("b2", commits.api2, "main", "success", "stopped", 31),
      v1: build("b1", commits.api1, "main", "success", "stopped", 301),
    } as Record<string, any>,
    workerBuilds: {
      "tag-api": [
        build("b3", commits.apiFailed, "main", "fail", "stopped", 5),
        build("b4", commits.apiFailed, "feature", "success", "stopped", 10),
        build("b2", commits.api2, "main", "success", "stopped", 31),
      ],
    } as Record<string, any[]>,
    // Pages of each log, as Cloudflare sends them: a cursor and a flag for
    // more on every page but the last.
    buildLogs: {
      b3: [
        { lines: [[at(6), "Installing dependencies"]] },
        { lines: [[at(5), "npm ERR! missing script: build"]] },
      ],
    } as Record<string, any[]>,
    /** While set, token checks wait for it, as a slow platform would. */
    verifyGate: undefined as Promise<void> | undefined,
    workerDomains: [
      {
        hostname: "api.example",
        service: "api",
        enabled: true,
        zone_name: "example",
      },
      {
        hostname: "docs.example",
        service: "docs",
        enabled: true,
        zone_name: "example",
      },
    ] as Record<string, any>[],
    subdomain: "acme",
    scriptSubdomain: { api: true, docs: false } as Record<string, boolean>,
  };
}
export type CloudflareState = ReturnType<typeof cloudflareState>;

export function cloudflareApi(state: CloudflareState) {
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const path = url.pathname.replace(/^\/client\/v4/, "");
    state.requests.push(path + url.search);
    const json = (status: number, result: unknown, extra: object = {}) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          status < 300
            ? { success: true, errors: [], messages: [], result, ...extra }
            : { success: false, errors: [result], messages: [] },
        ),
      );
    };
    if (req.headers.authorization !== `Bearer ${state.token}` || state.revoked)
      return json(401, { code: 10000, message: "Authentication error" });
    const refused = (area: "pages" | "workers" | "builds") =>
      state.refuse.has(area) &&
      (json(403, { code: 10000, message: "Authentication error" }), true);
    let m: RegExpMatchArray | null;
    if (path === "/user/tokens/verify")
      return void (state.verifyGate ?? Promise.resolve()).then(() =>
        json(200, { id: "tok", status: "active" }),
      );
    if (path === "/accounts") return json(200, state.accounts);
    if ((m = path.match(/^\/accounts\/([^/]+)\/(.*)$/))) {
      const rest = m[2];
      if (rest.startsWith("pages/") && refused("pages")) return;
      if (rest.startsWith("workers/") && refused("workers")) return;
      if (rest.startsWith("builds/") && refused("builds")) return;
      if (rest === "pages/projects") {
        const page = Number(url.searchParams.get("page") ?? 1);
        const per = Number(url.searchParams.get("per_page") ?? 10);
        return json(200, state.pages.slice((page - 1) * per, page * per), {
          result_info: {
            page,
            per_page: per,
            total_pages: Math.ceil(state.pages.length / per),
          },
        });
      }
      if ((m = rest.match(/^pages\/projects\/([^/]+)$/))) {
        const p = state.pages.find((p) => p.name === m![1]);
        return p
          ? json(200, p)
          : json(404, { code: 8000007, message: "Project not found" });
      }
      if ((m = rest.match(/^pages\/projects\/([^/]+)\/deployments$/))) {
        const env = url.searchParams.get("env");
        const per = Number(url.searchParams.get("per_page") ?? 25);
        return json(
          200,
          (state.pagesDeployments[m[1]] ?? [])
            .filter((d) => !env || d.environment === env)
            .sort((a, b) => b.created_on.localeCompare(a.created_on))
            .slice(0, per),
        );
      }
      if (
        (m = rest.match(/^pages\/projects\/([^/]+)\/deployments\/([^/]+)$/))
      ) {
        const d = (state.pagesDeployments[m[1]] ?? []).find(
          (d) => d.id === m![2],
        );
        return d
          ? json(200, d)
          : json(404, { code: 8000009, message: "Deployment not found" });
      }
      if ((m = rest.match(/^pages\/projects\/([^/]+)\/domains$/)))
        return json(200, state.pagesDomains[m[1]] ?? []);
      if (
        (m = rest.match(
          /^pages\/projects\/[^/]+\/deployments\/([^/]+)\/history\/logs$/,
        ))
      )
        return json(200, {
          total: (state.logs[m[1]] ?? []).length,
          includes_container_logs: false,
          data: state.logs[m[1]] ?? [],
        });
      if (rest === "workers/scripts") return json(200, state.scripts);
      if (rest === "workers/domains") {
        const service = url.searchParams.get("service");
        return json(
          200,
          state.workerDomains.filter((d) => !service || d.service === service),
        );
      }
      if (rest === "workers/subdomain")
        return json(200, { subdomain: state.subdomain });
      if ((m = rest.match(/^workers\/scripts\/([^/]+)\/subdomain$/)))
        return json(200, {
          enabled: !!state.scriptSubdomain[m[1]],
          previews_enabled: false,
        });
      if ((m = rest.match(/^workers\/scripts\/([^/]+)\/deployments$/)))
        return json(200, { deployments: state.workerDeployments[m[1]] ?? [] });
      if (rest === "builds/builds") {
        const ids = (url.searchParams.get("version_ids") ?? "").split(",");
        return json(200, {
          builds: Object.fromEntries(
            ids.flatMap((id) =>
              state.buildsByVersion[id]
                ? [[id, state.buildsByVersion[id]]]
                : [],
            ),
          ),
        });
      }
      if ((m = rest.match(/^builds\/workers\/([^/]+)\/builds$/))) {
        // Newest first, paged as Cloudflare does.
        const all = state.workerBuilds[m[1]] ?? [];
        const page = Number(url.searchParams.get("page") ?? 1);
        const per = Number(url.searchParams.get("per_page") ?? 25);
        return json(200, all.slice((page - 1) * per, page * per), {
          result_info: {
            page,
            per_page: per,
            total_count: all.length,
            total_pages: Math.ceil(all.length / per),
          },
        });
      }
      if ((m = rest.match(/^builds\/builds\/([^/]+)\/logs$/))) {
        const pages = state.buildLogs[m[1]] ?? [{ lines: [] }];
        const n = Number(url.searchParams.get("cursor")?.slice(5) ?? 0);
        const more = n + 1 < pages.length;
        return json(200, {
          lines: pages[n]?.lines ?? [],
          truncated: more,
          ...(more && { cursor: `page-${n + 1}` }),
          ...pages[n]?.answer,
        });
      }
    }
    json(404, { code: 7003, message: "No route for that URI" });
  });
  return server;
}
export const listen = (server: Server) =>
  new Promise<number>((done) =>
    server.listen(0, "127.0.0.1", () =>
      done((server.address() as { port: number }).port),
    ),
  );
export const close = (server: Server) =>
  new Promise((done) => {
    server.closeAllConnections();
    server.close(done);
  });
