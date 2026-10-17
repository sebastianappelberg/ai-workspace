// One lease for every kind of work the worker claims: turns, environment
// operations and delivery publication. The worker renews it while it works and
// presents its token with every write, so a stopped or replaced worker can
// neither keep the work forever nor change it after someone else took over.
import { randomBytes } from "node:crypto";
import { ensure } from "./domain-error.ts";

export interface Leased {
  leaseToken?: string;
  leaseExpiresAt?: string;
}
/** How long a lease lasts without renewal; workers renew well within it. */
export const leaseMs = 90_000;
export const grantLease = (ms = leaseMs): Required<Leased> => ({
  leaseToken: randomBytes(32).toString("hex"),
  leaseExpiresAt: new Date(Date.now() + ms).toISOString(),
});
export const renewLease = (ms = leaseMs) => ({
  leaseExpiresAt: new Date(Date.now() + ms).toISOString(),
});
export const releasedLease = {
  leaseToken: undefined,
  leaseExpiresAt: undefined,
} as const;
export const leaseHeld = (record: Leased, token?: string) =>
  !!record.leaseToken &&
  record.leaseToken === token &&
  Date.parse(record.leaseExpiresAt || "") > Date.now();
export const leaseExpired = (record: Leased) =>
  !!record.leaseToken &&
  !(Date.parse(record.leaseExpiresAt || "") > Date.now());
/** Refuses a write from a worker that no longer holds the lease. */
export function requireLease(
  record: Leased,
  token: string | undefined,
  what: string,
) {
  ensure(leaseHeld(record, token), `${what} lease is no longer valid`, 409);
}
