import { useEffect, useState } from "react";
import type { PasskeyRequest } from "../contract/operations.ts";
import type { PasskeyView } from "../contract/approvals.ts";
import { api } from "./ui.tsx";
import {
  createPasskey,
  fresh,
  matchCode,
  passkeyError,
  passkeysSupported,
  preparePasskey,
  signWithPasskey,
  type Prepared,
} from "./passkeys.ts";

type RequestView = Omit<
  PasskeyRequest,
  "leaseToken" | "leaseExpiresAt" | "registration" | "assertion"
> & {
  /** A new passkey awaiting approval: what an enrolled one signs for. */
  newKey?: { credentialId: string; publicKey: string };
};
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
const clock = (at: string) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
/** "iPhone", "iPhone or Mac", "iPhone, iPad or Mac". */
const either = (names: string[]) =>
  names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
/** A new passkey made here, waiting for one already enrolled to vouch for it. */
interface Waiting {
  id: string;
  name: string;
  code: string;
  expiresAt: string;
  confirm: Prepared;
}
/** A new passkey from another device, which one here can approve. */
interface Incoming {
  code: string;
  confirm: Prepared;
}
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
    // A second passkey waits for one already enrolled to confirm it, which
    // can be done here or on any other device that has one.
    [waiting, setWaiting] = useState<Waiting>(),
    [incoming, setIncoming] = useState<Record<string, Incoming>>({});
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
    // A passkey added on another device shows up here to approve.
    const look = setInterval(() => {
      if (document.visibilityState === "visible")
        void api<PasskeyState>("/passkeys").then(setState, () => undefined);
    }, 5_000);
    return () => {
      clearInterval(timer);
      clearInterval(look);
    };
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
  const others = (state?.requests ?? []).filter(
    (r) => r.status === "awaiting" && r.newKey && r.id !== waiting?.id,
  );
  // What approving each signs is fixed by the request, so it's ready before
  // the click like every other passkey call.
  useEffect(() => {
    if (!supported) return;
    void Promise.all(
      others.map(
        async (r) =>
          [
            r.id,
            {
              code: await matchCode(r.newKey!),
              confirm: await preparePasskey("enroll", {
                requestId: r.id,
                expiresAt: r.expiresAt,
                credentialId: r.newKey!.credentialId,
                publicKey: r.newKey!.publicKey,
              }),
            },
          ] as const,
      ),
    ).then((entries) => setIncoming(Object.fromEntries(entries)));
  }, [others.map((r) => r.id).join()]);
  // This device's new passkey: wait for whichever device approves it, and
  // for the runner's verdict.
  useEffect(() => {
    if (!waiting) return;
    let stopped = false;
    void (async () => {
      while (!stopped) {
        const r = await api<RequestView>(
          `/passkeys/requests/${waiting.id}`,
        ).catch(() => undefined);
        if (stopped) return;
        if (r?.status === "verified" || r?.status === "refused") {
          setWaiting(undefined);
          if (r.status === "verified")
            setNotice(`Passkey added. The runner verified it.`);
          else setError(r.error ?? "The runner refused it.");
          void load();
          return;
        }
        await new Promise((done) => setTimeout(done, 2_000));
      }
    })();
    return () => {
      stopped = true;
    };
  }, [waiting?.id]);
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
        known,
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
      // A new passkey needs one already enrolled to vouch for it, from this
      // device or another one.
      const r = await api<RequestView>("/passkeys", "POST", body);
      if (r.status !== "awaiting") {
        const result = await verdict(r.id);
        if (result.status === "refused")
          throw new Error(result.error ?? "The runner refused it.");
        return "Passkey added. The runner verified it.";
      }
      setWaiting({
        id: r.id,
        name: body.name,
        expiresAt: r.expiresAt,
        code: await matchCode(registration),
        confirm: await preparePasskey("enroll", {
          requestId: r.id,
          expiresAt: r.expiresAt,
          credentialId: registration.credentialId,
          publicKey: registration.publicKey,
        }),
      });
      return "";
    });
  /** The way in for a PC that can reach the phone: its QR code, here. */
  const confirmHere = (w: Waiting) =>
    run(async () => {
      const assertion = await signWithPasskey(w.confirm, known, {
        phone: true,
      });
      await api(`/passkeys/requests/${w.id}/approve`, "POST", { assertion });
      return "Approved. Waiting for the runner…";
    });
  const cancel = (w: Waiting) =>
    run(async () => {
      setWaiting(undefined);
      await api(`/passkeys/requests/${w.id}/decline`, "POST");
      return "Cancelled. The new passkey wasn't added.";
    });
  const approve = (r: RequestView) =>
    run(async () => {
      const ready = incoming[r.id];
      if (!ready) throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(ready.confirm, known);
      await api(`/passkeys/requests/${r.id}/approve`, "POST", { assertion });
      const result = await verdict(r.id);
      if (result.status === "refused")
        throw new Error(result.error ?? "The runner refused it.");
      return `Added ${r.name ?? "the passkey"}. The runner verified it.`;
    });
  const decline = (r: RequestView) =>
    run(async () => {
      await api(`/passkeys/requests/${r.id}/decline`, "POST");
      return `Declined ${r.name ?? "the passkey"}. It wasn't added.`;
    });
  const tryIt = () =>
    run(async () => {
      if (!fresh(attempt))
        throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(attempt!, known);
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
      const assertion = await signWithPasskey(prepared, known);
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
          {!!others.length && (
            <ul
              className="push-devices passkey-approvals"
              aria-label="Passkeys waiting for approval"
            >
              {others.map((r) => (
                <li
                  key={r.id}
                  className="subscription-row"
                  aria-label={`${r.name ?? "New passkey"} waiting for approval`}
                >
                  <strong>{r.name ?? "New passkey"}</strong>
                  <span>
                    Wants to be added
                    {incoming[r.id] && (
                      <>
                        {" "}
                        · code{" "}
                        <b className="passkey-code">{incoming[r.id].code}</b>
                      </>
                    )}{" "}
                    · until {clock(r.expiresAt)}
                  </span>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !incoming[r.id]}
                    onClick={() => void approve(r)}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void decline(r)}
                  >
                    Decline
                  </button>
                </li>
              ))}
            </ul>
          )}
          {waiting ? (
            <div
              className="passkey-waiting"
              role="group"
              aria-label="Waiting for approval"
            >
              <p>
                <strong>
                  Approve “{waiting.name}” with a passkey you already have.
                </strong>{" "}
                On a device that has one ({either(known.map((p) => p.name))}),
                open the workbench's Settings → Passkeys and approve it there.
                Check it shows the code{" "}
                <b className="passkey-code">{waiting.code}</b>.
              </p>
              <p className="hint">
                Waiting until {clock(waiting.expiresAt)}. This page carries on
                by itself once it's approved.
              </p>
              <div className="operations-buttons">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void confirmHere(waiting)}
                >
                  Use a phone's passkey here instead
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void cancel(waiting)}
                >
                  Cancel
                </button>
              </div>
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
