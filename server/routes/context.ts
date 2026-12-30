import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Store } from "../store.ts";
import type { Domain } from "../domain.ts";
import type { AppEnv, Config } from "../auth.ts";
import type { Gateway } from "../gateway.ts";
import type { GitHubConnection } from "../github.ts";
import type { Actions } from "../actions.ts";
import type { createWorkspace } from "../workspace.ts";
import type { SubSessions } from "../sub-sessions.ts";
import type { Approvals } from "../approvals.ts";
import type { createPush } from "../push.ts";
import type { Previews } from "../preview-use.ts";
import type { QuotaResetUse } from "./quota-resets.ts";
import type { HarnessLoginState, Provider } from "../../shared/types.ts";

export type { AppEnv };
export type App = Hono<AppEnv>;
export type AppContext = Context<AppEnv>;

export interface LoginState {
  list(): HarnessLoginState[];
  changed(state: HarnessLoginState): HarnessLoginState;
  retry(): void;
  applyWorkerStatus(report: {
    id: string;
    logins?: HarnessLoginState[];
    loginSnapshot?: { sequence: number; version: number };
    activeLogins?: Provider[];
  }): void;
}

export interface AppDeps {
  store: Store;
  config: Config;
  domain: Domain;
  gateway: Gateway;
  github?: GitHubConnection;
  doorOpen: (port: number) => boolean;
  actions: Actions;
  workspace: ReturnType<typeof createWorkspace>;
  subSessions: SubSessions;
  approvals: Approvals;
  push: ReturnType<typeof createPush>;
  previews: Previews;
  logins: LoginState;
  quotaResets: QuotaResetUse;
}

export type RouteServices = Omit<AppDeps, "logins" | "quotaResets">;

// An attachment's limit as itself, the composer's; the JSON form keeps its
// own, on base64 text.
export const attachmentBytes = 4_000_000;

/** A request's media type, without parameters; they are case-insensitive. */
export const mediaType = (header?: string) =>
  (header ?? "").split(";")[0].trim().toLowerCase();

export const owner = (c: AppContext) => c.get("owner");

export const session = (deps: Pick<AppDeps, "domain">, c: AppContext) =>
  deps.domain.session(c.req.param("id") ?? "", owner(c));

export function page(c: Context) {
  const n = (name: string, fallback: number, max: number) =>
    z.coerce
      .number()
      .int()
      .min(0)
      .max(max)
      .parse(c.req.query(name) ?? fallback);
  return { limit: n("limit", 100, 500), offset: n("offset", 0, 1_000_000) };
}
