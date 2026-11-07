import { useEffect, useState } from "react";
import type { PasskeyRequest, PasskeyView } from "../shared/operations.ts";
import { api } from "./ui.tsx";
import {
  createPasskey,
  fresh,
  passkeyError,
  passkeysSupported,
  preparePasskey,
  signWithPasskey,
  type Prepared,
} from "./passkeys.ts";

type RequestView = Omit<
  PasskeyRequest,
  "leaseToken" | "leaseExpiresAt" | "registration" | "assertion"
>;
export interface PasskeyState {
  passkeys: PasskeyView[];
  requests: RequestView[];
}
/** Waits for the runner's verdict on a request, which takes a few seconds. */
export async function verdict(id: string, ms = 90_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const r = await api<RequestView>(`/passkeys/requests/${id}`);
    if (r.status !== "queued") return r;
    if (Date.now() > deadline)
      throw new Error(
        "The operations runner hasn't answered yet. Check that monitoring isn't paused, then try again.",
      );
    await new Promise((done) => setTimeout(done, 1000));
  }
}
const deviceName = () => {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Android/.test(agent)) return "Android";
  if (/Mac/.test(agent)) return "Mac";
  if (/Windows/.test(agent)) return "Windows";
  return "This device";
};
/**
 * The owner's passkeys, which approve changes in production. The runner keeps
 * them and checks every signature; this only asks and shows what it said.
 */
export function PasskeySettings() {
  const [state, setState] = useState<PasskeyState>(),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [name, setName] = useState(deviceName),
    // Ready before each click; Safari needs the call straight from it.
    [register, setRegister] = useState<Prepared>(),
    [attempt, setAttempt] = useState<Prepared>(),
    [removals, setRemovals] = useState<Record<string, Prepared>>({}),
    // A second passkey waits for one already enrolled to confirm it.
    [pending, setPending] = useState<{
      body: Record<string, unknown>;
      confirm: Prepared;
    }>();
  const supported = passkeysSupported();
  const load = () =>
    api<PasskeyState>("/passkeys").then(setState, (e: Error) =>
      setError(e.message),
    );
  const ready = () => {
    if (!supported) return;
    void preparePasskey("register").then(setRegister);
    void preparePasskey("try").then(setAttempt);
  };
  useEffect(() => {
    void load();
    ready();
    // Challenges expire; renew them while the page stays open.
    const timer = setInterval(ready, 4 * 60_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!supported || !state) return;
    void Promise.all(
      state.passkeys.map(
        async (p) =>
          [
            p.credentialId,
            await preparePasskey("remove", { credentialId: p.credentialId }),
          ] as const,
      ),
    ).then((entries) => setRemovals(Object.fromEntries(entries)));
  }, [state?.passkeys.map((p) => p.credentialId).join()]);
  const known = state?.passkeys ?? [];
  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setNotice(await work());
    } catch (e) {
      setError(passkeyError(e));
    } finally {
      setBusy(false);
      ready();
      void load();
    }
  };
  const submit = async (body: Record<string, unknown>, done: string) => {
    const r = await api<RequestView>("/passkeys", "POST", body);
    const result = await verdict(r.id);
    if (result.status === "refused")
      throw new Error(result.error ?? "The runner refused it.");
    return done;
  };
  const add = () =>
    run(async () => {
      if (!fresh(register))
        throw new Error("Getting ready; try again in a moment.");
      const registration = await createPasskey(
        register!,
        { id: "workbench-owner", name: `Workbench (${name})` },
        known.map((p) => p.credentialId),
      );
      const body = {
        action: "register",
        requestId: register!.requestId,
        expiresAt: register!.expiresAt,
        name: name.trim() || deviceName(),
        registration,
      };
      if (!known.length)
        return submit(body, "Passkey added. The runner verified it.");
      // A new passkey needs one already enrolled to vouch for it, in a second tap.
      setPending({
        body,
        confirm: await preparePasskey("enroll", {
          requestId: register!.requestId,
          expiresAt: register!.expiresAt,
          credentialId: registration.credentialId,
          publicKey: registration.publicKey,
        }),
      });
      return "Now confirm with a passkey you already have.";
    });
  const confirmPending = () =>
    run(async () => {
      const assertion = await signWithPasskey(
        pending!.confirm,
        known.map((p) => p.credentialId),
      );
      setPending(undefined);
      return submit(
        { ...pending!.body, assertion },
        "Passkey added. The runner verified it.",
      );
    });
  const tryIt = () =>
    run(async () => {
      if (!fresh(attempt))
        throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(
        attempt!,
        known.map((p) => p.credentialId),
      );
      return submit(
        {
          action: "try",
          requestId: attempt!.requestId,
          expiresAt: attempt!.expiresAt,
          assertion,
        },
        "Verified by the runner. This device can apply changes.",
      );
    });
  const remove = (p: PasskeyView) =>
    run(async () => {
      const prepared = removals[p.credentialId];
      if (!fresh(prepared))
        throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(
        prepared,
        known.map((k) => k.credentialId),
      );
      return submit(
        {
          action: "remove",
          requestId: prepared.requestId,
          expiresAt: prepared.expiresAt,
          credentialId: p.credentialId,
          assertion,
        },
        `Removed ${p.name}.`,
      );
    });
  return (
    <section
      className="settings-section passkey-settings"
      aria-label="Passkeys"
    >
      <h3>Passkeys</h3>
      <p className="hint">
        A passkey approves changes in production, such as applying decisions on
        a queue. The operations runner keeps only its public key and checks
        every signature itself. Add one on each device you'll apply from.
      </p>
      {!supported ? (
        <p className="hint">
          This browser can't use passkeys here. They need a recent browser, at
          the workbench's own address over HTTPS or localhost.
        </p>
      ) : (
        <>
          {!!known.length && (
            <ul className="push-devices" aria-label="Enrolled passkeys">
              {known.map((p) => (
                <li key={p.credentialId} className="subscription-row">
                  <strong>{p.name}</strong>
                  <span>
                    {p.lastUsedAt
                      ? `Last used ${new Date(p.lastUsedAt).toLocaleString()}`
                      : `Added ${new Date(p.createdAt).toLocaleDateString()}`}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Remove the passkey “${p.name}”? You'll confirm with a passkey.`,
                        )
                      )
                        void remove(p);
                    }}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          {pending ? (
            <div className="operations-buttons">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void confirmPending()}
              >
                Confirm with an existing passkey
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setPending(undefined)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <div className="operations-buttons">
              <label>
                Name
                <input
                  value={name}
                  maxLength={100}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <button
                type="button"
                disabled={busy || !state}
                onClick={() => void add()}
              >
                Add passkey
              </button>
              {!!known.length && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void tryIt()}
                >
                  Try
                </button>
              )}
            </div>
          )}
        </>
      )}
      {busy && <p className="hint">Waiting for the passkey and the runner…</p>}
      {notice && (
        <p role="status" className="hint">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </section>
  );
}
