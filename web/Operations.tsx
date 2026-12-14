import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutomationView, Project, RunView } from "../shared/types.ts";
import type {
  ResourceStatus,
  ResourceView,
  LogLine,
  LogSeverity,
  LogSource,
  OperationsHealth,
  OperationsOverview,
  OperationsSignal,
  RunnerState,
} from "../contract/operations.ts";
import {
  destinationOf,
  logFloors,
  logLevelName,
} from "../contract/operations.ts";
import { api } from "./ui.tsx";
import { Activity, Queues } from "./OperationsQueues.tsx";
import { Deployments, ProductionCard } from "./OperationsDeployments.tsx";
import { Catalogue } from "./OperationsCatalogue.tsx";
import { Automations } from "./Automations.tsx";
import type { AutomationModelOptions } from "./Models.tsx";
import {
  appIntegration,
  describe,
  areaName,
  integrationName,
  resourceTypeName,
} from "../integrations/index.ts";

const healthWords: Record<OperationsHealth, string> = {
  ok: "Production healthy",
  attention: "Production needs attention",
  stale: "Production data is stale",
};
/** A project's production health beside its name; nothing without resources. */
export function OperationsDot({ health }: { health?: OperationsHealth }) {
  if (!health) return null;
  return (
    <span
      className={`operations-dot health-${health}`}
      role="img"
      aria-label={healthWords[health]}
      title={healthWords[health]}
    />
  );
}
const signalWords: Record<OperationsSignal["state"], string> = {
  ok: "OK",
  degraded: "Degraded",
  down: "Down",
  unknown: "Not checked yet",
  stale: "Stale",
  blocked: "Blocked",
};
const statusWords: Record<ResourceStatus, string> = {
  awaiting_key: "Creating its key",
  awaiting_deploy: "Waiting for the deploy",
  connected: "Connected",
  needs_sign_in: "Signature refused",
  clock_skew: "App's clock looks wrong",
  failing: "Failing",
  paused: "Paused",
};
const statusClass: Record<ResourceStatus, string> = {
  awaiting_key: "",
  awaiting_deploy: "",
  connected: "ok",
  needs_sign_in: "blocked",
  clock_skew: "blocked",
  failing: "down",
  paused: "",
};
function ago(at?: string, moment = Date.now()) {
  if (!at) return "never";
  const seconds = Math.max(0, Math.round((moment - Date.parse(at)) / 1000));
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(at).toLocaleDateString();
}
function RunnerBanner({ runner }: { runner: RunnerState }) {
  if (runner.status === "online") return null;
  return (
    <p role="status" className="operations-banner">
      {runner.status === "never"
        ? "Monitoring hasn't started: the operations runner has never reported in."
        : runner.status === "outdated"
          ? "Monitoring paused: the operations runner and the workbench need the same version."
          : `Monitoring paused: the operations runner has been offline since ${new Date(runner.seenAt!).toLocaleString()}. This says nothing about your app.`}
    </p>
  );
}
function Signals({ overview }: { overview: OperationsOverview }) {
  if (!overview.signals.length)
    return (
      <p className="hint">
        {overview.resources.length
          ? "Nothing has been observed yet."
          : "Nothing is monitored yet. Add a site check or make the app operable below."}
      </p>
    );
  return (
    <ul className="operations-list" aria-label="Production signals">
      {overview.signals.map((s) => (
        <li key={`${s.resourceId}:${s.checkId}`}>
          <div className="operations-row">
            <strong>{s.label}</strong>
            <div className="operations-actions">
              <small>
                {s.resourceName} · checked {ago(s.observedAt)}
                {s.uptime24h !== undefined &&
                  ` · ${(s.uptime24h * 100).toFixed(s.uptime24h === 1 ? 0 : 1)}% in 24 h`}
              </small>
              <span className={`operations-state ${s.state}`}>
                {signalWords[s.state]}
              </span>
            </div>
          </div>
          {(s.output || s.value !== undefined) && (
            <div className="operations-detail">
              {[
                s.output,
                s.value !== undefined &&
                  `${s.value}${s.unit ? ` ${s.unit}` : ""}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
function ResourceRow({
  resource: c,
  projectId,
  open,
  act,
}: {
  resource: ResourceView;
  projectId: string;
  open: (sessionId: string) => void;
  act: (path: string, method: string, body?: unknown) => Promise<boolean>;
}) {
  const [address, setAddress] = useState(c.baseUrl ?? ""),
    [editing, setEditing] = useState(false);
  const contract = c.adapter === appIntegration;
  const platform = !!c.platform;
  // A platform's resource with its account, as wherever the owner decides.
  const label = destinationOf(c, describe(c.adapter)?.resources);
  return (
    <li>
      <div className="operations-row">
        <strong>{label}</strong>
        <small>
          {platform
            ? `${integrationName(c.adapter)} ${resourceTypeName(c.type)}`
            : contract
              ? "App contract"
              : "Site check"}
          {c.origin === "discovered" && " · found by itself"}
        </small>
        <div className="operations-actions">
          {c.sessionId && (
            <button type="button" onClick={() => open(c.sessionId!)}>
              Open session
            </button>
          )}
          {!platform && (
            <>
              <button
                type="button"
                disabled={c.testing || !c.baseUrl || c.status === "paused"}
                onClick={() => void act(`/resources/${c.id}/test`, "POST")}
              >
                {c.testing ? "Checking…" : "Check now"}
              </button>
              <button type="button" onClick={() => setEditing((v) => !v)}>
                Change address
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() =>
              void act(`/resources/${c.id}/paused`, "PUT", {
                paused: c.status !== "paused",
              })
            }
          >
            {c.status === "paused" ? "Resume" : "Pause"}
          </button>
          <button
            type="button"
            aria-label={`Remove ${label}`}
            onClick={() => {
              if (confirm(`Stop monitoring ${label} and forget its history?`))
                void act(
                  `/projects/${projectId}/operations/resources/${c.id}`,
                  "DELETE",
                );
            }}
          >
            Remove
          </button>
          <span className={`operations-state ${statusClass[c.status]}`}>
            {statusWords[c.status]}
          </span>
        </div>
      </div>
      <div className="operations-detail">
        {platform
          ? [
              c.platform!.repository,
              // Only what's collected was ever checked.
              c.capabilities.length > 0 && `checked ${ago(c.platform!.okAt)}`,
            ]
              .filter(Boolean)
              .join(" · ")
          : c.baseUrl || "The session will record the address."}
        {c.lastSuccessAt && ` · last success ${ago(c.lastSuccessAt)}`}
        {c.contract?.app &&
          ` · ${c.contract.app}${c.contract.build ? ` ${c.contract.build}` : ""}, ${c.contract.format ?? "unknown format"}`}
      </div>
      {editing && (
        <form
          className="operations-row"
          onSubmit={(event) => {
            event.preventDefault();
            void act(`/resources/${c.id}/url`, "PUT", {
              url: address,
            }).then((done) => done && setEditing(false));
          }}
        >
          <input
            aria-label={`Address of ${c.name}`}
            value={address}
            onChange={(event) => setAddress(event.target.value)}
          />
          <button type="submit">Save</button>
        </form>
      )}
      {c.status === "awaiting_key" && (
        <div className="operations-detail">
          The session starts once the operations runner has made this project's
          key.
        </div>
      )}
      {c.status === "awaiting_deploy" && (
        <div className="operations-detail">
          It connects by itself once production answers correctly.
        </div>
      )}
      {c.lastError && (
        <div role="alert" className="operations-detail">
          {c.lastError}
        </div>
      )}
      {!!c.platform?.missing?.length && (
        <div className="operations-detail">
          The token can't read{" "}
          {c.platform.missing.map((m) => areaName(c.adapter, m)).join(", ")}, so
          that part is missing.
        </div>
      )}
      {c.contract?.conformance === "fail" && !!c.contract.problems?.length && (
        <ul
          className="operations-problems"
          aria-label={`Contract problems of ${c.name}`}
        >
          {c.contract.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {c.contract?.conformance === "pass" && (
        <div className="operations-detail">
          Passed the contract check {ago(c.contract.checkedAt)}.
        </div>
      )}
    </li>
  );
}
function AddProbe({
  add,
  cancel,
}: {
  add: (body: {
    url: string;
    name?: string;
    expectText?: string;
  }) => Promise<void>;
  cancel: () => void;
}) {
  const [url, setUrl] = useState(""),
    [expectText, setExpectText] = useState("");
  return (
    <form
      className="operations-form"
      onSubmit={(event) => {
        event.preventDefault();
        void add({
          url,
          ...(expectText.trim() && { expectText: expectText.trim() }),
        });
      }}
    >
      <label>
        Address to check
        <input
          autoFocus
          required
          placeholder="https://example.com/healthz"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
      </label>
      <label>
        Text a healthy page contains (optional)
        <input
          value={expectText}
          onChange={(event) => setExpectText(event.target.value)}
        />
      </label>
      <div className="operations-buttons">
        <button type="submit" className="primary">
          Add site check
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
function MakeOperable({
  project,
  adding,
  start,
  cancel,
}: {
  project: Project;
  /** For an app already connected: only this is new. */
  adding?: "logs" | "queues" | "operations";
  start: (body: {
    baseUrl?: string;
    sourceId?: string;
    requestId: string;
    adding?: "logs" | "queues" | "operations";
  }) => Promise<void>;
  cancel: () => void;
}) {
  const [baseUrl, setBaseUrl] = useState(""),
    [sourceId, setSourceId] = useState(project.sources[0]?.id),
    [requestId] = useState(() => crypto.randomUUID());
  return (
    <form
      className="operations-form"
      onSubmit={(event) => {
        event.preventDefault();
        void start({
          ...(baseUrl.trim() && { baseUrl: baseUrl.trim() }),
          sourceId,
          requestId,
          ...(adding && { adding }),
        });
      }}
    >
      {adding === "operations" ? (
        <p className="hint">
          A Build session adds actions to the app: what its admins can do, such
          as changing a setting or creating an account, each with a form. Reads
          run at once; nothing is ever written without your passkey, and secrets
          you type go sealed to the app alone.
        </p>
      ) : adding === "queues" ? (
        <p className="hint">
          A Build session adds queues to the app: the decisions it asks its
          admins to make, such as duplicates to merge, with the actions each
          allows. You review and deliver it as usual. Nothing is ever applied
          without your passkey.
        </p>
      ) : adding === "logs" ? (
        <p className="hint">
          A Build session adds a small log store and a logs endpoint to the app
          and tests them. You review and deliver it as usual. Once it's live,
          collecting starts within the hour, or at once if you press Check now.
        </p>
      ) : (
        <>
          <p className="hint">
            For an app on a server you run. A Build session adds small health
            and logs endpoints to the app and tests them. You review and deliver
            it as usual, and once it's live the workbench connects by itself,
            with no token to handle.
          </p>
          <label>
            Production address of the contract (optional, the session can work
            it out)
            <input
              placeholder="https://example.com/api/ops"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </label>
        </>
      )}
      {project.sources.length > 1 && (
        <label>
          Repository
          <select
            value={sourceId}
            onChange={(event) => setSourceId(event.target.value)}
          >
            {project.sources.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="operations-buttons">
        <button type="submit" className="primary">
          Start the session
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
const logRanges = {
  "": "All kept lines",
  hour: "Last hour",
  day: "Last 24 hours",
  week: "Last 7 days",
  custom: "Choose times…",
} as const;
const logRangeMs: Partial<Record<keyof typeof logRanges, number>> = {
  hour: 3600_000,
  day: 24 * 3600_000,
  week: 7 * 24 * 3600_000,
};
/** How much of a log the page holds, and asks for at a time. */
const logPageSize = 200;
const logsKept = 2_000;
/** Lines reach the workbench about every 30 seconds; this only shows them. */
const tailMs = 5_000;
const logTime = (at: string) => {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour12: false });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString()} ${time}`;
};
const lineClass = (line: LogLine) =>
  line.severity >= logFloors.error
    ? "error"
    : line.severity >= logFloors.warn
      ? "warn"
      : "";
function gapSize(from?: string, to?: string) {
  if (!from || !to) return "";
  const minutes = Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
  if (minutes < 1) return " (under a minute)";
  if (minutes < 120) return ` (about ${minutes} min)`;
  return ` (about ${Math.round(minutes / 60)} h)`;
}
function LogRow({ line }: { line: LogLine }) {
  if (line.gap)
    return (
      <li className="operations-log-gap" role="note">
        Lines are missing here: the app no longer had them
        {line.gapFrom &&
          ` from ${new Date(line.gapFrom).toLocaleString()}`} to{" "}
        {new Date(line.time).toLocaleString()}
        {gapSize(line.gapFrom, line.time)}.
      </li>
    );
  const attributes = Object.entries(line.attributes ?? {});
  return (
    <li className={lineClass(line)}>
      <time dateTime={line.time} title={new Date(line.time).toLocaleString()}>
        {logTime(line.time)}
      </time>
      <span className="operations-log-level">
        {line.severityText ?? logLevelName(line.severity)}
      </span>
      <span className="operations-log-body">
        {line.body}
        {attributes.map(([name, value]) => (
          <small key={name}>
            {" "}
            {name}={value}
          </small>
        ))}
      </span>
    </li>
  );
}
function logNotice(source: LogSource) {
  switch (source.state) {
    case "unavailable":
      return `Logs from ${source.name} have been unavailable since ${new Date(source.since!).toLocaleString()}. Earlier lines stay here, and collection resumes from where it stopped.`;
    case "stale":
      return `Logs from ${source.name} were last collected ${ago(source.okAt)}.`;
    case "blocked":
      return `Logs from ${source.name} wait on signing in: ${source.message ?? "see Resources"}.`;
    case "paused":
      return `${source.name} is paused, so its logs aren't being collected.`;
    case "waiting":
      return `Logs from ${source.name} haven't been collected yet.`;
    default:
      return undefined;
  }
}
/** Production logs only: development logs stay in their sessions. */
function Logs({
  project,
  sources,
}: {
  project: Project;
  sources: LogSource[];
}) {
  const [lines, setLines] = useState<LogLine[]>(),
    [older, setOlder] = useState(false),
    [error, setError] = useState(""),
    [typed, setTyped] = useState(""),
    [q, setQ] = useState(""),
    [severity, setSeverity] = useState<"" | LogSeverity>(""),
    [range, setRange] = useState<keyof typeof logRanges>(""),
    [from, setFrom] = useState(""),
    [to, setTo] = useState(""),
    [live, setLive] = useState(true);
  const list = useRef<HTMLDivElement>(null),
    following = useRef(true),
    // A page keeps its place when older lines load above it.
    above = useRef<number | undefined>(undefined),
    newest = useRef(0),
    // Which filter is showing, so an answer to an earlier one is dropped.
    showing = useRef(0);
  const until = range === "custom" ? to : "";
  const canTail = !until;
  const ask = (page: { before?: number; after?: number }) => {
    const query = new URLSearchParams({ limit: String(logPageSize) });
    if (q) query.set("q", q);
    if (severity) query.set("severity", severity);
    const since = logRangeMs[range];
    if (since) query.set("from", new Date(Date.now() - since).toISOString());
    if (range === "custom" && from)
      query.set("from", new Date(from).toISOString());
    if (until) query.set("to", new Date(until).toISOString());
    if (page.before) query.set("before", String(page.before));
    if (page.after !== undefined) query.set("after", String(page.after));
    return api<{ lines: LogLine[]; more: boolean }>(
      `/projects/${project.id}/operations/logs?${query}`,
    );
  };
  // Any change of filter starts over, and only the latest answer counts.
  useEffect(() => {
    const asked = ++showing.current;
    let retry: ReturnType<typeof setTimeout>;
    setLines(undefined);
    following.current = true;
    const load = () =>
      ask({}).then(
        (page) => {
          if (asked !== showing.current) return;
          setLines(page.lines);
          setOlder(page.more);
          newest.current = page.lines.at(-1)?.id ?? 0;
          setError("");
        },
        (e) => {
          if (asked !== showing.current) return;
          setError((e as Error).message);
          retry = setTimeout(load, tailMs);
        },
      );
    void load();
    return () => {
      clearTimeout(retry);
      if (asked === showing.current) showing.current++;
    };
  }, [project.id, q, severity, range, from, to]);
  useEffect(() => {
    if (!live || !canTail || lines === undefined) return;
    const asked = showing.current;
    const timer = setInterval(() => {
      ask({ after: newest.current }).then(
        (page) => {
          if (asked !== showing.current) return;
          setError("");
          // Two answers can overlap on a slow connection.
          const fresh = page.lines.filter((l) => l.id > newest.current);
          if (!fresh.length) return;
          newest.current = fresh.at(-1)!.id;
          setLines((known) => {
            const all = [...(known ?? []), ...fresh];
            if (all.length > logsKept) setOlder(true);
            return all.slice(-logsKept);
          });
        },
        (e) => {
          if (asked === showing.current) setError((e as Error).message);
        },
      );
    }, tailMs);
    return () => clearInterval(timer);
  }, [
    live,
    canTail,
    lines === undefined,
    project.id,
    q,
    severity,
    range,
    from,
  ]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (above.current !== undefined) {
      el.scrollTop = el.scrollHeight - above.current;
      above.current = undefined;
    } else if (following.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  const loadOlder = () => {
    const first = lines?.[0];
    if (!first) return;
    const asked = showing.current;
    ask({ before: first.id }).then(
      (page) => {
        if (asked !== showing.current) return;
        above.current = list.current
          ? list.current.scrollHeight - list.current.scrollTop
          : undefined;
        setLines((known) => [...page.lines, ...(known ?? [])]);
        setOlder(page.more);
      },
      (e) => {
        if (asked === showing.current) setError((e as Error).message);
      },
    );
  };
  const notices = sources.flatMap((source) => {
    const text = logNotice(source);
    return text ? [{ id: source.resourceId, text }] : [];
  });
  return (
    <section className="operations-logs" aria-label="Production logs">
      <h2>Production logs</h2>
      {notices.map((notice) => (
        <p key={notice.id} role="status" className="operations-banner">
          {notice.text}
        </p>
      ))}
      <form
        className="operations-log-filters"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          setQ(typed.trim());
        }}
      >
        <input
          type="search"
          aria-label="Search logs"
          placeholder="Search"
          value={typed}
          maxLength={200}
          onChange={(event) => {
            setTyped(event.target.value);
            if (!event.target.value) setQ("");
          }}
        />
        <select
          aria-label="Lowest level shown"
          value={severity}
          onChange={(event) =>
            setSeverity(event.target.value as "" | LogSeverity)
          }
        >
          <option value="">All levels</option>
          <option value="info">Info and above</option>
          <option value="warn">Warnings and errors</option>
          <option value="error">Errors only</option>
        </select>
        <select
          aria-label="Time range"
          value={range}
          onChange={(event) =>
            setRange(event.target.value as keyof typeof logRanges)
          }
        >
          {Object.entries(logRanges).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        {range === "custom" && (
          <>
            <label>
              From
              <input
                type="datetime-local"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </label>
            <label>
              To
              <input
                type="datetime-local"
                value={to}
                onChange={(event) => setTo(event.target.value)}
              />
            </label>
          </>
        )}
        <label className="operations-log-live">
          <input
            type="checkbox"
            checked={live && canTail}
            disabled={!canTail}
            onChange={(event) => setLive(event.target.checked)}
          />
          Live
        </label>
      </form>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {lines === undefined ? (
        !error && <p className="hint">Loading logs…</p>
      ) : !lines.length ? (
        <p className="hint">
          {q || severity || range
            ? "No lines match."
            : "No lines have been collected yet."}
        </p>
      ) : (
        <div
          ref={list}
          className="operations-log-lines"
          tabIndex={0}
          aria-label="Log lines"
          role="group"
          onScroll={(event) => {
            const el = event.currentTarget;
            following.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {older && (
            <button type="button" onClick={loadOlder}>
              Load older lines
            </button>
          )}
          <ol>
            {lines.map((line) => (
              <LogRow key={line.id} line={line} />
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
/** How often the page refreshes: staleness shows even when nothing else changes. */
const refreshMs = 10_000;
/** Everything the page shows, loaded together so it appears in one paint. */
type Loaded = {
  overview: OperationsOverview;
  automations: AutomationView[];
  runs: RunView[];
};
/** The last load of each project, shown at once when its page opens again
    while a fresh one loads. */
const lastLoaded = new Map<string, Loaded>();
export type OperationsView =
  "overview" | "deployments" | "logs" | "queues" | "actions";

export function Operations({
  modelOptions,
  project,
  cursor,
  open,
  showing,
  setShowing,
  batchId,
}: {
  showing: OperationsView;
  setShowing: (view: OperationsView) => void;
  batchId?: string;
  modelOptions: AutomationModelOptions;
  project: Project;
  /** Moves with every change in the workspace, so a report shows at once. */
  cursor: number;
  open: (sessionId: string) => void;
}) {
  const [loaded, setLoaded] = useState(() => lastLoaded.get(project.id)),
    [error, setError] = useState(""),
    // Apart from loading, so the next refresh doesn't clear why a change failed.
    [actionError, setActionError] = useState(""),
    [adding, setAdding] = useState<
      "probe" | "operable" | "logs" | "queues" | "operations"
    >();
  const showingProject = useRef(project.id);
  showingProject.current = project.id;
  const load = () => {
    const id = project.id,
      query = `projectId=${encodeURIComponent(id)}`;
    return Promise.all([
      api<OperationsOverview>(`/projects/${id}/operations`),
      api<AutomationView[]>(`/automations?${query}`),
      api<RunView[]>(`/runs?${query}`),
    ]).then(
      ([overview, automations, runs]) => {
        const value = { overview, automations, runs };
        lastLoaded.set(id, value);
        // An answer for a project no longer shown changes nothing here.
        if (id !== showingProject.current) return;
        setLoaded(value);
        setError("");
      },
      (e) => {
        if (id === showingProject.current) setError((e as Error).message);
      },
    );
  };
  const overview = loaded?.overview;
  useEffect(() => {
    setLoaded(lastLoaded.get(project.id));
    void load();
    const timer = setInterval(() => void load(), refreshMs);
    return () => clearInterval(timer);
  }, [project.id]);
  useEffect(() => void load(), [cursor]);
  /** Makes a change; a form stays open with what was typed when one fails. */
  const act = async (path: string, method: string, body?: unknown) => {
    try {
      await api(path, method, body);
      setActionError("");
      await load();
      return true;
    } catch (e) {
      setActionError((e as Error).message);
      return false;
    }
  };
  const app = overview?.resources.find((c) => c.adapter === appIntegration);
  // Set up, without logs yet: a session can add them, with no new resource.
  const settled =
    !!app && app.status !== "awaiting_key" && app.status !== "awaiting_deploy";
  const canAddLogs = settled && !app!.capabilities.includes("logs");
  const canAddQueues =
    settled && !canAddLogs && !app!.capabilities.includes("queues");
  const canAddOperations =
    settled &&
    !canAddLogs &&
    !canAddQueues &&
    !app!.capabilities.includes("operations");
  const hasLogs = !!overview?.logs.length;
  const queueBatches =
    overview?.batches.filter((b) => b.kind !== "write") ?? [];
  const actionBatches =
    overview?.batches.filter((b) => b.kind === "write") ?? [];
  const hasQueues = !!overview?.queues.length || !!queueBatches.length;
  const hasDeployments = !!overview?.resources.some((c) =>
    c.capabilities.includes("deployments"),
  );
  const hasActions = !!overview?.catalogues.length || !!actionBatches.length;
  const views = (
    ["overview", "deployments", "logs", "queues", "actions"] as const
  ).filter(
    (view) =>
      view === "overview" ||
      (view === "deployments" && hasDeployments) ||
      (view === "logs" && hasLogs) ||
      (view === "queues" && hasQueues) ||
      (view === "actions" && hasActions),
  );
  const primary = overview?.production?.primaryHost;
  const shown = views.includes(showing as never) ? showing : "overview";
  const waitingQueues = queueBatches.filter(
    (b) => b.status === "proposed",
  ).length;
  const waitingActions = actionBatches.filter(
    (b) => b.status === "proposed",
  ).length;
  const waiting = waitingQueues + waitingActions;
  // The Workspace runs nothing in production of its own: its Operations are
  // its automations, whose runs maintain the other projects.
  if (project.scope)
    return (
      <div className="operations">
        {(actionError || error) && (
          <p role="alert" className="error-text">
            {actionError || error}
          </p>
        )}
        {!loaded ? (
          !error && <p className="hint">Loading automations…</p>
        ) : (
          <>
            <p className="hint">
              Each run of these automations is a Workspace session that works
              across your projects, held to its grant. What it proposes on a
              project's connections waits in that project's Operations, unless
              access you signed for the automation lets it run on its own.
            </p>
            <Automations
              modelOptions={modelOptions}
              project={project}
              automations={loaded.automations}
              runs={loaded.runs}
              reload={load}
              open={open}
            />
          </>
        )}
      </div>
    );
  return (
    <div className="operations">
      {(actionError || error) && (
        <p role="alert" className="error-text">
          {actionError || error}
        </p>
      )}
      {!overview ? (
        !error && <p className="hint">Loading operations…</p>
      ) : (
        <>
          <RunnerBanner runner={overview.runner} />
          {primary && (
            <p className="operations-primary">
              <a href={`https://${primary}/`} target="_blank" rel="noreferrer">
                {primary}
              </a>
            </p>
          )}
          {views.length > 1 && (
            <nav
              className="operations-views segmented"
              aria-label="Operations views"
            >
              {views.map((view) => (
                <button
                  key={view}
                  type="button"
                  aria-current={shown === view ? "page" : undefined}
                  onClick={() => setShowing(view)}
                >
                  {view === "logs"
                    ? "Logs"
                    : view === "deployments"
                      ? "Deployments"
                      : view === "queues"
                        ? `Queues${waitingQueues ? ` (${waitingQueues})` : ""}`
                        : view === "actions"
                          ? `Actions${waitingActions ? ` (${waitingActions})` : ""}`
                          : "Overview"}
                </button>
              ))}
            </nav>
          )}
          {shown === "logs" && (
            <Logs project={project} sources={overview.logs} />
          )}
          {shown === "deployments" && (
            <Deployments project={project} cursor={cursor} open={open} />
          )}
          {shown === "queues" && (
            <Queues
              project={project}
              sources={overview.queues}
              batches={queueBatches}
              batchId={batchId}
              open={open}
              changed={() => void load()}
            />
          )}
          {shown === "actions" && (
            <Catalogue
              project={project}
              sources={overview.catalogues}
              batches={actionBatches}
              batchId={batchId}
              open={open}
              changed={() => void load()}
            />
          )}
          {overview.production && (
            <div hidden={shown !== "overview"}>
              <ProductionCard
                project={project}
                summary={overview.production}
                open={open}
                changed={() => void load()}
              />
            </div>
          )}
          <section aria-label="Overview" hidden={shown !== "overview"}>
            <h2>Overview</h2>
            {!!waiting && (
              <p role="status" className="operations-banner">
                {waiting === 1
                  ? "A batch is waiting for you to apply it."
                  : `${waiting} batches are waiting for you to apply them.`}{" "}
                {!!waitingQueues && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => setShowing("queues")}
                  >
                    Open Queues
                  </button>
                )}
                {!!waitingQueues && !!waitingActions && " · "}
                {!!waitingActions && (
                  <button
                    type="button"
                    className="link"
                    onClick={() => setShowing("actions")}
                  >
                    Open Actions
                  </button>
                )}
              </p>
            )}
            <Signals overview={overview} />
          </section>
          <div hidden={shown !== "overview"}>
            <Activity activity={overview.activity} />
            <Automations
              modelOptions={modelOptions}
              project={project}
              automations={loaded!.automations}
              runs={loaded!.runs}
              reload={load}
              open={open}
            />
          </div>
          <section aria-label="Resources" hidden={shown !== "overview"}>
            <h2>Resources</h2>
            {!!overview.resources.length && (
              <ul className="operations-list" aria-label="Resources">
                {overview.resources.map((c) => (
                  <ResourceRow
                    key={c.id}
                    resource={c}
                    projectId={project.id}
                    open={open}
                    act={act}
                  />
                ))}
              </ul>
            )}
            {adding === "probe" ? (
              <AddProbe
                cancel={() => setAdding(undefined)}
                add={(body) =>
                  act(
                    `/projects/${project.id}/operations/probes`,
                    "POST",
                    body,
                  ).then((done) => {
                    if (done) setAdding(undefined);
                  })
                }
              />
            ) : adding === "operable" ||
              adding === "logs" ||
              adding === "queues" ||
              adding === "operations" ? (
              <MakeOperable
                project={project}
                adding={adding === "operable" ? undefined : adding}
                cancel={() => setAdding(undefined)}
                start={(body) =>
                  act(
                    `/projects/${project.id}/operations/make-operable`,
                    "POST",
                    body,
                  ).then((done) => {
                    if (done) setAdding(undefined);
                  })
                }
              />
            ) : (
              <div className="operations-add">
                <button type="button" onClick={() => setAdding("probe")}>
                  Add site check
                </button>
                {canAddLogs && (
                  <button
                    type="button"
                    disabled={!project.sources.length}
                    onClick={() => setAdding("logs")}
                  >
                    Add logs
                  </button>
                )}
                {canAddQueues && (
                  <button
                    type="button"
                    disabled={!project.sources.length}
                    onClick={() => setAdding("queues")}
                  >
                    Add queues
                  </button>
                )}
                {canAddOperations && (
                  <button
                    type="button"
                    disabled={!project.sources.length}
                    onClick={() => setAdding("operations")}
                  >
                    Add actions
                  </button>
                )}
                {!app && (
                  <button
                    type="button"
                    disabled={!project.sources.length}
                    title={
                      project.sources.length
                        ? undefined
                        : "Connect a repository first"
                    }
                    onClick={() => setAdding("operable")}
                  >
                    Make operable
                  </button>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
