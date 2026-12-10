// The owner's passkeys, kept and checked by the runner. Only public keys are
// stored, in the vault, and every signature is checked here against the
// workbench address the runner was configured with, never one the application
// names. That makes the runner, not the application, the one that decides
// whether the owner approved something. No library: registration takes the
// public key the browser extracts, so there's no CBOR to parse, and signatures
// verify with node:crypto.
import {
  createHash,
  createPublicKey,
  randomBytes,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  approvalLifetimeMs,
  approvalUsedMs,
  passkeyStatement,
  type PasskeyAssertion,
  type PasskeyRegistration,
  type PasskeyView,
} from "../contract/approvals.ts";

export class PasskeyRefused extends Error {}
export interface StoredPasskey extends PasskeyView {
  publicKey: string;
  algorithm: number;
}
/** COSE algorithms a passkey may use: EdDSA, ES256 and RS256. */
const algorithms: Record<number, { type: string; hash: string | null }> = {
  [-8]: { type: "ed25519", hash: null },
  [-7]: { type: "ec", hash: "sha256" },
  [-257]: { type: "rsa", hash: "sha256" },
};
const flags = { userPresent: 0x01, userVerified: 0x04, attested: 0x40 };
/** A signature's clock may run a little ahead of the runner's. */
const clockSlackMs = 60_000;
const sha256 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest();
const bytes = (value: string, what: string) => {
  if (typeof value !== "string" || !/^[\w-]*$/.test(value))
    throw new PasskeyRefused(`The ${what} isn't base64url`);
  return Buffer.from(value, "base64url");
};
/** Only a hint for browsers, so anything odd is dropped rather than refused. */
const transportsOf = (value: unknown) => {
  if (!Array.isArray(value)) return undefined;
  const names = value
    .filter((t) => typeof t === "string" && /^[a-z][a-z-]{0,19}$/.test(t))
    .slice(0, 8) as string[];
  return names.length ? names : undefined;
};
/** The challenge a statement becomes, as the browser sends it back. */
export const challengeOf = (statement: string) =>
  sha256(statement).toString("base64url");

function writeAtomic(path: string, value: unknown) {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}
function readJson<T>(path: string, fallback: T): T {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
}

export function createPasskeys(directory: string, origin?: string) {
  const folder = resolve(directory, "passkeys");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // One list for the installation, which has one owner. Nothing the
  // application sends chooses it: were it keyed by the owner the application
  // names, a name with no passkeys yet would accept a first one on its own.
  const file = resolve(folder, "owner.json");
  // The signed statements used, by id: each passkey ceremony once, and each
  // approval bound to the statement it first ran under, until it can't run
  // again anyway.
  const journalFile = resolve(folder, "journal.json");
  type Journal = Record<
    string,
    { state: string; keepUntil: string; statement?: string }
  >;
  const journal = () => {
    const all = readJson<Journal>(journalFile, {});
    const at = new Date().toISOString();
    for (const [id, entry] of Object.entries(all))
      // Batches signed under workbench-apply/2, which can't verify any more.
      if (entry.keepUntil < at || id.startsWith("batch:")) delete all[id];
    return all;
  };
  const list = () => readJson<StoredPasskey[]>(file, []);
  const save = (passkeys: StoredPasskey[]) => writeAtomic(file, passkeys);
  const site = () => {
    if (!origin)
      throw new PasskeyRefused(
        "The runner doesn't know the workbench's address, so it can't check passkeys. Set RUNNER_APP_ORIGIN.",
      );
    return { origin, rpIdHash: sha256(new URL(origin).hostname) };
  };
  function clientData(
    encoded: string,
    type: "webauthn.create" | "webauthn.get",
    statement: string,
  ) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes(encoded, "client data").toString("utf8"));
    } catch (error) {
      if (error instanceof PasskeyRefused) throw error;
      throw new PasskeyRefused("The browser's client data isn't JSON");
    }
    const data =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    if (data?.type !== type)
      throw new PasskeyRefused("The signature is for a different ceremony");
    if (data.challenge !== challengeOf(statement))
      throw new PasskeyRefused(
        "The signature is over something else than what would run",
      );
    if (data.origin !== site().origin)
      throw new PasskeyRefused(
        `The signature came from ${String(data.origin).slice(0, 100)}, not the workbench`,
      );
    if (data.crossOrigin === true)
      throw new PasskeyRefused("The signature came from inside another site");
  }
  function authenticator(encoded: string, registering: boolean) {
    const data = bytes(encoded, "authenticator data");
    if (data.length < 37)
      throw new PasskeyRefused("The authenticator data is too short");
    if (!data.subarray(0, 32).equals(site().rpIdHash))
      throw new PasskeyRefused("The passkey belongs to a different site");
    const flag = data[32];
    if (!(flag & flags.userPresent))
      throw new PasskeyRefused("The passkey wasn't used by a person");
    if (!(flag & flags.userVerified))
      throw new PasskeyRefused(
        "The passkey was used without Face ID, a fingerprint or a PIN",
      );
    if (!registering) return { data };
    if (!(flag & flags.attested) || data.length < 55)
      throw new PasskeyRefused("The registration has no credential in it");
    const length = data.readUInt16BE(53);
    return { data, credentialId: data.subarray(55, 55 + length) };
  }
  function keyOf(passkey: { publicKey: string; algorithm: number }): KeyObject {
    const kind = algorithms[passkey.algorithm];
    if (!kind)
      throw new PasskeyRefused(
        "The passkey uses an algorithm the runner doesn't accept",
      );
    let key: KeyObject;
    try {
      key = createPublicKey({
        key: bytes(passkey.publicKey, "public key"),
        format: "der",
        type: "spki",
      });
    } catch {
      throw new PasskeyRefused("The passkey's public key can't be read");
    }
    if (key.asymmetricKeyType !== kind.type)
      throw new PasskeyRefused("The passkey's key doesn't match its algorithm");
    if (
      kind.type === "ec" &&
      key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
    )
      throw new PasskeyRefused("The passkey's key isn't on the P-256 curve");
    return key;
  }
  function fresh(expiresAt: string) {
    const at = Date.parse(expiresAt);
    if (!Number.isFinite(at) || at <= Date.now())
      throw new PasskeyRefused("The signature has expired. Sign again.");
    if (at > Date.now() + approvalLifetimeMs + clockSlackMs)
      throw new PasskeyRefused(
        "The signature claims to stay valid for too long",
      );
  }
  /** A request id is used once, so a recorded signature can't be sent again. */
  function spend(id: string, keepUntil: string) {
    const all = journal();
    if (all[id]) throw new PasskeyRefused("This signature was already used");
    all[id] = { state: "used", keepUntil };
    writeAtomic(journalFile, all);
  }
  /**
   * Checks one passkey signature over a statement; returns the passkey. A
   * ceremony marks it used; a long-lived grant, checked on every job, doesn't.
   */
  function check(statement: string, a: PasskeyAssertion, touch = true) {
    const known = list();
    const passkey = known.find((p) => p.credentialId === a?.credentialId);
    if (!passkey) throw new PasskeyRefused("That passkey isn't enrolled");
    clientData(a.clientDataJSON, "webauthn.get", statement);
    const { data } = authenticator(a.authenticatorData, false);
    const signed = Buffer.concat([
      data,
      sha256(bytes(a.clientDataJSON, "client data")),
    ]);
    const kind = algorithms[passkey.algorithm];
    let valid = false;
    try {
      valid = verify(
        kind?.hash ?? null,
        signed,
        keyOf(passkey),
        bytes(a.signature, "signature"),
      );
    } catch (error) {
      if (error instanceof PasskeyRefused) throw error;
    }
    if (!valid)
      throw new PasskeyRefused("The passkey's signature doesn't verify");
    if (!touch) return passkey;
    const used = { ...passkey, lastUsedAt: new Date().toISOString() };
    save(known.map((p) => (p.credentialId === used.credentialId ? used : p)));
    return used;
  }
  /** An approval is kept past its expiry while it may resume or report again. */
  const keepApproval = (expiresAt: string) =>
    new Date(Date.parse(expiresAt) + approvalUsedMs).toISOString();
  const keep = (expiresAt: string) =>
    new Date(Date.parse(expiresAt) + 24 * 3600_000).toISOString();
  return {
    list(): PasskeyView[] {
      return list().map(
        ({ credentialId, name, createdAt, lastUsedAt, transports }) => ({
          credentialId,
          name,
          createdAt,
          ...(lastUsedAt && { lastUsedAt }),
          ...(transports?.length && { transports }),
        }),
      );
    },
    /**
     * Enrolls a passkey. The first is accepted on its own; after that, one
     * already enrolled must sign for the new one, so taking over the
     * application isn't enough to add a passkey of one's own.
     */
    register(r: {
      requestId: string;
      expiresAt: string;
      name: string;
      registration: PasskeyRegistration;
      assertion?: PasskeyAssertion;
    }) {
      fresh(r.expiresAt);
      const reg = r.registration;
      clientData(
        reg.clientDataJSON,
        "webauthn.create",
        passkeyStatement({
          purpose: "register",
          requestId: r.requestId,
          expiresAt: r.expiresAt,
        }),
      );
      const { credentialId } = authenticator(reg.authenticatorData, true);
      if (!credentialId!.equals(bytes(reg.credentialId, "credential id")))
        throw new PasskeyRefused(
          "The registration is for a different credential",
        );
      keyOf(reg);
      const known = list();
      if (known.some((p) => p.credentialId === reg.credentialId))
        throw new PasskeyRefused("That passkey is already enrolled");
      if (known.length) {
        if (!r.assertion)
          throw new PasskeyRefused(
            "Confirm with a passkey you already have to add another",
          );
        check(
          passkeyStatement({
            purpose: "enroll",
            requestId: r.requestId,
            expiresAt: r.expiresAt,
            credentialId: reg.credentialId,
            publicKey: reg.publicKey,
          }),
          r.assertion,
        );
      }
      spend(`passkey:${r.requestId}`, keep(r.expiresAt));
      const transports = transportsOf(reg.transports);
      save([
        ...list(),
        {
          credentialId: reg.credentialId,
          publicKey: reg.publicKey,
          algorithm: reg.algorithm,
          name: r.name.slice(0, 100) || "Passkey",
          createdAt: new Date().toISOString(),
          ...(transports && { transports }),
        },
      ]);
    },
    /** Signs nothing that matters: proves a passkey works here. */
    try(r: {
      requestId: string;
      expiresAt: string;
      assertion: PasskeyAssertion;
    }) {
      fresh(r.expiresAt);
      check(
        passkeyStatement({
          purpose: "try",
          requestId: r.requestId,
          expiresAt: r.expiresAt,
        }),
        r.assertion,
      );
      spend(`passkey:${r.requestId}`, keep(r.expiresAt));
    },
    remove(r: {
      requestId: string;
      expiresAt: string;
      credentialId: string;
      assertion: PasskeyAssertion;
    }) {
      fresh(r.expiresAt);
      check(
        passkeyStatement({
          purpose: "remove",
          requestId: r.requestId,
          expiresAt: r.expiresAt,
          credentialId: r.credentialId,
        }),
        r.assertion,
      );
      spend(`passkey:${r.requestId}`, keep(r.expiresAt));
      save(list().filter((p) => p.credentialId !== r.credentialId));
    },
    /**
     * Checks the owner's approval, for any adapter. The used list binds the
     * approval to the statement first approved: a restart resumes that same
     * statement with no second prompt, and once it has finished it can only
     * report again, never run anything. A different statement for the same
     * approval is refused, and so is a new one past its expiry.
     */
    approve(
      approvalId: string,
      statement: string,
      a: PasskeyAssertion & { expiresAt: string },
    ): "start" | "resume" | "finished" {
      return use(approvalId, statement, a.expiresAt, () => check(statement, a));
    },
    /**
     * Binds a write an access grant approved, with no passkey this time, to
     * the used list the same way: it runs once, resumes, and then only
     * reports. The caller has already checked that the grant lets it run.
     */
    approveAutomatically(
      approvalId: string,
      statement: string,
      expiresAt: string,
    ): "start" | "resume" | "finished" {
      return use(approvalId, statement, expiresAt, () => {});
    },
    /**
     * Checks a signature over a statement that stays valid for long, such as
     * an access grant, by an enrolled passkey: its expiry is the caller's to
     * check. Answers which passkey signed.
     */
    verify(statement: string, a: PasskeyAssertion) {
      return check(statement, a, false).credentialId;
    },
    /** Every item ran and was reported: from now on it only reports. */
    finish(approvalId: string, statement: string, expiresAt: string) {
      const all = journal();
      all[`approval:${approvalId}`] = {
        state: "finished",
        statement: sha256(statement).toString("base64url"),
        keepUntil: keepApproval(expiresAt),
      };
      writeAtomic(journalFile, all);
    },
  };
  /**
   * The used list binds an approval to the statement first approved: a
   * restart resumes that same statement with no second prompt, and once it
   * has finished it can only report again, never run anything.
   */
  function use(
    approvalId: string,
    statement: string,
    expiresAt: string,
    verifySignature: () => void,
  ): "start" | "resume" | "finished" {
    const id = `approval:${approvalId}`;
    const entry = journal()[id];
    const hash = sha256(statement).toString("base64url");
    if (entry && entry.statement !== hash)
      throw new PasskeyRefused(
        entry.state === "finished"
          ? "This approval already ran; it can't run again"
          : "This approval was signed for something else",
      );
    // Resuming after a restart: the signature is checked again, not its age.
    if (!entry) fresh(expiresAt);
    verifySignature();
    if (entry) return entry.state === "finished" ? "finished" : "resume";
    const all = journal();
    all[id] = {
      state: "started",
      statement: hash,
      keepUntil: keepApproval(expiresAt),
    };
    writeAtomic(journalFile, all);
    return "start";
  }
}
export type Passkeys = ReturnType<typeof createPasskeys>;
