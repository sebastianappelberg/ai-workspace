import { useEffect, useRef, useState } from "react";
import { workspaceVia, type Origin } from "../shared/types.ts";
import {
  decisionInput,
  type ConnectionApprovalItem,
  type ConnectionApprovalView,
  type SealKey,
} from "../contract/operations.ts";
import { api } from "./ui.tsx";
import {
  fresh,
  passkeyError,
  passkeysSupported,
  prepareApply,
  signWithPasskey,
  type Allowed,
  type Prepared,
} from "./passkeys.ts";
import {
  open as openSealed,
  outputKey,
  seal,
  sealKeyThumbprint,
} from "../contract/seal.ts";
import {
  forgetOutputKey,
  keepOutputKey,
  outputKeyFor,
  outputKeyName,
} from "./output-keys.ts";

export function ago(at?: string) {
  if (!at) return "never";
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000));
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(at).toLocaleDateString();
}
const itemWords: Record<ConnectionApprovalItem["status"], string> = {
  pending: "Not sent yet",
  left: "Left queued",
  done: "Done",
  already_done: "Already done",
  conflict: "Conflict",
  refused: "Refused",
  unknown: "Unknown: check in the app before trying again",
  failed: "Failed",
};
const batchWords: Record<ConnectionApprovalView["status"], string> = {
  proposed: "Waiting for Apply",
  approved: "Applied, waiting for the runner",
  running: "Running",
  done: "Done",
  partial: "Partly done",
  failed: "Failed",
  discarded: "Discarded",
  expired: "Expired without being applied",
};
const batchClass: Partial<Record<ConnectionApprovalView["status"], string>> = {
  done: "ok",
  partial: "degraded",
  failed: "down",
};
const troubled = new Set<ConnectionApprovalItem["status"]>([
  "failed",
  "conflict",
  "refused",
  "unknown",
]);
/** An input value as the owner reads it. */
const shown = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value);

/**
 * Secret outputs this page has opened, kept only in its memory so a refresh
 * or a batch moving between lists doesn't lose them before the owner has
 * copied them. Dismissing one, or leaving the view, forgets them.
 */
const shownSecrets = new Map<string, Record<string, string>>();
const shownKey = (batchId: string, index: number) => `${batchId}:${index}`;
/** Forgets every secret output shown here: called when the view closes. */
export function forgetShownSecrets() {
  shownSecrets.clear();
}
/**
 * A secret output, shown once on the device that approved the write: its key
 * opens the sealed value, then both the key and the sealed value are dropped.
 * The opened value stays on screen until the owner dismisses it.
 */
function SecretOutputs({
  batchId,
  index,
  names,
}: {
  batchId: string;
  index: number;
  names: string[];
}) {
  const [values, setValues] = useState(() =>
      shownSecrets.get(shownKey(batchId, index)),
    ),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const reveal = async () => {
    setBusy(true);
    setError("");
    try {
      const key = await outputKeyFor(outputKeyName(batchId, index));
      if (!key)
        throw new Error(
          "Open this on the device you approved from: only it can show the secret.",
        );
      const { values: sealed } = await api<{ values: Record<string, string> }>(
        `/operations/batches/${batchId}/sealed/${index}`,
      );
      const opened: Record<string, string> = {};
      for (const [name, value] of Object.entries(sealed))
        opened[name] = await openSealed(key, value);
      shownSecrets.set(shownKey(batchId, index), opened);
      setValues(opened);
      // Shown: nothing anywhere keeps it any longer.
      await api(`/operations/batches/${batchId}/sealed/${index}`, "DELETE");
      await forgetOutputKey(outputKeyName(batchId, index));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (values)
    return (
      <div className="operations-secret" aria-label="Secret output">
        <p className="hint">
          Shown once. Copy it now: the workbench has dropped it.
        </p>
        {Object.entries(values).map(([name, value]) => (
          <div key={name} className="operations-row">
            <strong>{name}</strong>
            <code>{value}</code>
            <div className="operations-actions">
              <button
                type="button"
                onClick={() => void navigator.clipboard?.writeText(value)}
              >
                Copy
              </button>
            </div>
          </div>
        ))}
        <button
          type="button"
          onClick={() => {
            shownSecrets.delete(shownKey(batchId, index));
            setValues(undefined);
          }}
        >
          I've copied it
        </button>
      </div>
    );
  if (!names.length) return null;
  return (
    <div className="operations-row">
      <button type="button" disabled={busy} onClick={() => void reveal()}>
        {busy ? "Opening…" : `Show ${names.join(", ")}`}
      </button>
      {error && (
        <small role="alert" className="error-text">
          {error}
        </small>
      )}
    </div>
  );
}
/**
 * One batch: what it would do, then what it did. Applying it signs the exact
 * inputs it sends with the owner's passkey, after any secret fields typed here
 * are sealed to the app, so nothing between this page and the app can read
 * them. The runner checks the signature over what it's about to send.
 */
export function BatchCard({
  batch: b,
  focused = false,
  passkeys,
  sealKey,
  open,
  changed,
}: {
  batch: ConnectionApprovalView;
  focused?: boolean;
  passkeys?: Allowed[];
  /** The app's key secrets are sealed to, from its catalogue. */
  sealKey?: SealKey;
  open: (sessionId: string) => void;
  changed: () => void;
}) {
  const [prepared, setPrepared] = useState<
      Prepared & {
        inputs: (Record<string, unknown> | null)[];
        sealKey?: string;
        from: string;
      }
    >(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [preparing, setPreparing] = useState(""),
    [secrets, setSecrets] = useState<Record<string, string>>({});
  const card = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!focused) return;
    card.current?.focus({ preventScroll: true });
    card.current?.scrollIntoView({ block: "center" });
  }, [focused]);
  const proposed = b.status === "proposed";
  const operations = b.kind === "write";
  // The Workspace session that proposed it, for the Workspace itself or for
  // an automation's run.
  const proposer = workspaceVia(b.proposedBy as Origin | undefined);
  // One output key per write, made once: its private half waits on this device.
  const keys = useRef(new Map<number, { seal: object }>());
  const secretKey = (index: number, field: string) => `${index}\u0000${field}`;
  const optional = (item: ConnectionApprovalItem, field: string) =>
    !!item.optionalSecretFields?.includes(field);
  const missing = b.items.flatMap((item, index) =>
    (item.secretFields ?? []).filter(
      (f) => !optional(item, f) && !secrets[secretKey(index, f)],
    ),
  );
  const secretsTyped = JSON.stringify(secrets);
  // What a preparation was made from: one made from anything else is never
  // signed, so an edit can't send what was typed before it.
  const preparedFrom = JSON.stringify([secretsTyped, sealKey?.kid, sealKey?.x]);
  const current = prepared?.from === preparedFrom ? prepared : undefined;
  useEffect(() => {
    if (!proposed || !passkeysSupported()) return;
    let cancelled = false;
    const build = async () => {
      if (missing.length) {
        setPrepared(undefined);
        setPreparing("");
        return;
      }
      setPreparing("Sealing…");
      try {
        let sealed = false;
        const inputs = await Promise.all(
          b.items.map(async (item, index) => {
            if (item.action === "leave") return null;
            if (!operations) return decisionInput(b, item);
            const input: Record<string, unknown> = { ...(item.input ?? {}) };
            for (const field of item.secretFields ?? []) {
              const value = secrets[secretKey(index, field)];
              // An optional secret left empty isn't sent at all.
              if (!value && optional(item, field)) continue;
              if (!sealKey)
                throw new Error(
                  "The app's sealing key hasn't been read yet. Refresh its operations.",
                );
              input[field] = await seal(sealKey, value);
              sealed = true;
            }
            let output = keys.current.get(index);
            if (item.secretOutputs?.length && !output) {
              const made = await outputKey();
              await keepOutputKey(outputKeyName(b.id, index), made.privateKey);
              output = { seal: made.seal };
              keys.current.set(index, output);
            }
            return {
              input,
              ...(item.reason && { reason: item.reason }),
              ...(item.secretOutputs?.length && { seal: output!.seal }),
            };
          }),
        );
        const thumbprint =
          sealed && sealKey ? await sealKeyThumbprint(sealKey) : undefined;
        const ready = await prepareApply(b, inputs, thumbprint);
        if (!cancelled) {
          setPrepared({
            ...ready,
            inputs,
            sealKey: thumbprint,
            from: preparedFrom,
          });
          setPreparing("");
        }
      } catch (e) {
        if (!cancelled) setPreparing((e as Error).message);
      }
    };
    // Typing waits a moment, so each keystroke doesn't seal again.
    const soon = setTimeout(() => void build(), missing.length ? 0 : 250);
    const timer = setInterval(() => void build(), 4 * 60_000);
    return () => {
      cancelled = true;
      clearTimeout(soon);
      clearInterval(timer);
    };
  }, [b.id, proposed, secretsTyped, sealKey?.kid]);
  const sent = b.items.filter((item) => item.action !== "leave");
  const irreversible = sent.filter((item) => !item.reversible).length;
  const destructive = sent.filter((item) => item.destructive).length;
  const apply = async () => {
    setBusy(true);
    setError("");
    try {
      if (!current || !fresh(current))
        throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(current, passkeys ?? []);
      await api(`/operations/batches/${b.id}/apply`, "POST", {
        expiresAt: current.expiresAt,
        assertion,
        inputs: current.inputs,
        ...(current.sealKey && { sealKey: current.sealKey }),
      });
      setSecrets({});
      changed();
    } catch (e) {
      setError(passkeyError(e));
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    try {
      await api(`/operations/batches/${b.id}/discard`, "POST");
      changed();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const counts = [
    destructive && `${destructive} destructive`,
    irreversible && `${irreversible} can't be undone`,
  ].filter(Boolean);
  return (
    <li
      className="operations-batch"
      ref={card}
      tabIndex={focused ? -1 : undefined}
      aria-label={
        operations
          ? `Actions for ${b.resourceName}`
          : `Batch on ${b.queueTitle}`
      }
    >
      <div className="operations-row">
        <strong>
          {operations
            ? `${sent.length} ${sent.length === 1 ? "action" : "actions"} for ${b.resourceName}`
            : `${sent.length} ${sent.length === 1 ? "decision" : "decisions"} on ${b.queueTitle}`}
        </strong>
        <div className="operations-actions">
          <small>
            {proposer ? (
              <>
                Proposed by{" "}
                <button
                  type="button"
                  className="link"
                  onClick={() => open(proposer.sessionId)}
                >
                  Workspace
                </button>
              </>
            ) : (
              "Proposed by you"
            )}{" "}
            · {ago(b.createdAt)}
          </small>
          <span className={`operations-state ${batchClass[b.status] ?? ""}`}>
            {batchWords[b.status]}
          </span>
        </div>
      </div>
      <ol className="operations-batch-items">
        {b.items.map((item, index) => (
          <li key={`${item.itemId}:${index}`}>
            <div className="operations-row">
              <span>{item.title}</span>
              {!operations && (
                <strong>
                  {item.action === "leave"
                    ? "Leave queued"
                    : (item.actionLabel ?? item.action)}
                </strong>
              )}
              {item.destructive && (
                <small className="operations-state down">Destructive</small>
              )}
              {item.external && <small>Acts outside the app</small>}
              {item.action !== "leave" && !item.reversible && (
                <small>Can't be undone</small>
              )}
              {!proposed && (
                <small
                  className={`operations-actions${troubled.has(item.status) ? " error-text" : ""}`}
                >
                  <span>
                    {itemWords[item.status]}
                    {item.message && `: ${item.message}`}
                  </span>
                </small>
              )}
            </div>
            {operations && (
              <dl
                className="operations-input"
                aria-label={`Input for ${item.title}`}
              >
                {Object.entries(item.input ?? {}).map(([name, value]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{shown(value)}</dd>
                  </div>
                ))}
                {(item.secretFields ?? []).map((field) => (
                  <div key={field}>
                    <dt>{field}</dt>
                    <dd>
                      {proposed ? (
                        <input
                          type="password"
                          autoComplete="new-password"
                          aria-label={`${field} for ${item.title}`}
                          value={secrets[secretKey(index, field)] ?? ""}
                          placeholder={
                            optional(item, field) ? "Optional" : undefined
                          }
                          onChange={(event) => {
                            // What was sealed before this edit is dropped now,
                            // not when the new value has been sealed.
                            setPrepared(undefined);
                            setSecrets((all) => ({
                              ...all,
                              [secretKey(index, field)]: event.target.value,
                            }));
                          }}
                        />
                      ) : (
                        "[secret]"
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            {item.reason && (
              <div className="operations-detail">
                {proposer ? "Workspace's reason: " : "Reason: "}
                {item.reason}
              </div>
            )}
            {!!item.errors?.length && (
              <ul className="operations-errors" aria-label="Why it was refused">
                {item.errors.map((e, n) => (
                  <li key={n} className="error-text">
                    {e.field ? `${e.field}: ` : ""}
                    {e.message}
                  </li>
                ))}
              </ul>
            )}
            {item.output && !!Object.keys(item.output).length && (
              <pre
                className="operations-output"
                aria-label={`Output of ${item.title}`}
              >
                {JSON.stringify(item.output, null, 2)}
              </pre>
            )}
            {item.outputClipped && (
              <p className="hint">
                The output was longer; only its start was kept.
              </p>
            )}
            {(!!item.sealedOutputs?.length ||
              shownSecrets.has(shownKey(b.id, index))) && (
              <SecretOutputs
                batchId={b.id}
                index={index}
                names={item.sealedOutputs ?? []}
              />
            )}
            {proposed && !!item.secretOutputs?.length && (
              <p className="hint">
                Its {item.secretOutputs.join(", ")} comes back sealed to this
                device, and can be shown once, here.
              </p>
            )}
          </li>
        ))}
      </ol>
      {b.error && (
        <p role="alert" className="operations-detail">
          {b.error}
        </p>
      )}
      {proposed && (
        <>
          {destructive > 0 && (
            <p role="note" className="operations-banner">
              {destructive === 1
                ? "One of these is destructive: it deletes, merges, ends sessions or reworks many records."
                : `${destructive} of these are destructive: they delete, merge, end sessions or rework many records.`}
            </p>
          )}
          <p className="hint">
            {irreversible ? `${irreversible} of these can't be undone. ` : ""}
            Applying sends them to {b.resourceName}
            {operations
              ? ", once each. Secret fields are sealed in this browser first: only the app can open them."
              : ". Items decided elsewhere since report “already done” or “conflict” and change nothing."}
          </p>
          {!!missing.length && (
            <p className="hint">Type the secret fields to apply.</p>
          )}
          {preparing && <p className="hint">{preparing}</p>}
          {!passkeysSupported() ? (
            <p className="hint">This browser can't use passkeys here.</p>
          ) : !passkeys?.length ? (
            <p className="hint">
              Add a passkey in Settings first: applying needs one.
            </p>
          ) : null}
          <div className="operations-buttons">
            <button
              type="button"
              className="primary"
              disabled={busy || !passkeys?.length || !current}
              onClick={() => void apply()}
            >
              {busy
                ? "Waiting for the passkey…"
                : `Apply ${sent.length} with passkey${counts.length ? ` (${counts.join(", ")})` : ""}`}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void discard()}
            >
              Discard
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </li>
  );
}
