import { useEffect, useState } from "react";
import type { Project } from "../shared/types.ts";
import {
  areaNames,
  platformNames,
  resourceNames,
  type ResourcePlacement,
} from "../contract/platforms.ts";
import type {
  ConnectionView,
  CredentialRequest,
} from "../contract/connections.ts";
import { sealSecret, type IntakeKey } from "../contract/seal.ts";
import { api } from "./ui.tsx";

type RequestView = Omit<
  CredentialRequest,
  "leaseToken" | "leaseExpiresAt" | "sealed"
>;
interface ConnectionsState {
  intakeKey?: IntakeKey;
  templates: Record<string, string>;
  connections: ConnectionView[];
  requests: RequestView[];
  resources: ResourcePlacement[];
}
const statusWords: Record<ConnectionView["status"], string> = {
  connecting: "Connecting",
  connected: "Connected",
  needs_sign_in: "Token refused",
  failing: "Can't be reached",
};
const statusClass: Record<ConnectionView["status"], string> = {
  connecting: "",
  connected: "ok",
  needs_sign_in: "blocked",
  failing: "down",
};
/** Waits for the runner to store or refuse a token, which takes a few seconds. */
async function verdict(id: string, ms = 90_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const r = await api<RequestView>(`/connections/requests/${id}`);
    if (r.status !== "queued") return r;
    if (Date.now() > deadline)
      throw new Error(
        "The operations runner hasn't answered yet. Check that it's running, then look again in a moment.",
      );
    await new Promise((done) => setTimeout(done, 1000));
  }
}
const sealingWorks = () =>
  typeof crypto !== "undefined" && !!crypto.subtle && window.isSecureContext;

function TokenForm({
  state,
  replacing,
  started,
  done,
  cancel,
}: {
  state: ConnectionsState;
  replacing?: ConnectionView;
  /** Keeps the form open while the runner checks the token. */
  started?: () => void;
  done: (message: string) => void;
  cancel?: () => void;
}) {
  const [token, setToken] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const adapter = replacing?.adapter ?? "cloudflare";
  const submit = async () => {
    setError("");
    if (!state.intakeKey)
      return setError(
        "The operations runner hasn't reported in yet, so there's nowhere safe to send a token.",
      );
    setBusy(true);
    started?.();
    try {
      const requestId = crypto.randomUUID();
      // Sealed here, so only the runner can ever read it.
      const sealed = await sealSecret(
        state.intakeKey,
        token.trim(),
        requestId,
        adapter,
      );
      setToken("");
      const sent = await api<RequestView>("/connections", "POST", {
        requestId,
        adapter,
        sealed,
        ...(replacing && { connectionId: replacing.id }),
      });
      const r = await verdict(sent.id);
      if (r.status === "refused")
        throw new Error(r.error ?? "The runner refused the token.");
      done(
        replacing
          ? `Replaced the token for ${replacing.name}.`
          : `Connected ${platformNames[adapter] ?? adapter}. Looking for your sites…`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    // Not a <form>: Settings is one already, and a nested one would submit it.
    <div
      className="operations-form"
      role="form"
      aria-label={
        replacing ? `Replace ${replacing.name}'s token` : "Add Cloudflare"
      }
    >
      <p className="hint">
        Create a <strong>user</strong> API token in Cloudflare (My Profile → API
        Tokens) with read access to Pages and Workers. To see builds made by
        Workers Builds, also add read access to Workers CI (Workers Builds).{" "}
        <a href={state.templates[adapter]} target="_blank" rel="noreferrer">
          Open Cloudflare with these permissions filled in
        </a>
        . The token is sealed in this browser so only the operations runner can
        read it; the workbench never stores it readably.
      </p>
      <label>
        API token
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          disabled={busy}
          onChange={(event) => setToken(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (token.trim().length >= 8) void submit();
          }}
        />
      </label>
      <div className="operations-buttons">
        <button
          type="button"
          className="primary"
          disabled={busy || token.trim().length < 8 || !sealingWorks()}
          onClick={() => void submit()}
        >
          {busy
            ? "Checking the token…"
            : replacing
              ? "Replace token"
              : "Connect"}
        </button>
        {cancel && (
          <button type="button" disabled={busy} onClick={cancel}>
            Cancel
          </button>
        )}
      </div>
      {!sealingWorks() && (
        <p className="hint">
          This page can't seal a token here. Open the workbench at its own
          address over HTTPS or localhost.
        </p>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </div>
  );
}
function Resources({
  resources,
  projects,
  changed,
}: {
  resources: ResourcePlacement[];
  projects: Project[];
  changed: (message: string) => void;
}) {
  const [choice, setChoice] = useState<Record<string, string>>({}),
    [error, setError] = useState("");
  const operable = projects.filter((p) => !p.scope && !p.archivedAt);
  if (!resources.length) return null;
  return (
    <>
      <h4>Found on your connections</h4>
      <ul className="operations-list" aria-label="Platform resources">
        {resources.map((r) => (
          <li key={r.resourceId}>
            <div className="operations-row">
              <strong>{r.name}</strong>
              <small>
                {resourceNames[r.type] ?? r.type}
                {r.externalAccountName && ` · ${r.externalAccountName}`}
              </small>
              {r.projects.length ? (
                <span className="operations-state ok">
                  In {r.projects.map((p) => p.name).join(", ")}
                </span>
              ) : (
                <span className="operations-state">Not linked</span>
              )}
            </div>
            <div className="operations-detail">
              {[r.repository, ...r.hosts.slice(0, 3)]
                .filter(Boolean)
                .join(" · ") || "No repository or domain"}
            </div>
            {r.reason && <div className="operations-detail">{r.reason}</div>}
            <div className="operations-row">
              <select
                aria-label={`Project for ${r.name}`}
                value={choice[r.resourceId] ?? ""}
                onChange={(event) =>
                  setChoice({ ...choice, [r.resourceId]: event.target.value })
                }
              >
                <option value="">Link to project…</option>
                {operable
                  .filter((p) => !r.projects.some((x) => x.id === p.id))
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
              <button
                type="button"
                disabled={!choice[r.resourceId]}
                onClick={() =>
                  api(`/resources/${r.resourceId}/link`, "POST", {
                    projectId: choice[r.resourceId],
                  }).then(
                    () => {
                      setError("");
                      changed(`Linked ${r.name}.`);
                    },
                    (e) => setError((e as Error).message),
                  )
                }
              >
                Link
              </button>
            </div>
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </>
  );
}
/**
 * Hosting platforms the owner connected once, for every project. Their tokens
 * live in the operations runner; this shows what it found with them.
 */
export function ConnectionSettings({ projects }: { projects: Project[] }) {
  const [state, setState] = useState<ConnectionsState>(),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [adding, setAdding] = useState(false),
    [replacing, setReplacing] = useState<string>();
  const load = () =>
    api<ConnectionsState>("/connections").then(
      (value) => {
        setState(value);
        setError("");
      },
      (e) => setError((e as Error).message),
    );
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, []);
  const changed = (message: string) => {
    setNotice(message);
    setAdding(false);
    setReplacing(undefined);
    void load();
  };
  return (
    <section
      className="settings-section connection-settings"
      aria-label="Connections"
    >
      <h3>Connections</h3>
      <p className="hint">
        Connect a hosting platform once, and the workbench finds each project's
        sites on it and watches their deployments and domains. It only reads.
      </p>
      {state?.connections.length ? (
        <ul className="operations-list" aria-label="Your connections">
          {state.connections.map((a) => (
            <li key={a.id}>
              <div className="operations-row">
                <strong>{a.name}</strong>
                <span className={`operations-state ${statusClass[a.status]}`}>
                  {statusWords[a.status]}
                </span>
                <small>
                  {a.accounts.map((x) => x.name).join(", ") ||
                    "No accounts yet"}
                  {a.checkedAt &&
                    ` · checked ${new Date(a.checkedAt).toLocaleString()}`}
                </small>
                <div className="operations-actions">
                  <button
                    type="button"
                    disabled={a.refreshing || a.status === "connecting"}
                    onClick={() =>
                      api(`/connections/${a.id}/refresh`, "POST").then(
                        () => void load(),
                        (e) => setError((e as Error).message),
                      )
                    }
                  >
                    {a.refreshing ? "Looking…" : "Refresh"}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setReplacing(replacing === a.id ? undefined : a.id)
                    }
                  >
                    Replace token
                  </button>
                  <button
                    type="button"
                    aria-label={`Disconnect ${a.name}`}
                    onClick={() => {
                      if (
                        confirm(
                          `Disconnect ${a.name}? The runner forgets its token, and the workbench stops watching the sites it found. Revoke the token in ${a.name} too.`,
                        )
                      )
                        api(`/connections/${a.id}`, "DELETE").then(
                          () => changed(`Disconnecting ${a.name}…`),
                          (e) => setError((e as Error).message),
                        );
                    }}
                  >
                    Disconnect
                  </button>
                </div>
              </div>
              {!!a.proven.length && (
                <div className="operations-detail">
                  Can read {a.proven.map((x) => areaNames[x]).join(" · ")}
                </div>
              )}
              {!!a.missing.length && (
                <div className="operations-detail">
                  Can't read {a.missing.map((x) => areaNames[x]).join(" · ")}
                </div>
              )}
              {a.lastError && (
                <div role="alert" className="operations-detail">
                  {a.lastError}
                </div>
              )}
              {replacing === a.id && state && (
                <TokenForm
                  state={state}
                  replacing={a}
                  done={changed}
                  cancel={() => setReplacing(undefined)}
                />
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {state &&
        (adding || !state.connections.length ? (
          <TokenForm
            state={state}
            started={() => setAdding(true)}
            done={changed}
            cancel={
              state.connections.some((a) => a.status !== "connecting")
                ? () => setAdding(false)
                : undefined
            }
          />
        ) : (
          <div className="operations-buttons">
            <button type="button" onClick={() => setAdding(true)}>
              Add Cloudflare
            </button>
          </div>
        ))}
      {state && (
        <Resources
          resources={state.resources}
          projects={projects}
          changed={changed}
        />
      )}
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
