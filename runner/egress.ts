// Every request the runner makes to the outside world leaves through here. The
// address is checked when the connection opens, not only when the URL is
// read, so a name that later resolves somewhere private can't get through.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import type { TLSSocket } from "node:tls";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(address, prefix, "ipv6");
// The workbench's own services and the local Docker API, on any address.
const blockedPorts = new Set(["2375", "2376", "3000", "3002", "3080", "3081"]);

export const addressBlocked = (address: string) => {
  const family = isIP(address);
  if (!family) return true;
  return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
};
export class EgressRefused extends Error {}
export interface EgressOptions {
  /** Only for tests and local development: allows HTTP and private addresses. */
  allowPrivate?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  /** Same-origin redirects to follow. Off-origin ones are always refused. */
  redirects?: number;
  /** Keeps the last `maxBytes` of a longer response, rather than refusing it. */
  tail?: boolean;
  /**
   * Whether a GET may be handed to another origin it's redirected to: once,
   * and with no headers of the request, so no credential goes along.
   */
  handOff?: (to: URL) => boolean;
  /** Replaces DNS, for tests. */
  resolver?: typeof dnsLookup;
}
const userAgent = "ai-workspace-operations/1";
function refusal(url: URL, allowPrivate: boolean): string | undefined {
  if (url.username || url.password) return "addresses with credentials";
  if (allowPrivate) return;
  if (url.protocol !== "https:") return "anything but HTTPS";
  if (blockedPorts.has(url.port)) return `port ${url.port}`;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && addressBlocked(host)) return `the address ${host}`;
  if (host === "localhost" || host.endsWith(".localhost")) return host;
}
/** A DNS lookup that fails if any answer is an address the runner may not reach. */
const guardedLookup =
  (resolver: typeof dnsLookup = dnsLookup) =>
  (
    hostname: string,
    options: { all?: boolean } & Record<string, unknown>,
    callback: (
      err: NodeJS.ErrnoException | null,
      address?: string | LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    resolver(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error);
      const refused = addresses.find((a) => addressBlocked(a.address));
      if (refused)
        return callback(
          new EgressRefused(
            `${hostname} resolves to ${refused.address}, which the runner may not reach`,
          ),
        );
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
export type EgressResponse = Response & {
  /** When the server's TLS certificate expires, for HTTPS. */
  tlsExpiresAt?: string;
  /** Only its end was kept. */
  dropped?: boolean;
};
type Init = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};
function once(
  url: URL,
  init: Init,
  options: EgressOptions,
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  dropped: boolean;
  tlsExpiresAt?: string;
}> {
  const timeoutMs = options.timeoutMs ?? 10_000,
    maxBytes = options.maxBytes ?? 1024 * 1024;
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(
      url,
      {
        method: init.method ?? "GET",
        headers: {
          "User-Agent": userAgent,
          ...init.headers,
          ...(init.body !== undefined && {
            "Content-Length": String(Buffer.byteLength(init.body)),
          }),
        },
        agent: false,
        timeout: timeoutMs,
        ...(!options.allowPrivate && {
          lookup: guardedLookup(options.resolver) as never,
        }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let dropped = false;
        const socket = response.socket as TLSSocket;
        const validTo =
          url.protocol === "https:"
            ? socket.getPeerCertificate?.()?.valid_to
            : undefined;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes && !options.tail) {
            // Before destroying, or the end of a small response could win.
            reject(new Error(`The response is larger than ${maxBytes} bytes`));
            request.destroy();
            return;
          }
          chunks.push(chunk);
          while (size - chunks[0].length >= maxBytes) {
            size -= chunks.shift()!.length;
            dropped = true;
          }
        });
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).subarray(-maxBytes),
            dropped: dropped || size > maxBytes,
            ...(validTo && { tlsExpiresAt: new Date(validTo).toISOString() }),
          }),
        );
      },
    );
    // Covers the whole request, not only an idle socket.
    const deadline = setTimeout(
      () =>
        request.destroy(new Error(`No answer within ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
    request.on("close", () => clearTimeout(deadline));
    request.on("timeout", () =>
      request.destroy(new Error(`No answer within ${timeoutMs / 1000} s`)),
    );
    request.on("error", reject);
    request.end(init.body);
  });
}
const noBody = new Set([101, 204, 205, 304]);
/**
 * Like `fetch`, within the egress rules. Never sends cookies. A request with a
 * body is never redirected: a write goes exactly where it was meant to.
 */
export function guardedFetch(options: EgressOptions = {}) {
  return async function fetcher(
    address: string,
    init: Init = {},
  ): Promise<EgressResponse> {
    let url = new URL(address);
    let handedOff = false;
    for (let hop = 0; ; hop++) {
      const refused = refusal(url, !!options.allowPrivate);
      if (refused)
        throw new EgressRefused(`The runner may not reach ${refused}`);
      const answer = await once(url, init, options);
      const location = answer.headers.location;
      if (
        answer.status >= 300 &&
        answer.status < 400 &&
        typeof location === "string"
      ) {
        const next = new URL(location, url);
        if (
          next.origin !== url.origin &&
          !handedOff &&
          (init.method ?? "GET") === "GET" &&
          init.body === undefined &&
          options.handOff?.(next)
        ) {
          handedOff = true;
          url = next;
          init = {};
          continue;
        }
        if (next.origin !== url.origin)
          throw new EgressRefused(
            `Redirected off the origin, to ${next.origin}`,
          );
        if (hop < (options.redirects ?? 0) && init.body === undefined) {
          url = next;
          continue;
        }
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(answer.headers))
        if (typeof value === "string") headers.set(name, value);
      const response = new Response(
        noBody.has(answer.status) ? null : new Uint8Array(answer.body),
        { status: answer.status, headers },
      ) as EgressResponse;
      if (answer.tlsExpiresAt) response.tlsExpiresAt = answer.tlsExpiresAt;
      if (answer.dropped) response.dropped = true;
      return response;
    }
  };
}
