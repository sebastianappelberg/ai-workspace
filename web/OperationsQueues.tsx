import { useEffect, useState } from "react";
import type { Project } from "../shared/types.ts";
import type {
  OpsActivity,
  OpsBatchView,
  QueueItem,
  QueueSource,
} from "../shared/operations.ts";
import { api } from "./ui.tsx";
import {
  fresh,
  passkeyError,
  passkeysSupported,
  prepareApply,
  signWithPasskey,
  type Prepared,
} from "./passkeys.ts";
import type { PasskeyState } from "./Passkeys.tsx";

function ago(at?: string) {
  if (!at) return "never";
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000));
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(at).toLocaleDateString();
}
const itemWords: Record<OpsBatchView["items"][number]["status"], string> = {
  pending: "Not sent yet",
  left: "Left queued",
  done: "Done",
  already_done: "Already done",
  conflict: "Conflict",
  failed: "Failed",
};
const batchWords: Record<OpsBatchView["status"], string> = {
  proposed: "Waiting for Apply",
  approved: "Applied, waiting for the runner",
  running: "Running",
  done: "Done",
  partial: "Partly done",
  failed: "Failed",
  discarded: "Discarded",
  expired: "Expired without being applied",
};
const batchClass: Partial<Record<OpsBatchView["status"], string>> = {
  done: "ok",
  partial: "degraded",
  failed: "down",
};
function queueNotice(source: QueueSource) {
  switch (source.state) {
    case "unavailable":
      return `Queues from ${source.name} have been unavailable since ${new Date(source.since!).toLocaleString()}: ${source.message ?? ""}. What's shown is from ${ago(source.okAt)}.`;
    case "stale":
      return `Queues from ${source.name} were last collected ${ago(source.okAt)}.`;
    case "blocked":
      return `Queues from ${source.name} wait on the connection: ${source.message ?? "see Connections"}.`;
    case "paused":
      return `${source.name} is paused, so its queues aren't being collected.`;
    case "waiting":
      return `Queues from ${source.name} haven't been collected yet.`;
    default:
      return undefined;
  }
}
/** Whether the owner can sign here, and with which passkeys. */
export function usePasskeys() {
  const [state, setState] = useState<PasskeyState>();
  useEffect(() => {
    void api<PasskeyState>("/passkeys").then(setState, () => undefined);
  }, []);
  return state?.passkeys;
}
/**
 * One batch: what it would do, then what it did. Applying it signs exactly
 * the actions listed with the owner's passkey; the runner checks that
 * signature over what it's about to send before sending anything.
 */
export function BatchCard({
  batch: b,
  passkeys,
  open,
  changed,
}: {
  batch: OpsBatchView;
  passkeys?: { credentialId: string }[];
  open: (sessionId: string) => void;
  changed: () => void;
}) {
  const [prepared, setPrepared] = useState<Prepared>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const proposed = b.status === "proposed";
  useEffect(() => {
    if (!proposed || !passkeysSupported()) return;
    const ready = () => void prepareApply(b).then(setPrepared);
    ready();
    const timer = setInterval(ready, 4 * 60_000);
    return () => clearInterval(timer);
  }, [b.id, proposed]);
  const sent = b.items.filter((item) => item.action !== "leave");
  const irreversible = sent.filter((item) => !item.reversible).length;
  const apply = async () => {
    setBusy(true);
    setError("");
    try {
      if (!fresh(prepared))
        throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(
        prepared!,
        (passkeys ?? []).map((p) => p.credentialId),
      );
      await api(`/operations/batches/${b.id}/apply`, "POST", {
        expiresAt: prepared!.expiresAt,
        assertion,
      });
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
  return (
    <li className="operations-batch" aria-label={`Batch on ${b.queueTitle}`}>
      <div className="operations-row">
        <strong>
          {sent.length} {sent.length === 1 ? "decision" : "decisions"} on{" "}
          {b.queueTitle}
        </strong>
        <span className={`operations-state ${batchClass[b.status] ?? ""}`}>
          {batchWords[b.status]}
        </span>
        <small>
          {b.proposedBy.kind === "workspace" ? (
            <>
              Proposed by{" "}
              <button
                type="button"
                className="link"
                onClick={() =>
                  b.proposedBy.kind === "workspace" &&
                  open(b.proposedBy.sessionId)
                }
              >
                Workspace
              </button>
            </>
          ) : (
            "Proposed by you"
          )}{" "}
          · {ago(b.createdAt)}
        </small>
      </div>
      <ol className="operations-batch-items">
        {b.items.map((item, index) => (
          <li key={`${item.itemId}:${index}`}>
            <div className="operations-row">
              <span>{item.title}</span>
              <strong>
                {item.action === "leave"
                  ? "Leave queued"
                  : (item.actionLabel ?? item.action)}
              </strong>
              {item.action !== "leave" && !item.reversible && (
                <small>Can't be undone</small>
              )}
              {!proposed && (
                <small
                  className={
                    item.status === "failed" || item.status === "conflict"
                      ? "error-text"
                      : ""
                  }
                >
                  {itemWords[item.status]}
                  {item.message && `: ${item.message}`}
                </small>
              )}
            </div>
            {item.reason && (
              <div className="operations-detail">
                {b.proposedBy.kind === "workspace"
                  ? "Workspace's reason: "
                  : "Reason: "}
                {item.reason}
              </div>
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
          <p className="hint">
            {irreversible ? `${irreversible} of these can't be undone. ` : ""}
            Applying sends them to {b.connectionName}. Items decided elsewhere
            since report “already done” or “conflict” and change nothing.
          </p>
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
              disabled={busy || !passkeys?.length || !prepared}
              onClick={() => void apply()}
            >
              {busy ? "Waiting for the passkey…" : "Apply with passkey"}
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
function ItemRow({
  item,
  choice,
  choose,
}: {
  item: QueueItem;
  choice: string;
  choose: (action: string) => void;
}) {
  const [details, setDetails] = useState(false);
  return (
    <li>
      <div className="operations-row">
        <strong>{item.title}</strong>
        <select
          aria-label={`Decision for ${item.title}`}
          value={choice}
          onChange={(event) => choose(event.target.value)}
        >
          <option value="">No decision</option>
          <option value="leave">Leave queued</option>
          {item.actions.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
              {a.reversible ? "" : " (can't be undone)"}
            </option>
          ))}
        </select>
        {!!item.sections.length && (
          <button type="button" onClick={() => setDetails((v) => !v)}>
            {details ? "Hide details" : "Details"}
          </button>
        )}
      </div>
      {(item.summary || !!item.fields.length) && (
        <div className="operations-detail">
          {[item.summary, ...item.fields.map((f) => `${f.label}: ${f.value}`)]
            .filter(Boolean)
            .join(" · ")}
        </div>
      )}
      {details && (
        <div className="operations-sections">
          {item.sections.map((section, index) => (
            <dl key={index} aria-label={section.title}>
              <h4>{section.title}</h4>
              {section.fields.map((f, n) => (
                <div key={n}>
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
          ))}
        </div>
      )}
    </li>
  );
}
/**
 * A project's queues: open items as last collected, and decisions on them.
 * Choosing decisions makes a batch; nothing is sent until it's applied.
 */
export function Queues({
  project,
  sources,
  batches,
  open,
  changed,
}: {
  project: Project;
  sources: QueueSource[];
  batches: OpsBatchView[];
  open: (sessionId: string) => void;
  changed: () => void;
}) {
  const [items, setItems] = useState<QueueItem[]>(),
    [error, setError] = useState(""),
    [choices, setChoices] = useState<Record<string, string>>({}),
    [reason, setReason] = useState("");
  const passkeys = usePasskeys();
  const stamp = sources.map((s) => s.okAt).join();
  useEffect(() => {
    void api<{ items: QueueItem[] }>(
      `/projects/${project.id}/operations/queues?limit=500`,
    ).then(
      (page) => {
        setItems(page.items);
        setError("");
      },
      (e) => setError((e as Error).message),
    );
  }, [project.id, stamp]);
  const key = (item: QueueItem) =>
    `${item.connectionId}\u0000${item.queue}\u0000${item.id}`;
  const propose = async (connectionId: string, queue: string) => {
    const chosen = (items ?? []).filter(
      (item) =>
        item.connectionId === connectionId &&
        item.queue === queue &&
        choices[key(item)],
    );
    try {
      await api(`/projects/${project.id}/operations/batches`, "POST", {
        connectionId,
        queue,
        requestId: crypto.randomUUID(),
        items: chosen.map((item) => ({
          itemId: item.id,
          action: choices[key(item)],
          ...(reason.trim() && { reason: reason.trim() }),
        })),
      });
      setChoices({});
      setReason("");
      setError("");
      changed();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const refresh = (connectionId: string) =>
    api(`/connections/${connectionId}/queues/refresh`, "POST").then(
      changed,
      (e) => setError((e as Error).message),
    );
  const waiting = batches.filter((b) =>
    ["proposed", "approved", "running"].includes(b.status),
  );
  const finished = batches.filter((b) => !waiting.includes(b));
  return (
    <section className="operations-queues" aria-label="Queues">
      <h2>Queues</h2>
      {sources.map((source) => {
        const text = queueNotice(source);
        return text ? (
          <p
            key={source.connectionId}
            role="status"
            className="operations-banner"
          >
            {text}
          </p>
        ) : null;
      })}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {!!waiting.length && (
        <section aria-label="Batches waiting">
          <h3>Waiting</h3>
          <ul className="operations-list">
            {waiting.map((b) => (
              <BatchCard
                key={b.id}
                batch={b}
                passkeys={passkeys}
                open={open}
                changed={changed}
              />
            ))}
          </ul>
        </section>
      )}
      {sources.flatMap((source) =>
        source.queues.map((queue) => {
          const listed = (items ?? []).filter(
            (item) =>
              item.connectionId === source.connectionId &&
              item.queue === queue.id,
          );
          const chosen = listed.filter((item) => choices[key(item)]).length;
          return (
            <section
              key={`${source.connectionId}:${queue.id}`}
              className="operations-queue"
              aria-label={queue.title}
            >
              <div className="operations-row">
                <h3>{queue.title}</h3>
                <small>
                  {queue.open} open
                  {queue.collected < queue.open &&
                    `, ${queue.collected} shown`}{" "}
                  · {source.name} · collected {ago(source.okAt)}
                </small>
                <button
                  type="button"
                  onClick={() => void refresh(source.connectionId)}
                >
                  Refresh
                </button>
              </div>
              {items === undefined ? (
                <p className="hint">Loading…</p>
              ) : !listed.length ? (
                <p className="hint">Nothing open.</p>
              ) : (
                <ul
                  className="operations-list"
                  aria-label={`Items in ${queue.title}`}
                >
                  {listed.map((item) => (
                    <ItemRow
                      key={item.id}
                      item={item}
                      choice={choices[key(item)] ?? ""}
                      choose={(action) =>
                        setChoices((all) => ({ ...all, [key(item)]: action }))
                      }
                    />
                  ))}
                </ul>
              )}
              {queue.collected < queue.open && (
                <p className="hint">
                  And {queue.open - queue.collected} more the workbench didn't
                  collect.
                </p>
              )}
              {chosen > 0 && (
                <form
                  className="operations-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void propose(source.connectionId, queue.id);
                  }}
                >
                  <label>
                    Reason (optional)
                    <input
                      value={reason}
                      maxLength={500}
                      onChange={(event) => setReason(event.target.value)}
                    />
                  </label>
                  <div className="operations-buttons">
                    <button type="submit" className="primary">
                      Review {chosen} {chosen === 1 ? "decision" : "decisions"}
                    </button>
                  </div>
                </form>
              )}
            </section>
          );
        }),
      )}
      {!!finished.length && (
        <section aria-label="Batch history">
          <h3>History</h3>
          <ul className="operations-list">
            {finished.map((b) => (
              <BatchCard
                key={b.id}
                batch={b}
                passkeys={passkeys}
                open={open}
                changed={changed}
              />
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
export function Activity({ activity }: { activity: OpsActivity[] }) {
  if (!activity.length) return null;
  return (
    <section aria-label="Activity">
      <h2>Activity</h2>
      <ul className="operations-list operations-activity">
        {activity.map((a) => (
          <li key={a.id}>
            <div className="operations-row">
              <span>{a.title}</span>
              <small>
                <time dateTime={a.at} title={new Date(a.at).toLocaleString()}>
                  {ago(a.at)}
                </time>
              </small>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
