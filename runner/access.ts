// The owner's access grants, as the runner checks them. A grant is a
// long-lived passkey signature over what work may use on one connection.
// The runner checks the signature on every job that runs under one, after
// any narrowing or revocation it was told about, which it keeps here: told
// once, it applies them even if a changed application presents the grant
// as it was first signed. Being told only ever takes access away.
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  accessCovers,
  accessMaxMs,
  accessStatement,
  normalScope,
  scopeMeet,
  type AccessAsk,
  type AccessScope,
} from "../contract/access.ts";
import type { AccessInput, JobAccess } from "../contract/runner-protocol.ts";
import { PasskeyRefused, type Passkeys } from "./passkeys.ts";

/** A signature's clock may run a little ahead of the runner's. */
const clockSlackMs = 60_000;
const hashOf = (statement: string) =>
  createHash("sha256").update(statement).digest("base64url");
interface Entry {
  /** The statement first seen for this grant: no other is accepted. */
  statement?: string;
  expiresAt: string;
  /** What a narrowing left, met with what's signed. */
  limit?: AccessScope;
  revoked?: boolean;
}

export function createAccess(directory: string, passkeys: Passkeys) {
  const folder = resolve(directory, "passkeys");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = resolve(folder, "access.json");
  const read = (): Record<string, Entry> => {
    const all: Record<string, Entry> = existsSync(file)
      ? JSON.parse(readFileSync(file, "utf8"))
      : {};
    // Past its expiry a grant can't run anyway.
    const at = Date.now();
    for (const [id, entry] of Object.entries(all))
      if (Date.parse(entry.expiresAt) + clockSlackMs < at) delete all[id];
    return all;
  };
  const write = (all: Record<string, Entry>) => {
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temporary, JSON.stringify(all), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  };
  function unexpired(expiresAt: string) {
    const at = Date.parse(expiresAt);
    if (!Number.isFinite(at) || at <= Date.now())
      throw new PasskeyRefused("This access has expired. Renew it.");
    if (at > Date.now() + accessMaxMs + clockSlackMs)
      throw new PasskeyRefused("This access claims to last more than a year");
  }
  /**
   * The signed grant, checked: unexpired, signed by an enrolled passkey,
   * the one statement known for its id, and not revoked. Answers what it
   * covers now.
   */
  function signed(a: Omit<JobAccess, "resourceId" | "for">): AccessScope {
    unexpired(a.expiresAt);
    const statement = accessStatement({
      accessId: a.id,
      connectionId: a.connectionId,
      credential: a.credential,
      scope: a.scope,
      expiresAt: a.expiresAt,
    });
    const all = read();
    const entry = all[a.id];
    const hash = hashOf(statement);
    if (entry?.statement && entry.statement !== hash)
      throw new PasskeyRefused("This access was signed for something else");
    if (entry?.revoked) throw new PasskeyRefused("This access was revoked");
    passkeys.verify(statement, a.assertion);
    if (!entry?.statement) {
      all[a.id] = { ...entry, statement: hash, expiresAt: a.expiresAt };
      write(all);
    }
    const scope = normalScope(a.scope);
    return entry?.limit ? scopeMeet(scope, entry.limit) : scope;
  }
  return {
    /** A new grant: its signature checked once, before anything runs under it. */
    record(input: AccessInput) {
      if (!input.grant) throw new PasskeyRefused("No grant was sent");
      signed({ id: input.accessId, ...input.grant });
    },
    /**
     * What the application says is left of a grant, or that it's revoked.
     * Met with whatever it was told before, so it can only take away.
     */
    narrow(input: AccessInput) {
      const all = read();
      const entry: Entry = all[input.accessId] ?? {
        expiresAt: input.expiresAt,
      };
      if (input.revoked) entry.revoked = true;
      else if (input.scope)
        entry.limit = entry.limit
          ? scopeMeet(entry.limit, input.scope)
          : normalScope(input.scope);
      else throw new PasskeyRefused("Nothing to narrow was sent");
      // Kept as long as the grant could still be presented.
      if (Date.parse(input.expiresAt) > Date.parse(entry.expiresAt))
        entry.expiresAt = input.expiresAt;
      all[input.accessId] = entry;
      write(all);
    },
    /**
     * Whether a job's grant covers what it asks: the connection's credential
     * as signed, and the resource, operations and work inside what's left.
     * Throws PasskeyRefused when it doesn't.
     */
    check(a: JobAccess, ask: Omit<AccessAsk, "principal">, credential = "") {
      if (credential !== a.credential)
        throw new PasskeyRefused(
          "This access was signed for another connection's credential",
        );
      if (ask.resourceId !== a.resourceId)
        throw new PasskeyRefused("The job names another resource");
      const covered = accessCovers(signed(a), { ...ask, principal: a.for });
      if (covered !== true) throw new PasskeyRefused(covered);
    },
  };
}
export type Access = ReturnType<typeof createAccess>;
