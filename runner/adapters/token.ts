// What every token platform has in common: an API reached with one token
// through the egress guard, and the operations that store, check and use that
// token. Each platform is one adapter file (cloudflare.ts) behind this small
// interface: how to sign a request, how to list what a token can see, and how
// to collect one resource's deployments and build logs.
import { redact } from "../../contract/redact.ts";
import { openSecret } from "../../contract/seal.ts";
import type {
  JobInputs,
  JobOutput,
  PlatformResourceReport,
  ResourceAddress,
} from "../../contract/runner-protocol.ts";
import type {
  Deployment,
  PlatformArea,
  PlatformDomain,
} from "../../contract/platforms.ts";
import { guardedFetch, type EgressOptions } from "../egress.ts";
import type { Vault } from "../vault.ts";
import type { Adapter, Context } from "./adapter.ts";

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
/** A platform signed into with a token, such as Cloudflare. */
export interface Platform {
  id: string;
  /** Its name, as the owner knows it. */
  name: string;
  auth: "token";
  /** Its API's address; only a test may point it elsewhere. */
  apiBase: string;
  /** Headers that authenticate a request with the token. */
  authorize(token: string): Record<string, string>;
  /** The area of the API a path is in, to say what a refused token can't read. */
  areaOf(path: string): PlatformArea | undefined;
  /** Raises `unauthorized` when the platform no longer accepts the token. */
  verify(api: PlatformApi): Promise<{ id: string; name: string }[]>;
  /** Everything the token can see. */
  resources(api: PlatformApi): Promise<Discovery>;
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
          `${platform.name} no longer accepts the token${said}`,
        );
      if (response.status === 403) {
        const area = platform.areaOf(path);
        // Refused everywhere means the token is no good at all.
        if (!area)
          throw new PlatformError(
            "unauthorized",
            `${platform.name} refused the token${said}`,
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
          `Not found on ${platform.name}${said}`,
        );
      if (response.status >= 400 || body === undefined)
        throw new PlatformError(
          "unreachable",
          `${platform.name} answered HTTP ${response.status}${said}`,
        );
      return body;
    },
  };
}

const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);
/** The token's own value never goes back, even if a platform echoed it. */
function scrubbed<T>(report: T, token?: string): T {
  if (!token || token.length < 8) return report;
  const text = JSON.stringify(report);
  return text.includes(token)
    ? JSON.parse(text.split(token).join("[redacted]"))
    : report;
}
const platformFailure = (error: unknown) => {
  if (error instanceof PlatformError)
    return { outcome: error.outcome, message: clip(error.message, 2000) };
  return { outcome: "unreachable" as const, message: clip(error, 2000) };
};
const missingToken = {
  outcome: "credential_missing" as const,
  message: "The runner doesn't have this connection's token.",
};
/** Each vault's token changes still running, by connection. */
const credentialQueues = new WeakMap<Vault, Map<string, Promise<unknown>>>();
/** One connection's token changes run one after another, in arrival order. */
function inTurn<T>(
  vault: Vault,
  connectionId: string,
  change: () => Promise<T>,
) {
  let queues = credentialQueues.get(vault);
  if (!queues) credentialQueues.set(vault, (queues = new Map()));
  const before = queues.get(connectionId) ?? Promise.resolve();
  const run = before.then(change);
  const settled = run.catch(() => {});
  queues.set(connectionId, settled);
  settled.then(() => {
    if (queues.get(connectionId) === settled) queues.delete(connectionId);
  });
  return run;
}
/**
 * A token platform as an adapter: `connect` stores a sealed token once the
 * platform accepts it, `disconnect` forgets it, and the rest use it.
 */
export function tokenAdapter(platform: Platform, apiBase?: string): Adapter {
  const apiWith = (token: string, ctx: Context) =>
    platformApi(
      platform,
      token,
      ctx.egress,
      ctx.egress.allowPrivate ? apiBase : undefined,
    );
  async function connect(
    input: JobInputs["connect"],
    ctx: Context,
  ): Promise<JobOutput<"connect">> {
    const connectionId = ctx.credential ?? "";
    if (!input.sealed) return { ok: false, error: "No token was sent." };
    let token: string;
    try {
      token = (
        await openSecret(
          (await ctx.vault.intake()).privateJwk,
          input.sealed,
          input.requestId,
          platform.id,
        )
      ).trim();
    } catch {
      return {
        ok: false,
        error:
          "The runner couldn't open the token: it was sealed for another request or changed on the way. Paste it again.",
      };
    }
    if (!/^[!-~]{8,1000}$/.test(token))
      return { ok: false, error: "That doesn't look like a token." };
    try {
      const accounts = await platform.verify(apiWith(token, ctx));
      const kept = ctx.vault.storeCredential(connectionId, {
        platform: platform.id,
        token,
        version: input.credentialVersion,
        storedAt: new Date().toISOString(),
      });
      if (!kept)
        return {
          ok: false,
          error:
            "A newer token or a disconnect came first, so this one wasn't kept.",
        };
      return { ok: true, accounts };
    } catch (error) {
      const failure = scrubbed(platformFailure(error), token);
      return {
        ok: false,
        error:
          failure.outcome === "unauthorized"
            ? `The platform didn't accept this token: ${failure.message}`
            : failure.message,
      };
    }
  }
  return {
    id: platform.id,
    auth: "token",
    // Storing its token, and collecting what it can see, as before grants.
    builtIn: ["connect", "disconnect", "resources", "deployments", "build-log"],
    run: {
      connect: (input, ctx) =>
        inTurn(ctx.vault, ctx.credential ?? "", () => connect(input, ctx)),
      disconnect: (_input, ctx) =>
        inTurn(ctx.vault, ctx.credential ?? "", async () => {
          ctx.vault.forgetCredential(ctx.credential ?? "");
          return { ok: true };
        }),
      async resources(input, ctx) {
        const stored = ctx.credential
          ? ctx.vault.credential(ctx.credential)
          : undefined;
        const none = {
          accounts: [],
          proven: [],
          missing: [],
          resources: [],
          complete: [],
        };
        // Nothing kept: about the token the application asked about, so it
        // isn't taken for a report on one since replaced.
        if (!stored)
          return {
            credentialVersion: input.credentialVersion ?? 0,
            ...missingToken,
            ...none,
          };
        try {
          const found = await platform.resources(apiWith(stored.token, ctx));
          return scrubbed(
            { credentialVersion: stored.version, outcome: "ok", ...found },
            stored.token,
          );
        } catch (error) {
          return {
            credentialVersion: stored.version,
            ...scrubbed(platformFailure(error), stored.token),
            ...none,
          };
        }
      },
      async deployments(input, ctx) {
        const stored = ctx.credential
          ? ctx.vault.credential(ctx.credential)
          : undefined;
        if (!stored) return missingToken;
        try {
          const collected = await platform.collect(
            apiWith(stored.token, ctx),
            input,
          );
          return scrubbed(
            {
              outcome: "ok" as const,
              deployments: collected.deployments,
              ...(collected.live && { live: collected.live }),
              ...(collected.domains && { domains: collected.domains }),
              ...(collected.missing.length && { missing: collected.missing }),
            },
            stored.token,
          );
        } catch (error) {
          return scrubbed(platformFailure(error), stored.token);
        }
      },
      async "build-log"(input, ctx) {
        const stored = ctx.credential
          ? ctx.vault.credential(ctx.credential)
          : undefined;
        if (!stored)
          return { deploymentId: input.deploymentId, ...missingToken };
        try {
          const log = await platform.buildLog(
            apiWith(stored.token, ctx),
            input,
            input.deploymentId,
            input.build,
          );
          return scrubbed(
            {
              deploymentId: input.deploymentId,
              outcome: "ok" as const,
              lines: log.lines,
              ...(log.truncated && { truncated: true }),
              ...(log.incomplete && { incomplete: true }),
            },
            stored.token,
          );
        } catch (error) {
          return {
            deploymentId: input.deploymentId,
            ...scrubbed(platformFailure(error), stored.token),
          };
        }
      },
    },
  };
}
