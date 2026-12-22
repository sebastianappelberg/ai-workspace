// A stand-in for GitHub's REST API: repositories with their commits, tags and
// releases, answering only a known token, as GitHub does. Tests reach it
// through the runner's `apiBases`, the RUNNER_API_GITHUB_REPOS stand-in.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

export const githubToken = "ghs_test-source-credential-0123456789";
export const sha = (seed: string) =>
  createHash("sha1").update(seed).digest("hex");
interface Ref {
  sha: string;
  type: "commit" | "tag";
}
export interface Release {
  id: number;
  tag_name: string;
  target_commitish: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
}
export interface FakeRepository {
  owner: string;
  name: string;
  commits: string[];
  /** refs/tags/{name}, as GitHub keeps them. */
  tags: Map<string, Ref>;
  /** Annotated tag objects, by their SHA. */
  tagObjects: Map<string, { tag: string; message: string; object: Ref }>;
  releases: Release[];
  /** Branches, by name, to their commit. */
  branches: Map<string, string>;
  defaultBranch: string;
  /** GitHub Actions, in GitHub's own shapes; runs newest first. */
  workflows: Record<string, unknown>[];
  runs: Record<string, unknown>[];
  /** By run id, and by job id. */
  jobs: Map<number, Record<string, unknown>[]>;
  /** Jobs of a run's earlier attempts, by `run/attempt`. */
  earlierJobs: Map<string, Record<string, unknown>[]>;
  annotations: Map<number, Record<string, unknown>[]>;
  logs: Map<number, string>;
}
export function githubState() {
  const repos = new Map<string, FakeRepository>();
  const state = {
    token: githubToken,
    repos,
    /** Every request: method, path and the headers the runner sent. */
    requests: [] as {
      method: string;
      path: string;
      headers: IncomingMessage["headers"];
      body?: unknown;
    }[],
    /**
     * Runs just before a write is stored, by its method and path: a test
     * makes the same tag meanwhile, as another client would.
     */
    /** Repositories the credential may not reach: GitHub answers 403. */
    forbidden: new Set<string>(),
    /** Repositories renamed or transferred: GitHub redirects to their id. */
    moved: new Set<string>(),
    before: undefined as ((method: string, path: string) => void) | undefined,
    /** Answers a request with this status instead, as a failing GitHub would. */
    failing: undefined as
      ((method: string, path: string) => number | undefined) | undefined,
    /** What it says then. */
    failureMessage: "Server Error",
    /** Paths the credential lacks a permission for: GitHub answers 403. */
    denied: undefined as ((path: string) => boolean) | undefined,
    /** Where a job's log is kept: another origin, as GitHub's store is. */
    logStore: "",
    /** The answer to the next write is lost after it's stored. */
    loseAnswer: undefined as
      ((method: string, path: string) => boolean) | undefined,
    repository(full: string, commits = ["one", "two", "three"].map(sha)) {
      const [owner, name] = full.split("/");
      const repo: FakeRepository = {
        owner,
        name,
        commits,
        tags: new Map(),
        tagObjects: new Map(),
        releases: [],
        branches: new Map([["main", commits.at(-1)!]]),
        defaultBranch: "main",
        workflows: [],
        runs: [],
        jobs: new Map(),
        earlierJobs: new Map(),
        annotations: new Map(),
        logs: new Map(),
      };
      repos.set(full.toLowerCase(), repo);
      return repo;
    },
  };
  return state;
}
export type GitHubState = ReturnType<typeof githubState>;

const json = (status: number, body: unknown) => ({ status, body });
export function githubApi(state: GitHubState): Server {
  let made = 0;
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://github.test");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : undefined;
    const method = req.method ?? "GET";
    state.requests.push({
      method,
      path: url.pathname + url.search,
      headers: req.headers,
      ...(body !== undefined && { body }),
    });
    const send = (
      answer: { status: number; body: unknown },
      type = "application/json",
    ) => {
      res.writeHead(answer.status, { "content-type": type });
      res.end(
        type === "application/json" ? JSON.stringify(answer.body) : answer.body,
      );
    };
    const failed = state.failing?.(method, url.pathname);
    if (failed) return send(json(failed, { message: state.failureMessage }));
    if (req.headers.authorization !== `Bearer ${state.token}`)
      return send(json(401, { message: "Bad credentials" }));
    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const repo = m && state.repos.get(`${m[1]}/${m[2]}`.toLowerCase());
    if (m && state.forbidden.has(`${m[1]}/${m[2]}`.toLowerCase()))
      return send(
        json(403, { message: "Resource not accessible by integration" }),
      );
    if (m && state.moved.has(`${m[1]}/${m[2]}`.toLowerCase())) {
      res.writeHead(method === "GET" ? 301 : 307, {
        "content-type": "application/json",
        location: `/repositories/4242${m[3] ?? ""}`,
      });
      return res.end(
        JSON.stringify({
          message: "Moved Permanently",
          url: `https://api.github.com/repositories/4242${m[3] ?? ""}`,
        }),
      );
    }
    if (!repo) return send(json(404, { message: "Not Found" }));
    const rest = decodeURIComponent(m[3] ?? "");
    const page = (list: unknown[]) => {
      const per = Number(url.searchParams.get("per_page") ?? 30);
      const n = Number(url.searchParams.get("page") ?? 1);
      return list.slice((n - 1) * per, n * per);
    };
    const peel = (ref: Ref): string =>
      ref.type === "commit"
        ? ref.sha
        : peel(repo.tagObjects.get(ref.sha)!.object);
    const write = (
      path: string,
      store: () => { status: number; body: unknown },
    ) => {
      state.before?.(method, path);
      const answer = store();
      if (answer.status < 300 && state.loseAnswer?.(method, path)) {
        state.loseAnswer = undefined;
        res.destroy();
        return;
      }
      send(answer);
    };
    if (method === "GET" && !rest)
      return send(
        json(200, {
          name: repo.name,
          full_name: `${repo.owner}/${repo.name}`,
          owner: { login: repo.owner },
          private: true,
          pushed_at: "2026-12-01T10:00:00Z",
          default_branch: repo.defaultBranch,
          // Never collected.
          permissions: { admin: true },
        }),
      );
    if (state.denied?.(rest))
      return send(
        json(403, { message: "Resource not accessible by integration" }),
      );
    let c: RegExpExecArray | null;
    if (method === "GET" && rest === "/actions/workflows")
      return send(
        json(200, {
          total_count: repo.workflows.length,
          workflows: page(repo.workflows),
        }),
      );
    if (
      method === "GET" &&
      (c = /^\/actions(?:\/workflows\/([^/]+))?\/runs$/.exec(rest))
    ) {
      const flow =
        c[1] &&
        repo.workflows.find(
          (w) => String(w.id) === c![1] || String(w.path).endsWith(`/${c![1]}`),
        );
      if (c[1] && !flow) return send(json(404, { message: "Not Found" }));
      const q = url.searchParams;
      const matching = repo.runs.filter(
        (r) =>
          (!flow || r.workflow_id === flow.id) &&
          (!q.has("branch") || r.head_branch === q.get("branch")) &&
          (!q.has("head_sha") || r.head_sha === q.get("head_sha")) &&
          (!q.has("status") ||
            r.status === q.get("status") ||
            r.conclusion === q.get("status")),
      );
      return send(
        json(200, {
          total_count: matching.length,
          workflow_runs: page(matching),
        }),
      );
    }
    if (method === "GET" && (c = /^\/actions\/runs\/(\d+)$/.exec(rest))) {
      const run = repo.runs.find((r) => r.id === Number(c![1]));
      return send(run ? json(200, run) : json(404, { message: "Not Found" }));
    }
    if (
      method === "GET" &&
      (c = /^\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/jobs$/.exec(rest))
    ) {
      // Without an attempt, whichever is the latest by now.
      const latest = repo.runs.find((r) => r.id === Number(c![1]))?.run_attempt;
      const jobs =
        (c[2] && Number(c[2]) !== latest
          ? repo.earlierJobs.get(`${c[1]}/${c[2]}`)
          : repo.jobs.get(Number(c[1]))) ?? [];
      return send(json(200, { total_count: jobs.length, jobs: page(jobs) }));
    }
    if (
      method === "GET" &&
      (c = /^\/check-runs\/(\d+)\/annotations$/.exec(rest))
    )
      return send(json(200, page(repo.annotations.get(Number(c[1])) ?? [])));
    if (method === "GET" && (c = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest))) {
      if (!repo.logs.has(Number(c[1])))
        return send(json(404, { message: "Not Found" }));
      res.writeHead(302, {
        location: `${state.logStore}/${repo.owner}/${repo.name}/${c[1]}?sig=signed-address`,
      });
      return res.end();
    }
    if (method === "GET" && (c = /^\/commits\/(.+)$/.exec(rest))) {
      const ref = c[1];
      const matching = repo.commits.filter((x) =>
        x.startsWith(ref.toLowerCase()),
      );
      // An abbreviation more than one commit starts with names none.
      const found =
        repo.branches.get(ref) ??
        (matching.length === 1 ? matching[0] : undefined);
      if (!found)
        return send(json(422, { message: `No commit found for SHA: ${ref}` }));
      if (req.headers.accept === "application/vnd.github.sha")
        return send({ status: 200, body: found }, "text/plain");
      return send(json(200, { sha: found }));
    }
    if (method === "GET" && rest === "/tags")
      return send(
        json(
          200,
          page(
            [...repo.tags.entries()].reverse().map(([name, ref]) => ({
              name,
              commit: { sha: peel(ref), url: "https://api.github.test/x" },
              zipball_url: "https://api.github.test/zip",
            })),
          ),
        ),
      );
    if (method === "GET" && (c = /^\/git\/ref\/tags\/(.+)$/.exec(rest))) {
      const ref = repo.tags.get(c[1]);
      if (!ref) return send(json(404, { message: "Not Found" }));
      return send(
        json(200, { ref: `refs/tags/${c[1]}`, object: { ...ref, url: "x" } }),
      );
    }
    if (method === "GET" && (c = /^\/git\/tags\/([0-9a-f]{40})$/.exec(rest))) {
      const object = repo.tagObjects.get(c[1]);
      if (!object) return send(json(404, { message: "Not Found" }));
      return send(
        json(200, { sha: c[1], tag: object.tag, object: object.object }),
      );
    }
    if (method === "POST" && rest === "/git/tags")
      return write(rest, () => {
        if (!repo.commits.includes(body.object))
          return json(422, { message: "Object does not exist" });
        const tagSha = sha(`tag-object-${++made}-${body.tag}`);
        repo.tagObjects.set(tagSha, {
          tag: body.tag,
          message: body.message,
          object: { sha: body.object, type: body.type },
        });
        return json(201, { sha: tagSha, tag: body.tag });
      });
    if (method === "POST" && rest === "/git/refs")
      return write(rest, () => {
        const name = String(body.ref).replace(/^refs\/tags\//, "");
        if (repo.tags.has(name))
          return json(422, { message: "Reference already exists" });
        const type = repo.tagObjects.has(body.sha) ? "tag" : "commit";
        if (type === "commit" && !repo.commits.includes(body.sha))
          return json(422, { message: "Object does not exist" });
        repo.tags.set(name, { sha: body.sha, type });
        return json(201, { ref: body.ref, object: { sha: body.sha, type } });
      });
    if (method === "GET" && rest === "/releases")
      return send(json(200, page([...repo.releases].reverse())));
    // Published releases only: GitHub doesn't find a draft by its tag.
    if (method === "GET" && (c = /^\/releases\/tags\/(.+)$/.exec(rest))) {
      const tag = c[1];
      const found = repo.releases.find((r) => !r.draft && r.tag_name === tag);
      if (!found) return send(json(404, { message: "Not Found" }));
      return send(json(200, found));
    }
    if (method === "POST" && rest === "/releases")
      return write(rest, () => {
        const tag = String(body.tag_name);
        if (repo.releases.some((r) => !r.draft && r.tag_name === tag))
          return json(422, {
            message: "Validation Failed",
            errors: [{ resource: "Release", code: "already_exists" }],
          });
        const target = String(body.target_commitish ?? repo.defaultBranch);
        const commit =
          repo.branches.get(target) ??
          repo.commits.find((x) => x === target.toLowerCase());
        if (!repo.tags.has(tag) && !commit)
          return json(422, { message: "Validation Failed" });
        // Publishing makes the tag at the target; a draft makes none.
        if (!body.draft && !repo.tags.has(tag))
          repo.tags.set(tag, { sha: commit!, type: "commit" });
        const id = repo.releases.reduce((n, r) => Math.max(n, r.id), 0) + 1;
        const release: Release = {
          id,
          tag_name: tag,
          target_commitish: target,
          name: body.name ?? null,
          body:
            [body.body, body.generate_release_notes && "## What's Changed"]
              .filter(Boolean)
              .join("\n\n") || null,
          draft: !!body.draft,
          prerelease: !!body.prerelease,
          published_at: body.draft ? null : "2026-12-14T00:00:00Z",
          html_url: body.draft
            ? `https://github.com/${repo.owner}/${repo.name}/releases/tag/untagged-${id}`
            : `https://github.com/${repo.owner}/${repo.name}/releases/tag/${tag}`,
        };
        repo.releases.push(release);
        return json(201, release);
      });
    send(json(404, { message: "Not Found" }));
  });
}
/** GitHub's store of job logs: another origin, which needs no credential. */
export function logStore(state: GitHubState) {
  const requests: { path: string; headers: IncomingMessage["headers"] }[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://logs.test").pathname;
    requests.push({ path, headers: req.headers });
    const [, owner, name, job] = path.split("/");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(state.repos.get(`${owner}/${name}`)?.logs.get(Number(job)) ?? "");
  });
  return { server, requests };
}
export async function listen(server: Server) {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as { port: number }).port;
}
export const close = (server: Server) =>
  new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });
