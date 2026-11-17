import { useEffect, useState } from "react";
import type { Project } from "../shared/types.ts";
import type { SignalState } from "../contract/operations.ts";
import {
  type BuildLog,
  type DeploymentView,
  type DomainRow,
  type ProductionSummary,
} from "../contract/platforms.ts";
import {
  type DeploymentStatus,
  type PlatformArea,
} from "../contract/platforms.ts";
import { api } from "./ui.tsx";
import {
  appType,
  areaName,
  checkType,
  integrationName,
  resourceTypeName,
} from "../integrations/index.ts";

function ago(at?: string, moment = Date.now()) {
  if (!at) return "never";
  const seconds = Math.max(0, Math.round((moment - Date.parse(at)) / 1000));
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return new Date(at).toLocaleDateString();
}
const deploymentWords: Record<DeploymentStatus, string> = {
  queued: "Queued",
  building: "Building",
  deploying: "Deploying",
  live: "Live",
  failed: "Failed",
  canceled: "Canceled",
  superseded: "Superseded",
};
const deploymentClass: Record<DeploymentStatus, string> = {
  queued: "",
  building: "",
  deploying: "",
  live: "ok",
  failed: "down",
  canceled: "",
  superseded: "",
};
const signalWords: Record<SignalState, string> = {
  ok: "Reachable",
  degraded: "Degraded",
  down: "Down",
  unknown: "Not checked yet",
  stale: "Stale",
  blocked: "Blocked",
};
const domainClass = (status?: string) =>
  !status
    ? ""
    : status === "active" || status === "enabled"
      ? "ok"
      : ["error", "blocked", "deactivated", "disabled"].includes(status)
        ? "down"
        : "degraded";
const servedWords = (kind: string) =>
  kind === appType
    ? "App"
    : kind === checkType
      ? "Site check only"
      : resourceTypeName(kind);
const short = (commit?: string) => commit?.slice(0, 7);

function Commit({
  d,
  open,
}: {
  d: DeploymentView;
  open: (sessionId: string) => void;
}) {
  return (
    <>
      {d.commit && <code>{short(d.commit)}</code>}
      {d.delivery && (
        <button
          type="button"
          className="link"
          onClick={() => open(d.delivery!.sessionId)}
        >
          Open delivery
        </button>
      )}
    </>
  );
}
/** Where a project is served, what serves each domain, and what's live. */
export function ProductionCard({
  project,
  summary,
  open,
  changed,
}: {
  project: Project;
  summary: ProductionSummary;
  open: (sessionId: string) => void;
  changed: () => void;
}) {
  const [error, setError] = useState("");
  const choose = (host: string) =>
    api(`/projects/${project.id}/operations/primary-host`, "PUT", {
      host,
    }).then(
      () => {
        setError("");
        changed();
      },
      (e) => setError((e as Error).message),
    );
  return (
    <section className="operations-production" aria-label="Production">
      <h2>Production</h2>
      {!!summary.domains.length && (
        <ul className="operations-list" aria-label="Domains">
          {summary.domains.map((d: DomainRow) => (
            <li key={d.host}>
              <div className="operations-row">
                <strong>
                  <a href={d.url} target="_blank" rel="noreferrer">
                    {d.host}
                  </a>
                </strong>
                {d.primary && <small>Main domain</small>}
                {d.status && (
                  <span className={`operations-state ${domainClass(d.status)}`}>
                    {d.status}
                  </span>
                )}
                {d.reachable && (
                  <span className={`operations-state ${d.reachable}`}>
                    {signalWords[d.reachable]}
                  </span>
                )}
                {!d.primary && (
                  <div className="operations-actions">
                    <button type="button" onClick={() => void choose(d.host)}>
                      Make main domain
                    </button>
                  </div>
                )}
              </div>
              <div className="operations-detail">
                {[
                  d.servedBy.length
                    ? `Served by ${d.servedBy
                        .map((s) =>
                          `${servedWords(s.kind)} ${s.kind === checkType ? "" : s.name}`.trim(),
                        )
                        .join(", ")}`
                    : undefined,
                  d.tls?.output && `TLS: ${d.tls.output}`,
                  d.zone && `Zone: ${d.zone}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              {d.problem && (
                <div className="operations-detail">
                  {d.problemFrom ?? "The platform"} says: {d.problem}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {!!summary.hosting.length && (
        <ul className="operations-list" aria-label="Hosting">
          {summary.hosting.map((h) => (
            <li key={h.resourceId}>
              <div className="operations-row">
                <strong>{h.name}</strong>
                <small>
                  {integrationName(h.platform)} {resourceTypeName(h.type)}
                  {h.account && ` · ${h.account}`}
                </small>
                {h.dashboardUrl && (
                  <div className="operations-actions">
                    <a href={h.dashboardUrl} target="_blank" rel="noreferrer">
                      Open in {integrationName(h.platform)}
                    </a>
                  </div>
                )}
              </div>
              <div className="operations-detail">
                {[
                  h.repository,
                  h.productionBranch &&
                    `production branch ${h.productionBranch}`,
                  h.details.framework,
                  h.details.usesFunctions && "Functions",
                  h.details.hasAssets && "static assets",
                  h.details.deployedFrom &&
                    `deployed with ${h.details.deployedFrom}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              <div className="operations-row operations-detail">
                {h.live ? (
                  <>
                    Live now: <Commit d={h.live} open={open} />
                    {h.live.versions && (
                      <span>
                        {h.live.versions
                          .map(
                            (v) =>
                              `${v.percentage}% ${short(v.commit) ?? v.id.slice(0, 8)}`,
                          )
                          .join(" · ")}
                      </span>
                    )}
                    <span>since {ago(h.live.createdOn)}</span>
                  </>
                ) : (
                  "Nothing seen live yet"
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </section>
  );
}

interface DeploymentsState {
  sources: {
    resourceId: string;
    name: string;
    type?: string;
    platform?: string;
    status: string;
    okAt?: string;
    error?: string;
    missing?: PlatformArea[];
    state: SignalState;
  }[];
  deployments: DeploymentView[];
}
function LogView({ project, d }: { project: Project; d: DeploymentView }) {
  const [log, setLog] = useState<BuildLog & { error?: string }>(),
    [waiting, setWaiting] = useState(false),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const path = `/projects/${project.id}/operations/deployments/${d.resourceId}/${encodeURIComponent(d.id)}/log`;
  useEffect(() => {
    let stop = false;
    setError("");
    setWaiting(true);
    (async () => {
      try {
        let r = await api<{ log?: typeof log; requested: boolean }>(path);
        if (stop) return;
        // Errors are retryable. An incomplete log is fetched again too; wait
        // for the request to finish even while an older cached result exists.
        if (
          (!r.log || r.log.error || r.log.incomplete || retry > 0) &&
          !r.requested
        ) {
          await api(path, "POST");
          r = { ...r, requested: true };
        }
        for (let n = 0; (r.requested || !r.log) && n < 60 && !stop; n++) {
          await new Promise((done) => setTimeout(done, 2000));
          if (stop) return;
          r = await api(path);
        }
        if (stop) return;
        if (r.log && !r.requested) setLog(r.log);
        else setError("The log hasn't arrived yet. Try again in a moment.");
      } catch (e) {
        if (!stop) setError((e as Error).message);
      } finally {
        if (!stop) setWaiting(false);
      }
    })();
    return () => {
      stop = true;
    };
  }, [path, retry]);
  const problem = error || log?.error;
  if (!waiting && problem)
    return (
      <div>
        <p role="alert" className="error-text">
          {problem}
        </p>
        <button type="button" onClick={() => setRetry((n) => n + 1)}>
          Retry build log
        </button>
      </div>
    );
  if (waiting || !log) return <p className="hint">Fetching the build log…</p>;
  return (
    <div className="operations-log-lines" aria-label={`Build log of ${d.id}`}>
      {log.incomplete ? (
        <p className="hint">
          The platform had more of this log than was read, so its end may be
          missing. It's fetched again when you next open it.
        </p>
      ) : (
        log.truncated && <p className="hint">Only the last lines are kept.</p>
      )}
      <ol>
        {log.lines.map((l, n) => (
          <li key={n}>
            {l.ts && (
              <time dateTime={l.ts}>{new Date(l.ts).toLocaleTimeString()}</time>
            )}
            <span className="operations-log-body">{l.line}</span>
          </li>
        ))}
      </ol>
      {!log.lines.length && <p className="hint">The log is empty.</p>}
    </div>
  );
}
/** Deployments across a project's platform resources, newest first. */
export function Deployments({
  project,
  cursor,
  open,
}: {
  project: Project;
  cursor: number;
  open: (sessionId: string) => void;
}) {
  const [state, setState] = useState<DeploymentsState>(),
    [error, setError] = useState(""),
    [showing, setShowing] = useState<string>(),
    [environment, setEnvironment] = useState<"all" | "production" | "preview">(
      "all",
    );
  useEffect(() => {
    api<DeploymentsState>(
      `/projects/${project.id}/operations/deployments?limit=100`,
    ).then(
      (value) => {
        setState(value);
        setError("");
      },
      (e) => setError((e as Error).message),
    );
  }, [project.id, cursor]);
  const list = (state?.deployments ?? []).filter(
    (d) => environment === "all" || d.environment === environment,
  );
  return (
    <section className="operations-deployments" aria-label="Deployments">
      <h2>Deployments</h2>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {state?.sources.map((s) => (
        <p key={s.resourceId} className="operations-detail">
          {s.name}: {s.okAt ? `checked ${ago(s.okAt)}` : "not checked yet"}
          {s.state === "stale" && " · stale"}
          {s.error && ` · ${s.error}`}
          {!!s.missing?.length &&
            ` · Can't read ${s.missing.map((m) => areaName(s.platform ?? "", m)).join(", ")}`}
        </p>
      ))}
      <div className="operations-log-filters">
        <label>
          Show
          <select
            value={environment}
            onChange={(event) =>
              setEnvironment(event.target.value as typeof environment)
            }
          >
            <option value="all">All</option>
            <option value="production">Production</option>
            <option value="preview">Previews</option>
          </select>
        </label>
      </div>
      {state && !list.length && (
        <p className="hint">No deployments have been seen yet.</p>
      )}
      {!!list.length && (
        <ul className="operations-list" aria-label="Deployment list">
          {list.map((d) => {
            const key = `${d.resourceId}:${d.id}`;
            return (
              <li key={key}>
                <div className="operations-row">
                  <strong>{d.branch ?? d.id.slice(0, 12)}</strong>
                  <span
                    className={`operations-state ${deploymentClass[d.status]}`}
                  >
                    {deploymentWords[d.status]}
                  </span>
                  <small>
                    {d.environment === "production" ? "Production" : "Preview"}{" "}
                    · {d.resourceName} · {ago(d.createdOn)}
                  </small>
                  <div className="operations-actions">
                    <Commit d={d} open={open} />
                    {d.build && (
                      <button
                        type="button"
                        aria-expanded={showing === key}
                        onClick={() =>
                          setShowing(showing === key ? undefined : key)
                        }
                      >
                        {showing === key ? "Hide build log" : "Build log"}
                      </button>
                    )}
                    {d.url && (
                      <a href={d.url} target="_blank" rel="noreferrer">
                        Open
                      </a>
                    )}
                  </div>
                </div>
                {(d.message || d.stage || d.versions) && (
                  <div className="operations-detail">
                    {[
                      d.message,
                      d.stage,
                      d.versions
                        ?.map(
                          (v) =>
                            `${v.percentage}% ${short(v.commit) ?? v.id.slice(0, 8)}`,
                        )
                        .join(" · "),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                )}
                {showing === key && <LogView project={project} d={d} />}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
