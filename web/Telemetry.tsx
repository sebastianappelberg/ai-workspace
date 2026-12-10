import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  Activity,
  Execution,
  SessionView,
  TokenUsage,
} from "../shared/types.ts";
import {
  addUsage,
  cacheHitRate,
  conversationBreakdown,
  estimateTokens,
  formatTokens,
  freshStartLabels,
  promptTokens,
  usageLine,
  type BreakdownPart,
} from "../shared/usage.ts";
import { atBottom } from "./platform.ts";
import { Select, api } from "./ui.tsx";

const percent = (rate: number | undefined) =>
  rate === undefined ? "–" : `${Math.round(rate * 100)}%`;

/** How a turn began: a fresh conversation, or how much of a resumed one the cache served. */
function turnStart(e: Pick<Execution, "usage" | "context">) {
  const opening = e.usage?.opening;
  const served =
    opening && opening.prompt
      ? percent(opening.cacheRead / opening.prompt)
      : undefined;
  const start = e.context && (e.context.resumed ? "Resumed" : "Fresh");
  const fresh = e.context?.freshStart && freshStartLabels[e.context.freshStart];
  const compacted = e.context?.conversation?.compaction && "compacted";
  return [start, fresh, served, compacted].filter(Boolean).join(" · ") || "–";
}

const formatBytes = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${Math.round(bytes / 1024 ** 2)} MB`;

// The worker samples container CPU and memory about once a minute.
export function ResourcePanel({ path }: { path: string }) {
  const [report, setReport] = useState<{
    checkedAt: string;
    host: {
      cpus: number;
      load: number[];
      memoryTotalBytes: number;
      memoryAvailableBytes: number;
      swapTotalBytes?: number;
      swapFreeBytes?: number;
    };
    sessions: {
      cpuPercent: number;
      memoryBytes: number;
      containers: {
        role: string;
        cpuPercent: number;
        memoryBytes: number;
        memoryLimitBytes?: number;
      }[];
    }[];
  } | null>();
  const [error, setError] = useState("");
  function load() {
    api<{ worker?: { resources?: typeof report } }>(path + "/diagnostics")
      .then((d) => {
        setReport(d.worker?.resources ?? null);
        setError("");
      })
      .catch((e) => setError(e.message));
  }
  const own = report?.sessions[0];
  return (
    <details
      className="resource-usage"
      onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && load()}
    >
      <summary>Resource use</summary>
      {error ? (
        <p className="hint">{error}</p>
      ) : report === undefined ? (
        <p className="hint">Loading…</p>
      ) : !report ? (
        <p className="hint">
          The worker reports resource use about once a minute.
        </p>
      ) : (
        <>
          <p>
            {own
              ? `This session: ${own.cpuPercent.toFixed(1)}% CPU · ${formatBytes(own.memoryBytes)} memory.`
              : "Nothing runs for this session right now."}
          </p>
          {own && (
            <table>
              <thead>
                <tr>
                  <th>Container</th>
                  <th>CPU</th>
                  <th>Memory</th>
                </tr>
              </thead>
              <tbody>
                {own.containers.map((c, i) => (
                  <tr key={i}>
                    <td>{c.role}</td>
                    <td>{c.cpuPercent.toFixed(1)}%</td>
                    <td>
                      {formatBytes(c.memoryBytes)}
                      {c.memoryLimitBytes
                        ? ` of ${formatBytes(c.memoryLimitBytes)}`
                        : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="hint">
            Host: {report.host.cpus} CPUs, load {report.host.load.join(" / ")},{" "}
            {formatBytes(report.host.memoryAvailableBytes)} of{" "}
            {formatBytes(report.host.memoryTotalBytes)} memory available
            {report.host.swapTotalBytes
              ? `, ${formatBytes(report.host.swapFreeBytes ?? 0)} of ${formatBytes(report.host.swapTotalBytes)} swap free`
              : ", no swap"}
            . Sampled {new Date(report.checkedAt).toLocaleTimeString()}.
          </p>
          <button type="button" onClick={load}>
            Refresh
          </button>
        </>
      )}
    </details>
  );
}

export function TokenUsagePanel({ view }: { view: SessionView }) {
  const runs = view.executions.filter((x) => x.usage);
  const title = view.session.titleUsage;
  const total = runs.reduce<TokenUsage | undefined>(
    (sum, x) => addUsage(sum, x.usage),
    title,
  );
  const overhead = runs
    .filter((x) => x.kind !== "turn")
    .reduce<TokenUsage | undefined>(
      (sum, x) => addUsage(sum, x.usage),
      undefined,
    );
  return (
    <details className="token-usage">
      <summary>Token usage</summary>
      {!total ? (
        <p className="hint">
          Tokens appear here after the agent finishes a turn.
        </p>
      ) : (
        <>
          <p>
            {usageLine(total)}
            {overhead &&
              ` · reviews, repairs and integrations ${percent(promptTokens(overhead) / promptTokens(total))} of input`}
            {title && ` · naming ${formatTokens(promptTokens(title))} in`}
          </p>
          <p className="hint">
            “In” counts every prompt token, including those the cache served.
            Start shows whether a turn resumed its conversation and how much of
            its first request the cache served; a resumed turn that starts with
            little cached rebuilt its conversation. Peak is the largest single
            request.
          </p>
          <table className="usage-table">
            <thead>
              <tr>
                <th>Turn</th>
                <th>Start</th>
                <th>In</th>
                <th>Cached</th>
                <th>Out</th>
                <th>Calls</th>
                <th>Peak</th>
                <th>Context</th>
              </tr>
            </thead>
            <tbody>
              {view.executions.map((x, i) =>
                x.usage ? (
                  <tr key={x.id}>
                    <td title={`${x.harness} · ${x.actualModel || x.model}`}>
                      {i + 1}. {x.kind}
                      {x.attempt > 1 ? ` ×${x.attempt}` : ""}
                    </td>
                    <td>{turnStart(x)}</td>
                    <td>{formatTokens(promptTokens(x.usage))}</td>
                    <td>{percent(cacheHitRate(x.usage))}</td>
                    <td>{formatTokens(x.usage.output)}</td>
                    <td>{x.usage.calls ?? "–"}</td>
                    <td>
                      {x.usage.peakContext === undefined
                        ? "–"
                        : formatTokens(x.usage.peakContext)}
                    </td>
                    <td>
                      {x.context
                        ? `${Math.ceil(x.context.bytes / 1024)} KB`
                        : "–"}
                    </td>
                  </tr>
                ) : null,
              )}
            </tbody>
          </table>
          <ContextBreakdown executions={view.executions} />
        </>
      )}
    </details>
  );
}

function Breakdown({
  label,
  parts,
  total = parts.reduce((sum, part) => sum + part.tokens, 0) || 1,
}: {
  label: string;
  parts: { name: string; tokens: number; estimated?: boolean }[];
  /** What the bars are a share of; by default the parts' sum. */
  total?: number;
}) {
  return (
    <ul className="breakdown" aria-label={label}>
      {parts.map((part, i) => (
        <li key={i}>
          <span className="breakdown-name" title={part.name}>
            {part.name}
          </span>
          <span className="breakdown-bar">
            <span style={{ width: `${(100 * part.tokens) / total}%` }} />
          </span>
          <span className="breakdown-tokens">
            {part.estimated ? "≈" : ""}
            {formatTokens(part.tokens)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** What one turn's context consisted of, to see where tokens go. */
function ContextBreakdown({
  executions,
}: {
  executions: SessionView["executions"];
}) {
  const turns = executions
    .map((x, i) => ({ x, label: `${i + 1}. ${x.kind}` }))
    .filter(({ x }) => x.context?.sections);
  const [chosen, setChosen] = useState<string>();
  const turn = turns.find(({ x }) => x.id === chosen) ?? turns.at(-1);
  if (!turn) return null;
  const { x } = turn;
  const log = x.context!.conversation;
  const request = conversationBreakdown(x);
  // Every turn adds one workbench prompt to the conversation.
  const earlierTurns =
    log?.parts.find(
      (p) => p.when === "earlier" && p.name === "Workbench instructions",
    )?.items ?? 0;
  const groups: [BreakdownPart["group"], string][] = [
    ["harness", "Sent with every request"],
    [
      "earlier",
      `Earlier in this conversation${earlierTurns ? `: ${earlierTurns} ${earlierTurns === 1 ? "turn" : "turns"}` : ""}${log?.compacted ? ", since the harness compacted it" : ""}`,
    ],
    ["current", "This turn"],
    ["rest", "Not in the conversation log"],
  ];
  const counted = (part: BreakdownPart) =>
    part.items && /results$|^Workbench instructions$/.test(part.name)
      ? { ...part, name: `${part.name} (×${part.items})` }
      : part;
  const file = (parts: { name: string; bytes: number }[] = []) =>
    parts.map((part) => ({
      name: part.name,
      tokens: estimateTokens(part.bytes),
      estimated: true,
    }));
  return (
    <div className="context-breakdown">
      <div className="breakdown-heading">
        <h4>Context breakdown</h4>
        <Select
          aria-label="Breakdown turn"
          value={x.id}
          onChange={(e) => setChosen(e.target.value)}
        >
          {turns
            .map((t) => (
              <option key={t.x.id} value={t.x.id}>
                {t.label}
              </option>
            ))
            .reverse()}
        </Select>
      </div>
      {request ? (
        <>
          <p>Largest request: {formatTokens(x.usage!.peakContext!)} tokens.</p>
          {groups.map(([group, heading]) => {
            const parts = request.filter((p) => p.group === group).map(counted);
            return parts.length ? (
              <div key={group} className="breakdown-group">
                <h5>{heading}</h5>
                <Breakdown
                  label={heading}
                  parts={parts}
                  total={x.usage!.peakContext!}
                />
              </div>
            ) : null;
          })}
          {!!log?.largest.length && (
            <div className="breakdown-group">
              <h5>Largest items in the conversation</h5>
              <Breakdown
                label="Largest items in the conversation"
                parts={log.largest.map((item) => ({
                  name: `${item.name}${item.when === "current" ? " · this turn" : ""}`,
                  tokens: item.tokens,
                  estimated: true,
                }))}
                total={x.usage!.peakContext!}
              />
            </div>
          )}
        </>
      ) : (
        <p className="hint">
          The harness kept no conversation log for this turn.
        </p>
      )}
      <p>
        context.json: ≈{formatTokens(estimateTokens(x.context!.bytes))} tokens
        if read in full
        {log?.parts.some(
          (p) => p.when === "current" && p.name === "Context files results",
        )
          ? ""
          : "; this turn did not read it"}
        .
      </p>
      <Breakdown
        label="context.json sections"
        parts={file(x.context!.sections)}
      />
      {!!x.context!.largest?.length && (
        <>
          <p>Largest items</p>
          <Breakdown label="Largest items" parts={file(x.context!.largest)} />
        </>
      )}
      <p className="hint">
        Read from the conversation log the harness keeps. Bars are shares of the
        largest request; ≈ marks sizes estimated at four bytes per token.
        Context files results are the agent reading /context, which holds the
        conversation, artifacts and diagnostics. Agent tool calls are the
        commands, edits and other input the agent wrote. The log has no tool
        definitions, which stay in the last part.
      </p>
    </div>
  );
}

const activityLabels: Record<Activity["kind"], string> = {
  thinking: "Thinking",
  message: "Message",
  tool: "Tool",
  output: "Output",
  error: "Error",
  event: "Event",
};

export function ActivityPanel({
  path,
  view,
}: {
  path: string;
  view: SessionView;
}) {
  const runs = view.executions.filter((x) => x.status !== "queued");
  const [chosen, setChosen] = useState<string>(),
    [loaded, setLoaded] = useState<{ id?: string; entries: Activity[] }>({
      entries: [],
    }),
    [expanded, setExpanded] = useState(false),
    [error, setError] = useState("");
  const run =
    runs.find((x) => x.id === chosen) ??
    runs.find((x) => x.id === view.session.activeExecutionId) ??
    runs.at(-1);
  const list = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  const entries = loaded.id === run?.id ? loaded.entries : [];
  useEffect(() => {
    if (!run) return;
    const have = loaded.id === run.id ? loaded.entries.length : 0;
    if (loaded.id === run.id && have >= (run.activityCount ?? 0)) return;
    let cancelled = false;
    api<Activity[]>(`${path}/executions/${run.id}/activity?after=${have}`).then(
      (next) => {
        if (cancelled) return;
        setError("");
        if (!next.length && loaded.id === run.id) return;
        setLoaded((current) =>
          current.id === run.id
            ? {
                id: run.id,
                entries: [
                  ...current.entries,
                  ...next.filter((a) => a.seq >= current.entries.length),
                ],
              }
            : { id: run.id, entries: next },
        );
      },
      (e) => !cancelled && setError((e as Error).message),
    );
    return () => {
      cancelled = true;
    };
  }, [path, run?.id, run?.activityCount, loaded]);
  useLayoutEffect(() => {
    if (follow.current && list.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [entries.length, run?.id]);
  return (
    <div className="activity-panel">
      <div className="panel-toolbar">
        <span>
          {run?.status === "running" && <span className="pulse" />}
          Harness activity
        </span>
        {runs.length > 0 && (
          <Select
            aria-label="Turn"
            value={run?.id}
            onChange={(e) => {
              follow.current = true;
              setChosen(e.target.value);
            }}
          >
            {runs
              .map((x, i) => (
                <option key={x.id} value={x.id}>
                  {`${i + 1}. ${x.kind} · ${x.harness} · ${x.status} · ${new Date(
                    x.createdAt,
                  ).toLocaleTimeString(undefined, {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}`}
                </option>
              ))
              .reverse()}
          </Select>
        )}
        <button type="button" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Collapse all" : "Expand all"}
        </button>
      </div>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {run?.usage && (
        <p className="activity-usage">
          {usageLine(run.usage)} · start {turnStart(run)}
        </p>
      )}
      <div
        className="activity-list"
        ref={list}
        onScroll={(e) => {
          follow.current = atBottom(e.currentTarget);
        }}
      >
        {!run ? (
          <p className="hint">
            Everything the agent reports while it works appears here: its
            reasoning, tool calls, command output and errors.
          </p>
        ) : !entries.length ? (
          <p className="hint">
            {run.status === "running"
              ? "Waiting for the harness to report activity…"
              : "No activity was recorded for this turn."}
          </p>
        ) : (
          entries.map((a) => {
            const heading = (
              <>
                <span className="activity-kind">{activityLabels[a.kind]}</span>
                <span className="activity-title">{a.title}</span>
                <time dateTime={a.createdAt}>
                  {new Date(a.createdAt).toLocaleTimeString()}
                </time>
              </>
            );
            return a.detail && a.detail !== a.title ? (
              <details
                key={`${a.id}-${expanded}`}
                open={expanded}
                className={`activity-entry activity-${a.kind}`}
              >
                <summary>{heading}</summary>
                <pre>{a.detail}</pre>
              </details>
            ) : (
              <div key={a.id} className={`activity-entry activity-${a.kind}`}>
                <div className="activity-summary">{heading}</div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
