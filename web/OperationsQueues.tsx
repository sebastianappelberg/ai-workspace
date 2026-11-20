import { useEffect, useState } from "react";
import type { Project } from "../shared/types.ts";
import type {
  OpsActivity,
  ConnectionApprovalView,
  QueueItem,
  QueueSource,
} from "../contract/operations.ts";
export { BatchCard };
import { api } from "./ui.tsx";
import type { PasskeyState } from "./Passkeys.tsx";
import { ago, BatchCard } from "./OperationsBatch.tsx";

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
        <div className="operations-actions">
          {!!item.sections.length && (
            <button type="button" onClick={() => setDetails((v) => !v)}>
              {details ? "Hide details" : "Details"}
            </button>
          )}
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
        </div>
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
  batchId,
  open,
  changed,
}: {
  project: Project;
  sources: QueueSource[];
  batches: ConnectionApprovalView[];
  batchId?: string;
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
    `${item.resourceId}\u0000${item.queue}\u0000${item.id}`;
  const propose = async (resourceId: string, queue: string) => {
    const chosen = (items ?? []).filter(
      (item) =>
        item.resourceId === resourceId &&
        item.queue === queue &&
        choices[key(item)],
    );
    try {
      await api(`/projects/${project.id}/operations/batches`, "POST", {
        resourceId,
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
  const refresh = (resourceId: string) =>
    api(`/resources/${resourceId}/queues/refresh`, "POST").then(changed, (e) =>
      setError((e as Error).message),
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
            key={source.resourceId}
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
                focused={b.id === batchId}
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
              item.resourceId === source.resourceId && item.queue === queue.id,
          );
          const chosen = listed.filter((item) => choices[key(item)]).length;
          return (
            <section
              key={`${source.resourceId}:${queue.id}`}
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
                <div className="operations-actions">
                  <button
                    type="button"
                    onClick={() => void refresh(source.resourceId)}
                  >
                    Refresh
                  </button>
                </div>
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
                    void propose(source.resourceId, queue.id);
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
                focused={b.id === batchId}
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
              <small className="operations-actions">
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
