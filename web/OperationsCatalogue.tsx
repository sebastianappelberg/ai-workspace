import { useEffect, useState } from "react";
import type { Project } from "../shared/types.ts";
import type {
  CatalogueSource,
  FieldError,
  OperationFieldSpec,
  OperationSpec,
  ConnectionApprovalView,
  OpsReadView,
  SealKey,
} from "../contract/operations.ts";
import { catalogueStamp } from "../contract/operations.ts";
import { api, ApiError } from "./ui.tsx";
import { ago, BatchCard, forgetShownSecrets } from "./OperationsBatch.tsx";
import { usePasskeys } from "./OperationsQueues.tsx";
import { initial, inputOf, type Values } from "./operation-input.ts";

type Listed = CatalogueSource & {
  sealKey?: SealKey;
  operations: OperationSpec[];
};
type Basket = {
  key: string;
  resourceId: string;
  operation: string;
  title: string;
  input: Record<string, unknown>;
  reason?: string;
}[];

function notice(source: CatalogueSource) {
  switch (source.state) {
    case "unavailable":
      return `Actions from ${source.name} have been unavailable since ${new Date(source.since!).toLocaleString()}: ${source.message ?? ""}. What's shown is from ${ago(source.okAt)}.`;
    case "stale":
      return `Actions from ${source.name} were last read ${ago(source.okAt)}.`;
    case "blocked":
      return `Actions from ${source.name} wait on the connection: ${source.message ?? "see Connections"}.`;
    case "paused":
      return `${source.name} is paused, so nothing can be run on it.`;
    case "waiting":
      return `${source.name}'s actions haven't been read yet.`;
    default:
      return undefined;
  }
}
const label = (f: OperationFieldSpec) => f.title ?? f.name;
function Field({
  field: f,
  value,
  set,
  error,
}: {
  field: OperationFieldSpec;
  value: Values[string] | undefined;
  set: (value: Values[string]) => void;
  error?: string;
}) {
  const hint = f.description && <small className="hint">{f.description}</small>;
  const problem = error && (
    <small role="alert" className="error-text">
      {error}
    </small>
  );
  if ("secret" in f && f.secret)
    return (
      <div className="operations-field">
        <span>
          {label(f)}
          {f.required ? "" : " (optional)"}
        </span>
        <small className="hint">
          Secret: you type it when applying, and only the app can read it.
        </small>
        {problem}
      </div>
    );
  if (f.kind === "boolean")
    return (
      <div className="operations-field">
        <label className="operations-check">
          <input
            type="checkbox"
            checked={!!value}
            onChange={(event) => set(event.target.checked)}
          />
          {label(f)}
        </label>
        {hint}
        {problem}
      </div>
    );
  if (f.kind === "array" && f.items.kind === "enum") {
    const chosen = (value as string[] | undefined) ?? [];
    return (
      <fieldset className="operations-field">
        <legend>
          {label(f)}
          {f.required ? "" : " (optional)"}
        </legend>
        {f.items.values.map((option) => (
          <label key={String(option)} className="operations-check">
            <input
              type="checkbox"
              checked={chosen.includes(String(option))}
              onChange={(event) =>
                set(
                  event.target.checked
                    ? [...chosen, String(option)]
                    : chosen.filter((c) => c !== String(option)),
                )
              }
            />
            {String(option)}
          </label>
        ))}
        {hint}
        {problem}
      </fieldset>
    );
  }
  return (
    <label className="operations-field">
      <span>
        {label(f)}
        {f.required ? "" : " (optional)"}
      </span>
      {f.kind === "enum" ? (
        <select
          value={(value as string) ?? ""}
          onChange={(event) => set(event.target.value)}
        >
          {(!f.required || value === undefined) && <option value="">—</option>}
          {f.values.map((option) => (
            <option key={String(option)} value={String(option)}>
              {String(option)}
            </option>
          ))}
        </select>
      ) : f.kind === "array" ? (
        <textarea
          rows={3}
          placeholder="One per line"
          value={((value as string[] | undefined) ?? []).join("\n")}
          onChange={(event) => set(event.target.value.split("\n"))}
        />
      ) : (
        <input
          type={
            f.kind === "integer" || f.kind === "number"
              ? "number"
              : f.kind === "string" && f.format === "date"
                ? "date"
                : f.kind === "string" && f.format === "uri"
                  ? "url"
                  : "text"
          }
          {...((f.kind === "integer" || f.kind === "number") && {
            step: f.kind === "integer" ? 1 : "any",
            min: f.minimum,
            max: f.maximum,
          })}
          {...(f.kind === "string" && {
            maxLength: f.maxLength,
            placeholder:
              f.format === "date-time" ? "2026-11-08T12:00:00Z" : undefined,
          })}
          value={(value as string) ?? ""}
          onChange={(event) => set(event.target.value)}
        />
      )}
      {hint}
      {problem}
    </label>
  );
}
/** One operation, opened: its form, and a read's answer or a write's next step. */
function OperationForm({
  project,
  resourceId,
  op,
  add,
}: {
  project: Project;
  resourceId: string;
  op: OperationSpec;
  add: (input: Record<string, unknown>, reason?: string) => void;
}) {
  const [values, setValues] = useState<Values>(() => initial(op.fields)),
    [reason, setReason] = useState(""),
    [fields, setFields] = useState<FieldError[]>([]),
    [error, setError] = useState(""),
    [read, setRead] = useState<OpsReadView>(),
    [running, setRunning] = useState(false);
  const write = op.kind === "write";
  const run = async () => {
    setRunning(true);
    setError("");
    setFields([]);
    setRead(undefined);
    try {
      let r = await api<OpsReadView>(
        `/projects/${project.id}/operations/reads`,
        "POST",
        { resourceId, operation: op.id, input: inputOf(op.fields, values) },
      );
      for (
        let tries = 0;
        r.status === "queued" || r.status === "running";
        tries++
      ) {
        if (tries > 60)
          throw new Error("The runner hasn't answered yet. Try again soon.");
        await new Promise((done) => setTimeout(done, 700));
        r = await api<OpsReadView>(`/operations/reads/${r.id}`);
      }
      setRead(r);
      if (r.errors) setFields(r.errors);
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.fields) setFields(e.fields);
    } finally {
      setRunning(false);
    }
  };
  const fieldError = (name: string) =>
    fields.find((f) => f.field === name)?.message;
  return (
    <form
      className="operations-form"
      aria-label={op.title}
      onSubmit={(event) => {
        event.preventDefault();
        if (write) {
          add(inputOf(op.fields, values), reason.trim() || undefined);
          setValues(initial(op.fields));
          setReason("");
        } else void run();
      }}
    >
      {op.description && <p className="hint">{op.description}</p>}
      {op.fields.map((f) => (
        <Field
          key={f.name}
          field={f}
          value={values[f.name]}
          set={(value) => setValues((all) => ({ ...all, [f.name]: value }))}
          error={fieldError(f.name)}
        />
      ))}
      {write && (
        <label className="operations-field">
          <span>Reason (optional)</span>
          <input
            value={reason}
            maxLength={500}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      )}
      {write && (op.destructive || !op.reversible) && (
        <p className="hint">
          {op.destructive
            ? "Destructive: it deletes, merges, ends sessions or reworks many records."
            : ""}
          {op.destructive && !op.reversible ? " " : ""}
          {!op.reversible ? "It can't be undone." : ""}
        </p>
      )}
      <div className="operations-buttons">
        <button type="submit" className="primary" disabled={running}>
          {write ? "Add to batch" : running ? "Running…" : "Run"}
        </button>
      </div>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {read?.status === "failed" && (
        <p role="alert" className="error-text">
          {read.error}
        </p>
      )}
      {read?.output && (
        <pre className="operations-output" aria-label={`Output of ${op.title}`}>
          {JSON.stringify(read.output, null, 2)}
        </pre>
      )}
    </form>
  );
}
/**
 * What a project's apps offer to be done. Reads run here and their answers
 * show at once; writes gather into a batch that's sent only once applied.
 */
export function Catalogue({
  project,
  sources,
  batches,
  batchId,
  open,
  changed,
}: {
  project: Project;
  sources: CatalogueSource[];
  batches: ConnectionApprovalView[];
  batchId?: string;
  open: (sessionId: string) => void;
  changed: () => void;
}) {
  const [listed, setListed] = useState<Listed[]>(),
    [error, setError] = useState(""),
    [filter, setFilter] = useState(""),
    [opened, setOpened] = useState<string>(),
    [basket, setBasket] = useState<Basket>([]);
  const passkeys = usePasskeys();
  // Secret outputs opened here are forgotten once the owner leaves the view.
  useEffect(() => forgetShownSecrets, []);
  const stamp = catalogueStamp(sources);
  useEffect(() => {
    void api<{ resources: Listed[] }>(
      `/projects/${project.id}/operations/catalogue`,
    ).then(
      (value) => {
        setListed(value.resources);
        setError("");
      },
      (e) => setError((e as Error).message),
    );
  }, [project.id, stamp]);
  const refresh = (resourceId: string) =>
    api(`/resources/${resourceId}/queues/refresh`, "POST").then(changed, (e) =>
      setError((e as Error).message),
    );
  const propose = async (resourceId: string) => {
    const items = basket.filter((b) => b.resourceId === resourceId);
    try {
      await api(`/projects/${project.id}/operations/batches`, "POST", {
        resourceId,
        requestId: crypto.randomUUID(),
        items: items.map((b) => ({
          operation: b.operation,
          input: b.input,
          ...(b.reason && { reason: b.reason }),
        })),
      });
      setBasket((all) => all.filter((b) => b.resourceId !== resourceId));
      setError("");
      changed();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const words = filter.trim().toLowerCase();
  const waiting = batches.filter((b) =>
    ["proposed", "approved", "running"].includes(b.status),
  );
  const finished = batches.filter((b) => !waiting.includes(b));
  const sealKeyOf = (resourceId: string) =>
    listed?.find((c) => c.resourceId === resourceId)?.sealKey;
  const card = (b: ConnectionApprovalView) => (
    <BatchCard
      key={b.id}
      batch={b}
      focused={b.id === batchId}
      passkeys={passkeys}
      sealKey={sealKeyOf(b.resourceId)}
      open={open}
      changed={changed}
    />
  );
  return (
    <section className="operations-catalogue" aria-label="Actions">
      <h2>Actions</h2>
      {sources.map((source) => {
        const text = notice(source);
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
        <section aria-label="Actions waiting">
          <h3>Waiting</h3>
          <ul className="operations-list">{waiting.map(card)}</ul>
        </section>
      )}
      <input
        type="search"
        aria-label="Filter actions"
        placeholder="Filter actions"
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
      {listed === undefined ? (
        <p className="hint">Loading…</p>
      ) : (
        listed.map((c) => {
          const shown = c.operations.filter(
            (op) =>
              !words ||
              `${op.title} ${op.id} ${op.group ?? ""} ${op.description ?? ""}`
                .toLowerCase()
                .includes(words),
          );
          const groups = [...new Set(shown.map((op) => op.group ?? ""))];
          const gathered = basket.filter((b) => b.resourceId === c.resourceId);
          return (
            <section
              key={c.resourceId}
              className="operations-queue"
              aria-label={`Actions of ${c.name}`}
            >
              <div className="operations-row">
                <h3>{c.name}</h3>
                <small>
                  {c.operations.length} actions
                  {!c.described && <> · read {ago(c.okAt)}</>}
                </small>
                {/* Listed by its integration: there's nothing to read again. */}
                {!c.described && (
                  <div className="operations-actions">
                    <button
                      type="button"
                      onClick={() => void refresh(c.resourceId)}
                    >
                      Refresh
                    </button>
                  </div>
                )}
              </div>
              {!shown.length && (
                <p className="hint">
                  {c.operations.length ? "Nothing matches." : "None offered."}
                </p>
              )}
              {groups.map((group) => (
                <div key={group} className="operations-group">
                  {group && <h4>{group}</h4>}
                  <ul className="operations-list" aria-label={group || c.name}>
                    {shown
                      .filter((op) => (op.group ?? "") === group)
                      .map((op) => {
                        const key = `${c.resourceId}\u0000${op.id}`;
                        return (
                          <li key={op.id}>
                            <div className="operations-row">
                              <strong>{op.title}</strong>
                              <small>
                                {op.kind === "read" ? "Read" : "Write"}
                              </small>
                              {op.destructive && (
                                <small className="operations-state down">
                                  Destructive
                                </small>
                              )}
                              {op.external && (
                                <small>Acts outside the app</small>
                              )}
                              {op.kind === "write" && !op.reversible && (
                                <small>Can't be undone</small>
                              )}
                              <div className="operations-actions">
                                {op.unavailable ? (
                                  <small className="hint">
                                    Can't be shown: {op.unavailable}
                                  </small>
                                ) : (
                                  <button
                                    type="button"
                                    aria-expanded={opened === key}
                                    onClick={() =>
                                      setOpened((v) =>
                                        v === key ? undefined : key,
                                      )
                                    }
                                  >
                                    {opened === key ? "Close" : "Open"}
                                  </button>
                                )}
                              </div>
                            </div>
                            {opened === key && !op.unavailable && (
                              <OperationForm
                                project={project}
                                resourceId={c.resourceId}
                                op={op}
                                add={(input, reason) =>
                                  setBasket((all) => [
                                    ...all,
                                    {
                                      key: crypto.randomUUID(),
                                      resourceId: c.resourceId,
                                      operation: op.id,
                                      title: op.title,
                                      input,
                                      ...(reason && { reason }),
                                    },
                                  ])
                                }
                              />
                            )}
                          </li>
                        );
                      })}
                  </ul>
                </div>
              ))}
              {!!gathered.length && (
                <div className="operations-form" aria-label="Batch to review">
                  <ol className="operations-batch-items">
                    {gathered.map((b) => (
                      <li key={b.key}>
                        <div className="operations-row">
                          <span>{b.title}</span>
                          <small>
                            {Object.entries(b.input)
                              .map(
                                ([k, v]) =>
                                  `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
                              )
                              .join(" · ")}
                          </small>
                          <div className="operations-actions">
                            <button
                              type="button"
                              onClick={() =>
                                setBasket((all) =>
                                  all.filter((x) => x.key !== b.key),
                                )
                              }
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                  <div className="operations-buttons">
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void propose(c.resourceId)}
                    >
                      Review {gathered.length}{" "}
                      {gathered.length === 1 ? "write" : "writes"}
                    </button>
                  </div>
                </div>
              )}
            </section>
          );
        })
      )}
      {!!finished.length && (
        <section aria-label="Actions history">
          <h3>History</h3>
          <ul className="operations-list">{finished.map(card)}</ul>
        </section>
      )}
    </section>
  );
}
