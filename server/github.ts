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
export const runGitHub: GitHubRunner = (args, env, signal, onOutput) =>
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

const REPOSITORY_PAGES = 5;

export function githubEnvironment(directory: string): NodeJS.ProcessEnv {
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
  stop(): Promise<void>;
}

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
        ...entity("github:status"),
        value: JSON.stringify(value),
      });
      store.event("github.connection.updated", value);
    });
  };
  const storedId = () => {
    const value = store.get("meta", "github:credential")?.value;
    return value && /^[a-f0-9-]{36}$/.test(value) ? value : undefined;
  };
  const status = (): GitHubConnectionState => {
    const record = store.get("meta", "github:status");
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
  // The account's repositories, most recently pushed first, for adding projects.
  const repositories = async (): Promise<GitHubRepository[]> => {
    const secret = await token();
    if (!secret)
      throw new Error("Connect GitHub in Settings to list your repositories.");
    const found: GitHubRepository[] = [];
    for (let page = 1; page <= REPOSITORY_PAGES; page++) {
      const response = await fetcher(
        `https://api.github.com/user/repos?sort=pushed&per_page=100&page=${page}&affiliation=owner,collaborator,organization_member`,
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
      const batch = (await response.json()) as {
        full_name?: string;
        html_url?: string;
        private?: boolean;
        description?: string | null;
        pushed_at?: string | null;
      }[];
      for (const r of batch)
        if (
          r.full_name &&
          /^[\w.-]+\/[\w.-]+$/.test(r.full_name) &&
          r.html_url === `https://github.com/${r.full_name}`
        )
          found.push({
            name: r.full_name,
            remote: r.html_url,
            private: !!r.private,
            description: r.description || undefined,
            pushedAt: r.pushed_at || undefined,
          });
      if (batch.length < 100) break;
    }
    return found;
  };
  return {
    status,
    token,
    repositories,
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
            save({ status: "connected", login: profile.login });
          });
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
