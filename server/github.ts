import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Store, entity } from "./store.ts";
import type {
  GitHubConnectionState,
  GitHubRepository,
} from "../shared/types.ts";

export type GitHubRunner = (
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  onOutput?: (chunk: string) => void,
) => Promise<string>;
const runGitHub: GitHubRunner = (args, env, signal, onOutput) =>
  new Promise((done, reject) => {
    const child = spawn("gh", args, {
      env,
      signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (data) => {
      output = (output + data).slice(-100_000);
      onOutput?.(String(data));
    });
    child.stderr.on("data", (data) => onOutput?.(String(data)));
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? done(output.trim())
        : reject(new Error("GitHub CLI authorization failed")),
    );
  });

const REPOSITORY_PAGES = 10;
/** OAuth scopes delivery needs beyond the GitHub CLI's defaults. */
const REQUIRED_SCOPES = ["workflow"];

// The required scopes an `X-OAuth-Scopes` header lacks; undefined when GitHub
// did not report scopes (a token type without them), so nothing is assumed.
export function missingScopes(header: string | null): string[] | undefined {
  if (header === null) return undefined;
  const granted = header.split(",").map((s) => s.trim());
  return REQUIRED_SCOPES.filter((s) => !granted.includes(s));
}
const REPOSITORY_STALE_MS = 5 * 60_000;

// The page number of a GitHub `Link` header's rel="last" URL, wherever the
// page parameter sits among the others.
export function lastPage(link: string | null): number | undefined {
  // URLs may hold unencoded commas, so links are split at their brackets.
  for (const [, url, params] of (link || "").matchAll(/<([^>]*)>([^<]*)/g)) {
    const rel = /;\s*rel="([^"]*)"/.exec(params)?.[1];
    if (!rel?.split(/\s+/).includes("last")) continue;
    try {
      const page = Number(new URL(url).searchParams.get("page"));
      return Number.isSafeInteger(page) && page > 0 ? page : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function githubEnvironment(directory: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: directory,
    GH_CONFIG_DIR: directory,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GH_HOST: "github.com",
    GH_BROWSER: "/usr/bin/true",
    BROWSER: "/usr/bin/true",
    NO_COLOR: "1",
    LANG: "C.UTF-8",
  };
}

export interface GitHubConnection {
  status(): GitHubConnectionState;
  connect(): GitHubConnectionState;
  disconnect(): Promise<void>;
  token(): Promise<string | undefined>;
  repositories(): Promise<GitHubRepository[]>;
  /** Loads the repository list ahead of the owner opening a picker. */
  warm(): void;
  /** Invalidate after trusted repository creation so pickers see the new repo. */
  refreshRepositories(): void;
  stop(): Promise<void>;
}

/** The record the connection's state is kept in: its changes are its own. */
export const statusKey = "github:status";
export function createGitHubConnection(
  store: Store,
  dataDir: string,
  runner = runGitHub,
  fetcher = fetch,
): GitHubConnection {
  const root = resolve(dataDir, "github");
  let active:
    | { id: string; controller: AbortController; finished?: Promise<void> }
    | undefined;
  const save = (value: GitHubConnectionState) => {
    store.transaction(() => {
      store.put("meta", {
        ...entity(statusKey),
        value: JSON.stringify(value),
      });
      store.event("github.connection.updated", value);
    });
  };
  const storedId = () => {
    const value = store.get("meta", "github:credential")?.value;
    return value && /^[a-f0-9-]{36}$/.test(value) ? value : undefined;
  };
  // Records which required scopes the saved credential lacks, so the settings
  // ask for a reconnect while the connection keeps working for everything else.
  const noteScopes = (id: string, header: string | null) => {
    const missing = missingScopes(header);
    const current = status();
    if (!missing || storedId() !== id || current.status !== "connected") return;
    if ((current.missingScopes || []).join() === missing.join()) return;
    const { missingScopes: _, ...rest } = current;
    save(missing.length ? { ...rest, missingScopes: missing } : rest);
  };
  const status = (): GitHubConnectionState => {
    const record = store.get("meta", statusKey);
    const value: GitHubConnectionState = record
      ? JSON.parse(record.value)
      : { status: "disconnected" };
    if (
      ["connecting", "awaiting_authorization", "verifying"].includes(
        value.status,
      ) &&
      !active
    )
      return {
        status: "error",
        message:
          "GitHub connection was interrupted. Connect again to request a new code.",
      };
    return value;
  };
  const token = async () => {
    const id = storedId();
    if (!id) return undefined;
    try {
      return await runner(
        ["auth", "token", "--hostname", "github.com"],
        githubEnvironment(resolve(root, id)),
        AbortSignal.timeout(10_000),
      );
    } catch {
      throw new Error(
        "Saved GitHub access is unavailable. Disconnect and reconnect GitHub in the workspace.",
      );
    }
  };
  // The account's repositories, most recently pushed first, for adding
  // projects. Kept in memory per credential: a stale list is answered at once
  // and refreshed in the background, announced with an event.
  let listing:
    | {
        id: string;
        value?: GitHubRepository[];
        at?: number;
        pending?: Promise<GitHubRepository[]>;
      }
    | undefined;
  const page = async (secret: string, n: number, id?: string) => {
    const response = await fetcher(
      `https://api.github.com/user/repos?sort=pushed&per_page=100&page=${n}&affiliation=owner,collaborator,organization_member`,
      {
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: "application/vnd.github+json",
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok)
      throw new Error(
        `GitHub did not list repositories (HTTP ${response.status}).`,
      );
    if (id) noteScopes(id, response.headers.get("x-oauth-scopes"));
    const last = lastPage(response.headers.get("link"));
    const batch = (await response.json()) as {
      full_name?: string;
      html_url?: string;
      private?: boolean;
      description?: string | null;
      pushed_at?: string | null;
    }[];
    return {
      last: last ?? n,
      repositories: batch.flatMap((r): GitHubRepository[] =>
        r.full_name &&
        /^[\w.-]+\/[\w.-]+$/.test(r.full_name) &&
        r.html_url === `https://github.com/${r.full_name}`
          ? [
              {
                name: r.full_name,
                remote: r.html_url,
                private: !!r.private,
                description: r.description || undefined,
                pushedAt: r.pushed_at || undefined,
              },
            ]
          : [],
      ),
    };
  };
  // The first page tells how many follow; those are fetched together.
  const load = async (id: string) => {
    const secret = await token();
    if (!secret)
      throw new Error("Connect GitHub in Settings to list your repositories.");
    // Connections made before `workflow` was requested learn of it here.
    const first = await page(secret, 1, id);
    const rest = await Promise.all(
      Array.from(
        { length: Math.min(first.last, REPOSITORY_PAGES) - 1 },
        (_, i) => page(secret, i + 2),
      ),
    );
    return [first, ...rest].flatMap((p) => p.repositories);
  };
  const refresh = () => {
    const id = storedId();
    if (!id)
      return Promise.reject(
        new Error("Connect GitHub in Settings to list your repositories."),
      );
    if (listing?.id !== id) listing = { id };
    const entry = listing;
    entry.pending ??= load(id)
      .then((value) => {
        if (listing === entry) {
          entry.value = value;
          entry.at = Date.now();
          store.event("github.repositories.updated", { count: value.length });
        }
        return value;
      })
      .finally(() => {
        entry.pending = undefined;
      });
    return entry.pending;
  };
  const repositories = async (): Promise<GitHubRepository[]> => {
    const entry = listing?.id === storedId() ? listing : undefined;
    if (!entry?.value) return refresh();
    if (Date.now() - entry.at! > REPOSITORY_STALE_MS)
      refresh().catch(() => undefined);
    return entry.value;
  };
  const warm = () => {
    if (storedId()) refresh().catch(() => undefined);
  };
  return {
    // When the cached list last changed, so an open picker reloads it.
    status() {
      const value = status();
      return value.status === "connected" &&
        listing?.at &&
        listing.id === storedId()
        ? { ...value, repositoriesAt: new Date(listing.at).toISOString() }
        : value;
    },
    token,
    repositories,
    warm,
    refreshRepositories() {
      listing = undefined;
      warm();
    },
    connect() {
      if (active || status().status === "connected") return status();
      const task = {
        id: randomUUID(),
        controller: new AbortController(),
        finished: undefined as Promise<void> | undefined,
      };
      active = task;
      const directory = resolve(root, task.id);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      save({ status: "connecting" });
      const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      const timeout = setTimeout(() => task.controller.abort(), 15 * 60_000);
      let buffer = "";
      task.finished = (async () => {
        try {
          await runner(
            [
              "auth",
              "login",
              "--hostname",
              "github.com",
              "--git-protocol",
              "https",
              "--web",
              "--skip-ssh-key",
              "--insecure-storage",
              // Pushing files under .github/workflows/ needs `workflow`; gh
              // adds it to its default scopes.
              "--scopes",
              "workflow",
            ],
            githubEnvironment(directory),
            task.controller.signal,
            (chunk) => {
              buffer = (buffer + chunk).slice(-4000);
              const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(buffer)?.[0];
              if (code && active === task && status().userCode !== code)
                save({
                  status: "awaiting_authorization",
                  userCode: code,
                  expiresAt,
                });
            },
          );
          if (active !== task || task.controller.signal.aborted) return;
          save({ status: "verifying" });
          const secret = await runner(
            ["auth", "token", "--hostname", "github.com"],
            githubEnvironment(directory),
            task.controller.signal,
          );
          const response = await fetcher("https://api.github.com/user", {
            headers: {
              Authorization: `Bearer ${secret}`,
              Accept: "application/vnd.github+json",
            },
            signal: AbortSignal.any([
              task.controller.signal,
              AbortSignal.timeout(15_000),
            ]),
          });
          const profile = (await response.json()) as { login?: string };
          if (!response.ok || !profile.login || !/^[\w-]+$/.test(profile.login))
            throw new Error("Could not confirm GitHub account");
          if (active !== task || task.controller.signal.aborted) return;
          store.transaction(() => {
            store.put("meta", {
              ...entity("github:credential"),
              value: task.id,
            });
            const missing = missingScopes(
              response.headers.get("x-oauth-scopes"),
            );
            save({
              status: "connected",
              login: profile.login,
              ...(missing?.length ? { missingScopes: missing } : {}),
            });
          });
          warm();
        } catch (error) {
          if (active === task)
            save({
              status: "error",
              message:
                (error as NodeJS.ErrnoException).code === "ENOENT"
                  ? "Install GitHub CLI (gh) on the workspace host, then connect again."
                  : task.controller.signal.aborted
                    ? "GitHub authorization expired or was cancelled. Connect again for a new code."
                    : "GitHub authorization did not complete. Connect again and approve access on GitHub.",
            });
        } finally {
          clearTimeout(timeout);
          if (storedId() !== task.id)
            rmSync(directory, { recursive: true, force: true });
          if (active === task) active = undefined;
        }
      })();
      return status();
    },
    async disconnect() {
      const pending = active;
      pending?.controller.abort();
      await pending?.finished;
      const id = storedId();
      store.remove("meta", "github:credential");
      listing = undefined;
      if (id) rmSync(resolve(root, id), { recursive: true, force: true });
      save({ status: "disconnected" });
    },
    async stop() {
      const task = active;
      task?.controller.abort();
      await task?.finished;
    },
  };
}
