// What only the runner holds: one directory, mode 0700, so moving the runner
// is a copy. Keys are created here and only their public half ever leaves.
// Platform tokens arrive sealed to the intake key and are kept here alone.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { generateKey, type ContractKey } from "../docs/operations/check.mjs";
import { createIntakeKey, type IntakeKey } from "../contract/seal.ts";

/** A platform token, and which of the application's connections it belongs to. */
export interface StoredCredential {
  platform: string;
  token: string;
  /** The application's credential version, so stale reports are ignored. */
  version: number;
  storedAt: string;
}
/** What's left of a removed connection's token: only that it's gone. */
interface Removed {
  removed: true;
  at: string;
}
interface Intake {
  privateJwk: JsonWebKey;
  publicKey: IntakeKey;
}
const named = (name: string) => {
  if (!/^[\w-]{1,100}$/.test(name)) throw new Error("Invalid key name");
  return name;
};

export function createVault(directory: string) {
  mkdirSync(resolve(directory, "keys"), { recursive: true, mode: 0o700 });
  // Tokens were kept under accounts/ before connections were named so.
  const credentials = resolve(directory, "credentials");
  const accounts = resolve(directory, "accounts");
  if (existsSync(accounts) && !existsSync(credentials))
    renameSync(accounts, credentials);
  const file = (name: string) =>
    resolve(directory, "keys", `${named(name)}.json`);
  const credentialFile = (id: string) =>
    resolve(credentials, `${named(id)}.json`);
  /** Written whole and renamed into place, so a crash never leaves half a file. */
  const write = (path: string, value: unknown, exclusive = false) => {
    const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temporary, JSON.stringify(value), {
      mode: 0o600,
      flag: "wx",
    });
    if (exclusive && existsSync(path)) {
      rmSync(temporary, { force: true });
      return;
    }
    renameSync(temporary, path);
  };
  const read = <T>(path: string): T | undefined =>
    existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  let intake: Promise<Intake> | undefined;
  return {
    key(name: string): ContractKey | undefined {
      return read(file(name));
    },
    /** The named key, created the first time. It's never replaced here. */
    ensureKey(name: string): ContractKey {
      const known = this.key(name);
      if (known) return known;
      write(file(name), generateKey(), true);
      return this.key(name)!;
    },
    /** The key tokens are sealed to, created the first time. */
    intake(): Promise<Intake> {
      intake ??= (async () => {
        // intake.json holds the P-256 key of releases before X25519 sealing,
        // left for a rollback to them.
        const path = resolve(directory, "intake-x25519.json");
        const known = read<Intake>(path);
        if (known) return known;
        write(path, await createIntakeKey(), true);
        return read<Intake>(path)!;
      })();
      return intake;
    },
    credential(id: string): StoredCredential | undefined {
      const known = read<StoredCredential | Removed>(credentialFile(id));
      return known && !("removed" in known) ? known : undefined;
    },
    /**
     * Keeps a token unless a newer one is already kept or the connection was
     * removed, so a slow check can't bring back what came after it.
     * Says whether it was kept.
     */
    storeCredential(id: string, credential: StoredCredential): boolean {
      const known = read<StoredCredential | Removed>(credentialFile(id));
      if (known && ("removed" in known || known.version > credential.version))
        return false;
      mkdirSync(credentials, { recursive: true, mode: 0o700 });
      write(credentialFile(id), credential);
      return true;
    },
    /** Forgets the token for good: the application never reuses a connection id. */
    forgetCredential(id: string) {
      mkdirSync(credentials, { recursive: true, mode: 0o700 });
      const removed: Removed = { removed: true, at: new Date().toISOString() };
      write(credentialFile(id), removed);
    },
  };
}
export type Vault = ReturnType<typeof createVault>;
