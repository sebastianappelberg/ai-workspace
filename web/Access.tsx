// Access: what the owner lets work use on each connection without asking
// every time. Creating or widening access is signed with a passkey, here in
// the browser, and the runner checks it; narrowing or revoking it needs only
// the signed-in session.
import { useEffect, useMemo, useState } from "react";
import type { Project } from "../shared/types.ts";
import {
  accessDefaultMs,
  accessResourcesProblem,
  linkedResources,
  normalScope,
  scopeWithin,
  scopeWords,
  type AccessGrantView,
  type AccessRequest,
  type AccessScope,
} from "../contract/access.ts";
import type { ApprovalPlace, PasskeyView } from "../contract/approvals.ts";
import {
  passkeyError,
  prepareAccess,
  signWithPasskey,
  type Prepared,
} from "./passkeys.ts";
import { api } from "./ui.tsx";

interface AccessConnection {
  id: string;
  name: string;
  adapter: string;
  credential: string;
  resources: {
    id: string;
    name: string;
    address?: string;
    projects: string[];
  }[];
  reads: { id: string; title: string }[];
  writes: { id: string; title: string; alwaysAsks?: string }[];
}
/** Which automation, and where its runs work: the Workspace's work across projects. */
function automationLabel(
  a: { name: string; projectId: string },
  projects: Project[],
) {
  const p = projects.find((x) => x.id === a.projectId);
  return p?.scope
    ? `Workspace automation ${a.name}`
    : `Automation ${a.name}${p ? ` in ${p.name}` : ""}`;
}
interface AccessState {
  connections: AccessConnection[];
  automations: { id: string; name: string; projectId: string }[];
  grants: AccessGrantView[];
  /** What work asked for, waiting for the owner's passkey. */
  requests: AccessRequest[];
}
const statusWords: Record<AccessGrantView["status"], string> = {
  verifying: "Checking signature",
  active: "Active",
  refused: "Refused",
  revoked: "Revoked",
  expired: "Expired",
};
const statusClass: Record<AccessGrantView["status"], string> = {
  verifying: "",
  active: "ok",
  refused: "down",
  revoked: "",
  expired: "blocked",
};
const durations = [30, 90, 180, 365];
const toggle = (list: string[], id: string, on: boolean) =>
  on ? [...new Set([...list, id])] : list.filter((x) => x !== id);
/** Waits for the runner to check a new grant's signature. */
async function verdict(id: string, ms = 90_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const g = await api<AccessGrantView>(`/access/${id}`);
    if (g.status !== "verifying") return g;
    if (Date.now() > deadline)
      throw new Error(
        "The operations runner hasn't checked it yet. Check that it's running; it becomes active once it has.",
      );
    await new Promise((done) => setTimeout(done, 1000));
  }
}

function AccessForm({
  connection,
  state,
  projects,
  passkeys,
  existing,
  renew,
  request,
  done,
  cancel,
}: {
  connection: AccessConnection;
  state: AccessState;
  projects: Project[];
  passkeys: PasskeyView[];
  /** Access to change: narrowing saves it, widening signs a replacement. */
  existing?: AccessGrantView;
  /** Sign the same access again for longer. */
  renew?: boolean;
  /** What work asked for: the form starts from it, and signing answers it. */
  request?: AccessRequest;
  done: (message: string) => void;
  cancel: () => void;
}) {
  const operable = projects.filter((p) => !p.scope && !p.archivedAt);
  const [scope, setScope] = useState<AccessScope>(
    request?.scope ??
      existing?.scope ?? {
        // The resources of the projects it's for, as they're chosen below:
        // covering whatever the connection finds later is the owner's own
        // choice, never the default.
        resources: [],
        reads: "*",
        writes: [],
        autoApprove: [],
        to: { projects: [], automations: [] },
      },
  );
  const [days, setDays] = useState(accessDefaultMs / 86400_000);
  const [prepared, setPrepared] = useState<Prepared>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const accessId = useMemo(() => crypto.randomUUID(), []);
  const normal = normalScope(scope);
  // Taking away needs no passkey; anything more is a new signature.
  const narrowing = !!existing && !renew && scopeWithin(normal, existing.scope);
  const key = JSON.stringify([normal, days]);
  // The statement is ready before the click, as Safari requires.
  useEffect(() => {
    if (narrowing) return setPrepared(undefined);
    let cancelled = false;
    const expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
    void prepareAccess({
      accessId,
      connectionId: connection.id,
      credential: connection.credential,
      scope: normal,
      expiresAt,
    }).then((p) => !cancelled && setPrepared(p));
    return () => {
      cancelled = true;
    };
  }, [key, narrowing]);
  // A new grant's resources follow whose work it's for, until the owner
  // picks them.
  const [picked, setPicked] = useState(!!(request || existing));
  const set = (patch: Partial<AccessScope>) => {
    const next = { ...scope, ...patch };
    if (picked || !patch.to) return setScope(next);
    const p = next.to.projects;
    const automations = next.to.automations.flatMap(
      (id) => state.automations.find((a) => a.id === id)?.projectId ?? [],
    );
    setScope({
      ...next,
      resources: linkedResources(
        connection.resources,
        p === "*" ? "*" : [...p, ...automations],
      ),
    });
  };
  const pick = (resources: AccessScope["resources"]) => {
    setPicked(true);
    setScope({ ...scope, resources });
  };
  // None, or more than a grant can name one by one: the server would refuse
  // it, so the owner chooses; it's never all of them by omission.
  const resourcesProblem = accessResourcesProblem(scope.resources);
  const nobody =
    scope.to.projects !== "*" &&
    !scope.to.projects.length &&
    !scope.to.automations.length;
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (narrowing) {
        await api(`/access/${existing!.id}/narrow`, "POST", { scope: normal });
        return done(`Narrowed access on ${connection.name}.`);
      }
      if (!prepared) throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(prepared, passkeys);
      await api(`/connections/${connection.id}/access`, "POST", {
        id: accessId,
        scope: normal,
        expiresAt: prepared.expiresAt,
        assertion,
        ...(existing && { replaces: existing.id }),
        ...(request && { request: request.id }),
      });
      const g = await verdict(accessId);
      if (g.status !== "active")
        throw new Error(g.error ?? "The runner refused the signature.");
      done(`Access on ${connection.name} is active.`);
    } catch (e) {
      setError(passkeyError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    // Not a <form>: Settings is one already, and forms don't nest.
    <div
      role="form"
      className="access-form"
      aria-label={`Access on ${connection.name}`}
    >
      {request && (
        <p className="hint">
          Asked for by work in{" "}
          {projects.find((p) => p.id === request.projectId)?.name ??
            "a project"}
          : {request.reason} Change anything before you sign it.
        </p>
      )}
      <fieldset>
        <legend>Resources</legend>
        <label>
          <input
            type="checkbox"
            checked={scope.resources === "*"}
            onChange={(e) => pick(e.target.checked ? "*" : [])}
          />
          All of {connection.name}, including any found later
        </label>
        {scope.resources !== "*" &&
          connection.resources.map((r) => (
            <label key={r.id}>
              <input
                type="checkbox"
                checked={(scope.resources as { id: string }[]).some(
                  (x) => x.id === r.id,
                )}
                onChange={(e) =>
                  pick(
                    e.target.checked
                      ? [
                          ...(scope.resources as { id: string }[]),
                          {
                            id: r.id,
                            ...(r.address && { address: r.address }),
                          },
                        ]
                      : (scope.resources as { id: string }[]).filter(
                          (x) => x.id !== r.id,
                        ),
                  )
                }
              />
              {r.name}
            </label>
          ))}
      </fieldset>
      <fieldset>
        <legend>Reads</legend>
        <label>
          <input
            type="checkbox"
            checked={scope.reads === "*"}
            onChange={(e) => set({ reads: e.target.checked ? "*" : [] })}
          />
          Everything it offers to read
        </label>
        {scope.reads !== "*" &&
          connection.reads.map((o) => (
            <label key={o.id}>
              <input
                type="checkbox"
                checked={(scope.reads as string[]).includes(o.id)}
                onChange={(e) =>
                  set({
                    reads: toggle(
                      scope.reads as string[],
                      o.id,
                      e.target.checked,
                    ),
                  })
                }
              />
              {o.title}
            </label>
          ))}
      </fieldset>
      {!!connection.writes.length && (
        <fieldset>
          <legend>Writes</legend>
          <p className="hint">
            Proposed writes wait for your passkey, unless you let one run
            without asking. Destructive writes, and writes with secrets, always
            ask.
          </p>
          {connection.writes.map((o) => (
            <div key={o.id} className="access-write">
              <label>
                <input
                  type="checkbox"
                  checked={scope.writes.includes(o.id)}
                  onChange={(e) =>
                    set({
                      writes: toggle(scope.writes, o.id, e.target.checked),
                      autoApprove: e.target.checked
                        ? scope.autoApprove
                        : scope.autoApprove.filter((x) => x !== o.id),
                    })
                  }
                />
                {o.title}
              </label>
              <label>
                <input
                  type="checkbox"
                  aria-label={`Run ${o.title} without asking`}
                  disabled={!!o.alwaysAsks || !scope.writes.includes(o.id)}
                  checked={scope.autoApprove.includes(o.id)}
                  onChange={(e) =>
                    set({
                      autoApprove: toggle(
                        scope.autoApprove,
                        o.id,
                        e.target.checked,
                      ),
                    })
                  }
                />
                {o.alwaysAsks ?? "Without asking"}
              </label>
            </div>
          ))}
        </fieldset>
      )}
      <fieldset>
        <legend>For</legend>
        <label>
          <input
            type="checkbox"
            checked={scope.to.projects === "*"}
            onChange={(e) =>
              set({
                to: { ...scope.to, projects: e.target.checked ? "*" : [] },
              })
            }
          />
          Your and the Workspace's turns in every project
        </label>
        {scope.to.projects !== "*" &&
          operable.map((p) => (
            <label key={p.id}>
              <input
                type="checkbox"
                checked={(scope.to.projects as string[]).includes(p.id)}
                onChange={(e) =>
                  set({
                    to: {
                      ...scope.to,
                      projects: toggle(
                        scope.to.projects as string[],
                        p.id,
                        e.target.checked,
                      ),
                    },
                  })
                }
              />
              Turns in {p.name}
            </label>
          ))}
        {state.automations.map((a) => (
          <label key={a.id}>
            <input
              type="checkbox"
              checked={scope.to.automations.includes(a.id)}
              onChange={(e) =>
                set({
                  to: {
                    ...scope.to,
                    automations: toggle(
                      scope.to.automations,
                      a.id,
                      e.target.checked,
                    ),
                  },
                })
              }
            />
            {automationLabel(a, projects)}
          </label>
        ))}
      </fieldset>
      {!narrowing && (
        <label>
          Lasts{" "}
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            {durations.map((d) => (
              <option key={d} value={d}>
                {d} days
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="operations-buttons">
        <button
          type="button"
          className="primary"
          onClick={() => void submit()}
          disabled={
            busy || nobody || !!resourcesProblem || (!narrowing && !prepared)
          }
        >
          {busy
            ? "Saving…"
            : narrowing
              ? "Save: it only takes access away"
              : "Sign with passkey"}
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
      {nobody && (
        <p className="hint">Choose the projects or automations it's for.</p>
      )}
      {resourcesProblem && <p className="hint">{resourcesProblem}</p>}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * Each connection's access: what work may use without asking you, signed
 * with your passkey and checked by the runner on every job.
 */
export function AccessSettings({
  projects,
  focus,
}: {
  projects: Project[];
  /** Access an approval opened: a request to sign, or a grant to renew. */
  focus?: Extract<ApprovalPlace, { kind: "access" }>;
}) {
  const [state, setState] = useState<AccessState>(),
    [passkeys, setPasskeys] = useState<PasskeyView[]>([]),
    [editing, setEditing] = useState<
      | {
          connectionId: string;
          grantId?: string;
          renew?: boolean;
          requestId?: string;
        }
      | undefined
    >(
      focus && {
        connectionId: focus.connectionId,
        ...(focus.requestId && { requestId: focus.requestId }),
        ...(focus.grantId && { grantId: focus.grantId, renew: true }),
      },
    ),
    [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const load = () =>
    api<AccessState>("/access").then(
      (value) => {
        setState(value);
        setError("");
      },
      (e) => setError((e as Error).message),
    );
  useEffect(() => {
    void load();
    void api<{ passkeys: PasskeyView[] }>("/passkeys").then(
      (p) => setPasskeys(p.passkeys),
      () => undefined,
    );
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, []);
  // The access an approval opened is in view once it's drawn.
  useEffect(() => {
    if (focus && state)
      document
        .querySelector(`[data-access-connection="${focus.connectionId}"]`)
        ?.scrollIntoView({ block: "start" });
  }, [focus, !!state]);
  if (!state?.connections.length) return null;
  const names = (id: string) =>
    projects.find((p) => p.id === id)?.name ??
    state.automations.find((a) => a.id === id)?.name ??
    state.connections.flatMap((c) => c.resources).find((r) => r.id === id)
      ?.name ??
    id;
  const revoke = (g: AccessGrantView) => {
    if (!confirm(`Revoke this access on ${g.connectionName}?`)) return;
    api(`/access/${g.id}/revoke`, "POST").then(
      () => {
        setNotice(`Revoked access on ${g.connectionName}.`);
        void load();
      },
      (e) => setError((e as Error).message),
    );
  };
  return (
    <section className="settings-section" aria-label="Access">
      <h3>Access</h3>
      <p className="hint">
        What agents and automations may use on each connection without asking
        you every time. You sign it with a passkey, and the operations runner
        checks it on everything it runs. Taking access away needs no passkey.
      </p>
      {!passkeys.length && (
        <p className="hint">Add a passkey below to sign access.</p>
      )}
      <ul className="operations-list" aria-label="Access by connection">
        {state.connections.map((c) => {
          const grants = state.grants.filter(
            (g) =>
              g.connectionId === c.id &&
              (g.status === "active" ||
                g.status === "verifying" ||
                Date.parse(g.updatedAt) > Date.now() - 7 * 86400_000),
          );
          const asked = state.requests.filter((r) => r.connectionId === c.id);
          const form = editing?.connectionId === c.id && (
            <AccessForm
              key={`${editing.grantId ?? editing.requestId ?? "new"}:${editing.renew ?? ""}`}
              connection={c}
              state={state}
              projects={projects}
              passkeys={passkeys}
              existing={grants.find((g) => g.id === editing.grantId)}
              renew={editing.renew}
              request={asked.find((r) => r.id === editing.requestId)}
              done={(message) => {
                setNotice(message);
                setEditing(undefined);
                void load();
              }}
              cancel={() => setEditing(undefined)}
            />
          );
          return (
            <li key={c.id} data-access-connection={c.id}>
              <div className="operations-row">
                <strong>{c.name}</strong>
                <small>
                  {grants.some((g) => g.status === "active")
                    ? "Access granted"
                    : "Only what's built in"}
                </small>
                <div className="operations-actions">
                  <button
                    type="button"
                    disabled={!passkeys.length}
                    onClick={() => setEditing({ connectionId: c.id })}
                  >
                    Add access
                  </button>
                </div>
              </div>
              {asked.map((r) => (
                <div
                  key={r.id}
                  className="operations-detail access-grant"
                  aria-label={`Request ${r.id}`}
                >
                  <span className="operations-state">Asked for</span>
                  <span>
                    {r.reason} · {scopeWords(r.scope, names).join(" · ")}
                  </span>
                  <span className="operations-actions">
                    <button
                      type="button"
                      disabled={!passkeys.length}
                      onClick={() =>
                        setEditing({ connectionId: c.id, requestId: r.id })
                      }
                    >
                      Review and sign
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        api(`/approvals/${r.id}/discard`, "POST").then(
                          () => {
                            setNotice(`Turned down the request on ${c.name}.`);
                            void load();
                          },
                          (e) => setError((e as Error).message),
                        )
                      }
                    >
                      Turn down
                    </button>
                  </span>
                </div>
              ))}
              {grants.map((g) => (
                <div
                  key={g.id}
                  className="operations-detail access-grant"
                  aria-label={`Access ${g.id}`}
                >
                  <span className={`operations-state ${statusClass[g.status]}`}>
                    {statusWords[g.status]}
                    {g.syncing && " · telling the runner"}
                  </span>
                  <span>
                    {scopeWords(g.scope, names).join(" · ")} · until{" "}
                    {new Date(g.expiresAt).toLocaleDateString()}
                  </span>
                  {g.error && <span role="alert">{g.error}</span>}
                  {g.status === "active" && (
                    <span className="operations-actions">
                      <button
                        type="button"
                        onClick={() =>
                          setEditing({ connectionId: c.id, grantId: g.id })
                        }
                      >
                        Change
                      </button>
                      {g.renewable && (
                        <button
                          type="button"
                          onClick={() =>
                            setEditing({
                              connectionId: c.id,
                              grantId: g.id,
                              renew: true,
                            })
                          }
                        >
                          Renew
                        </button>
                      )}
                      <button type="button" onClick={() => revoke(g)}>
                        Revoke
                      </button>
                    </span>
                  )}
                </div>
              ))}
              {form}
            </li>
          );
        })}
      </ul>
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
