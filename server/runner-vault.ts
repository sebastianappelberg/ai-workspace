// What only the runner holds: one directory, mode 0700, so moving the runner
// is a copy. Keys are created here and only their public half ever leaves.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { generateKey, type ContractKey } from "../docs/operations/check.mjs";

export function createVault(directory: string) {
  mkdirSync(resolve(directory, "keys"), { recursive: true, mode: 0o700 });
  const file = (name: string) => {
    if (!/^[\w-]{1,100}$/.test(name)) throw new Error("Invalid key name");
    return resolve(directory, "keys", `${name}.json`);
  };
  return {
    key(name: string): ContractKey | undefined {
      const path = file(name);
      return existsSync(path)
        ? JSON.parse(readFileSync(path, "utf8"))
        : undefined;
    },
    /** The named key, created the first time. It's never replaced here. */
    ensureKey(name: string): ContractKey {
      const known = this.key(name);
      if (known) return known;
      const key = generateKey();
      const temporary = `${file(name)}.${randomBytes(6).toString("hex")}.tmp`;
      writeFileSync(temporary, JSON.stringify(key), {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temporary, file(name));
      return key;
    },
  };
}
export type Vault = ReturnType<typeof createVault>;
