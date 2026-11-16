// The runner's own adapter for the owner's passkeys, which it keeps in its
// vault: enrolling, trying or removing one, each answering the outcome and
// the list as it now is; and recording the access grants they sign, and
// what's narrowed or revoked of them.
import { redact } from "../../contract/redact.ts";
import type {
  AccessInput,
  JobOutput,
  PasskeyInput,
} from "../../contract/runner-protocol.ts";
import { PasskeyRefused, type Passkeys } from "../passkeys.ts";
import type { Access } from "../access.ts";
import type { Adapter } from "./adapter.ts";

function change(passkeys: Passkeys, apply: () => void): JobOutput<"register"> {
  try {
    apply();
    return { ok: true, passkeys: passkeys.list() };
  } catch (error) {
    if (!(error instanceof PasskeyRefused)) throw error;
    return {
      ok: false,
      error: redact(error.message).slice(0, 500),
      passkeys: passkeys.list(),
    };
  }
}
/** Enrolls, tries or removes a passkey, as its job asks. */
export function runPasskey(
  operation: "register" | "try" | "remove",
  work: PasskeyInput,
  passkeys: Passkeys,
): JobOutput<"register"> {
  return change(passkeys, () => {
    if (operation === "register") {
      if (!work.registration) throw new PasskeyRefused("No passkey was sent");
      passkeys.register({
        requestId: work.requestId,
        expiresAt: work.expiresAt,
        name: work.name ?? "Passkey",
        registration: work.registration,
        assertion: work.assertion,
      });
    } else if (operation === "try") {
      if (!work.assertion) throw new PasskeyRefused("No signature was sent");
      passkeys.try({
        requestId: work.requestId,
        expiresAt: work.expiresAt,
        assertion: work.assertion,
      });
    } else {
      if (!work.assertion || !work.credentialId)
        throw new PasskeyRefused(
          "Removing a passkey needs a passkey's signature",
        );
      passkeys.remove({
        requestId: work.requestId,
        expiresAt: work.expiresAt,
        credentialId: work.credentialId,
        assertion: work.assertion,
      });
    }
  });
}
/** Records an access grant or a narrowing of one, or says why not. */
export function runAccess(
  operation: "grant" | "narrow",
  work: AccessInput,
  access: Access | undefined,
): JobOutput<"grant"> {
  try {
    if (!access) throw new PasskeyRefused("This runner keeps no access grants");
    if (operation === "grant") access.record(work);
    else access.narrow(work);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof PasskeyRefused)) throw error;
    return { ok: false, error: redact(error.message).slice(0, 500) };
  }
}
export const passkeysAdapter: Adapter = {
  id: "passkeys",
  auth: "none",
  run: {
    register: (work, { passkeys }) => runPasskey("register", work, passkeys),
    try: (work, { passkeys }) => runPasskey("try", work, passkeys),
    remove: (work, { passkeys }) => runPasskey("remove", work, passkeys),
    grant: (work, { access }) => runAccess("grant", work, access),
    narrow: (work, { access }) => runAccess("narrow", work, access),
  },
};
