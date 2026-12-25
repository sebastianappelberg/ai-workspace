// What every token platform has in common: an API reached with one token,
// and the platform profile's operations over it. Each platform is one
// integration (integrations/<id>/adapter.ts) behind this small interface: how
// to list what a token can see, and how to collect one resource's deployments
// and build logs. The runner adds the token to each request and keeps it:
// nothing here ever holds it, and the runner scrubs it from every answer.
import { redact } from "../../contract/redact.ts";
import type {
  JobOutput,
  PlatformResourceReport,
  ResourceAddress,
} from "../../contract/runner-protocol.ts";
import type {
  Deployment,
  PlatformArea,
  PlatformDomain,
} from "../../contract/platforms.ts";
import type {
  Adapter,
  AdapterContext,
  Api,
} from "../../contract/integration.ts";

export class PlatformError extends Error {
  readonly outcome: "unauthorized" | "unreachable" | "invalid" | "not_found";
  /** Refused for one area only, such as builds; the rest still works. */
  readonly area?: PlatformArea;
  constructor(
    outcome: "unauthorized" | "unreachable" | "invalid" | "not_found",
    message: string,
    area?: PlatformArea,
  ) {
    super(message);
    this.outcome = outcome;
    this.area = area;
  }
}
export interface PlatformApi {
  /** A GET to the platform's API, answering its parsed body. */
  get(path: string, query?: Record<string, string>): Promise<unknown>;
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
/** A platform signed into with a token. */
export interface Platform {
  /** Its name, as the owner knows it. */
  name: string;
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
/** A platform's API, through the runner's handle, which adds the token. */
export function platformApi(platform: Platform, api: Api): PlatformApi {
  return {
    async get(path, query) {
      const search = new URLSearchParams(query ?? {}).toString();
      let response: Response;
      let text: string;
      try {
        response = await api.fetch(
          `${path}${search ? `?${search}` : ""}`,
          { headers: { Accept: "application/json" } },
          { maxBytes: 5 * 1024 * 1024 },
        );
        text = await response.text();
      } catch (error) {
        throw new PlatformError(
          "unreachable",
          redact(String((error as Error)?.message ?? error)).slice(0, 500),
        );
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        /* Non-JSON error bodies are handled via HTTP status below. */
      }
      const errors =
        body && typeof body === "object" && "errors" in body
          ? (body as { errors?: unknown }).errors
          : undefined;
      const firstError =
        Array.isArray(errors) && errors[0] && typeof errors[0] === "object"
          ? (errors[0] as { message?: unknown }).message
          : undefined;
      const said =
        typeof firstError === "string"
          ? `: ${redact(firstError).slice(0, 300)}`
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
const platformFailure = (error: unknown) => {
  if (error instanceof PlatformError)
    return { outcome: error.outcome, message: clip(error.message, 2000) };
  return { outcome: "unreachable" as const, message: clip(error, 2000) };
};
const missingToken = {
  outcome: "credential_missing" as const,
  message: "The runner doesn't have this connection's token.",
};
/**
 * A token platform as an adapter. Storing and forgetting its token is the
 * runner's (`connect`, `disconnect`); `verify` is how it checks one first.
 */
export function tokenAdapter(id: string, platform: Platform): Adapter {
  const apiOf = (ctx: AdapterContext) => platformApi(platform, ctx.api);
  return {
    id,
    verify: (ctx) => platform.verify(apiOf(ctx)),
    run: {
      async resources(input, ctx): Promise<JobOutput<"resources">> {
        const none = {
          accounts: [],
          proven: [],
          missing: [],
          resources: [],
          complete: [],
        };
        // The runner stamps the version of the token it used.
        const credentialVersion = input.credentialVersion ?? 0;
        if (!ctx.api.hasCredential)
          return { credentialVersion, ...missingToken, ...none };
        try {
          const found = await platform.resources(apiOf(ctx));
          return { credentialVersion, outcome: "ok", ...found };
        } catch (error) {
          return { credentialVersion, ...platformFailure(error), ...none };
        }
      },
      async deployments(input, ctx) {
        if (!ctx.api.hasCredential) return missingToken;
        try {
          const collected = await platform.collect(apiOf(ctx), input);
          return {
            outcome: "ok" as const,
            deployments: collected.deployments,
            ...(collected.live && { live: collected.live }),
            ...(collected.domains && { domains: collected.domains }),
            ...(collected.missing.length && { missing: collected.missing }),
          };
        } catch (error) {
          return platformFailure(error);
        }
      },
      async "build-log"(input, ctx) {
        if (!ctx.api.hasCredential)
          return { deploymentId: input.deploymentId, ...missingToken };
        try {
          const log = await platform.buildLog(
            apiOf(ctx),
            input,
            input.deploymentId,
            input.build,
          );
          return {
            deploymentId: input.deploymentId,
            outcome: "ok" as const,
            lines: log.lines,
            ...(log.truncated && { truncated: true }),
            ...(log.incomplete && { incomplete: true }),
          };
        } catch (error) {
          return {
            deploymentId: input.deploymentId,
            ...platformFailure(error),
          };
        }
      },
    },
  };
}
