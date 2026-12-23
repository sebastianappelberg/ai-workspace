// Access: what the owner lets work use on each connection without asking
// every time. Creating or widening access is signed with a passkey, here in
// the browser, and the runner checks it; narrowing or revoking it needs only
// the signed-in session.
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronLeft } from "lucide-react";
import type { Project } from "../shared/types.ts";
import {
  accessDefaultMs,
  accessResourcesProblem,
  distinctLabels,
  linkedResources,
  normalScope,
  quoted,
  scopeSentences,
  scopeWithin,
  type AccessGrantView,
  type AccessRequest,
  type AccessResource,
  type AccessScope,
} from "../contract/access.ts";
import type { PasskeyView } from "../contract/approvals.ts";
import {
  passkeyError,
  prepareAccess,
  signWithPasskey,
  type Prepared,
} from "./passkeys.ts";
import { api, Icon, Select } from "./ui.tsx";

/** The access being signed or changed, on a page of its own. */
export interface AccessEditing {
  connectionId: string;
  /** A grant to change or renew. */
  grantId?: string;
  renew?: boolean;
  /** What work asked for. */
  requestId?: string;
}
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
  /** A built-in read runs with no access at all. */
  reads: { id: string; title: string; builtIn?: boolean }[];
  writes: { id: string; title: string; alwaysAsks?: string }[];
}
type Names = Map<string, string>;
/** A connection with what to call each thing on it, gone ones included. */
interface NamedConnection extends AccessConnection {
  names: { resources: Names; operations: Names };
}
interface AccessState {
  connections: AccessConnection[];
  automations: { id: string; name: string; projectId: string }[];
  grants: AccessGrantView[];
  /** What work asked for, waiting for the owner's passkey. */
  requests: AccessRequest[];
}
/** The same, with the projects, and one name for each thing wherever it's shown. */
interface NamedState extends AccessState {
  connections: NamedConnection[];
  projects: Project[];
  names: { projects: Names; automations: Names };
}
/**
 * Names everything access can cover so no two read the same, including what
 * a grant or request covers that's no longer there.
 */
function withDistinctNames(
  state: AccessState,
  projects: Project[],
): NamedState {
  const covering = [...state.grants, ...state.requests];
  const ids = (list: "*" | string[]) => (list === "*" ? [] : list);
  const projectNames = distinctLabels(
    projects.map((p) => ({
      id: p.id,
      name: p.archivedAt ? `${p.name} (archived)` : p.name,
    })),
    {
      ids: covering.flatMap((g) => ids(g.scope.to.projects)),
      note: "removed",
    },
  );
  // Which automation, and where its runs work: the Workspace's work across
  // projects.
  const automations = distinctLabels(
    state.automations.map((a) => {
      const p = projects.find((x) => x.id === a.projectId);
      const where = p && (p.scope ? "Workspace" : projectNames.get(p.id));
      return { id: a.id, name: where ? `${a.name} · ${where}` : a.name };
    }),
    { ids: covering.flatMap((g) => g.scope.to.automations), note: "removed" },
  );
  return {
    ...state,
    projects,
    names: { projects: projectNames, automations },
    connections: state.connections.map((c) => {
      const scopes = covering
        .filter((g) => g.connectionId === c.id)
        .map((g) => g.scope);
      const resources = distinctLabels(c.resources, {
        ids: scopes.flatMap((s) =>
          s.resources === "*" ? [] : s.resources.map((r) => r.id),
        ),
        note: "no longer found",
      });
      const operations = distinctLabels(
        [...c.reads, ...c.writes].map((o) => ({ id: o.id, name: o.title })),
        {
          ids: scopes.flatMap((s) => [
            ...ids(s.reads),
            ...s.writes,
            ...s.autoApprove,
          ]),
          note: "no longer offered",
        },
      );
      const titled = <T extends { id: string }>(o: T) => ({
        ...o,
        title: operations.get(o.id)!,
      });
      return {
        ...c,
        names: { resources, operations },
        resources: c.resources.map((r) => ({
          ...r,
          name: resources.get(r.id)!,
        })),
        reads: c.reads.map(titled),
        writes: c.writes.map(titled),
      };
    }),
  };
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
const day = (at: string) =>
  new Date(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
/** What a scope on a connection covers, in sentences with its own names. */
function describeScope(
  scope: AccessScope,
  c: NamedConnection,
  state: NamedState,
  most?: number,
) {
  const named = (names: Names) => (id: string) => names.get(id) ?? id;
  return scopeSentences(
    scope,
    {
      connection: c.name,
      resource: named(c.names.resources),
      project: named(state.names.projects),
      automation: named(state.names.automations),
      operation: named(c.names.operations),
    },
    most,
  );
}
/** What's offered, and anything already covered that no longer is: nothing
 *  is ever signed or kept unseen. */
function withGone<T extends { id: string }>(
  offered: T[],
  covered: "*" | string[],
  gone: (id: string) => T,
) {
  return covered === "*"
    ? offered
    : [
        ...offered,
        ...covered.filter((id) => !offered.some((o) => o.id === id)).map(gone),
      ];
}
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

/** One checkbox or radio with its words beside it, and an optional note. */
function Option({
  type = "checkbox",
  name,
  checked,
  onChange,
  note,
  children,
}: {
  type?: "checkbox" | "radio";
  name?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  note?: string;
  children: ReactNode;
}) {
  const noteId = useId();
  return (
    <div className="access-option">
      <label className="checkbox">
        <input
          type={type}
          name={name}
          checked={checked}
          aria-describedby={note ? noteId : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{children}</span>
      </label>
      {note && (
        <p className="hint" id={noteId}>
          {note}
        </p>
      )}
    </div>
  );
}

function AccessForm({
  connection,
  state,
  passkeys,
  existing,
  renew,
  request,
  done,
  cancel,
}: {
  connection: NamedConnection;
  state: NamedState;
  /** Undefined until they're read. */
  passkeys?: PasskeyView[];
  /** Access to change: narrowing saves it, widening signs a replacement. */
  existing?: AccessGrantView;
  /** Sign the same access again for longer. */
  renew?: boolean;
  /** What work asked for: the form starts from it, and signing answers it. */
  request?: AccessRequest;
  done: (message: string) => void;
  cancel: () => void;
}) {
  const [start] = useState<AccessScope | undefined>(
    () => request?.scope ?? existing?.scope,
  );
  const group = useId();
  // Whose work. "Some" may name none, for access that's only an automation's.
  const [everyProject, setEveryProject] = useState(start?.to.projects === "*"),
    [someProjects, setSomeProjects] = useState<string[]>(
      start && start.to.projects !== "*" ? start.to.projects : [],
    ),
    [automations, setAutomations] = useState(start?.to.automations ?? []);
  const toProjects = everyProject ? "*" : someProjects;
  // New access covers the resources of the projects it's for, as they're
  // chosen; covering whatever the connection finds later is the owner's own
  // choice, never the default.
  const linked = linkedResources(
    connection.resources,
    toProjects === "*"
      ? "*"
      : [
          ...toProjects,
          ...automations.flatMap(
            (id) => state.automations.find((a) => a.id === id)?.projectId ?? [],
          ),
        ],
  );
  const [covers, setCovers] = useState<"linked" | "some" | "all">(
      !start ? "linked" : start.resources === "*" ? "all" : "some",
    ),
    [someResources, setSomeResources] = useState<AccessResource[]>(
      start && start.resources !== "*" ? start.resources : [],
    );
  const [everyRead, setEveryRead] = useState(
      start
        ? start.reads === "*"
        : // Nothing to grant when every read is built in.
          connection.reads.some((o) => !o.builtIn),
    ),
    [someReads, setSomeReads] = useState<string[]>(
      start && start.reads !== "*" ? start.reads : [],
    );
  const [writes, setWrites] = useState(start?.writes ?? []),
    [autoApprove, setAutoApprove] = useState(start?.autoApprove ?? []);
  // A change keeps its expiry unless the owner picks another.
  const [lasts, setLasts] = useState<"keep" | number>(
    existing && !renew ? "keep" : accessDefaultMs / 86400_000,
  );
  const [prepared, setPrepared] = useState<Prepared & { key: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [accessId, setAccessId] = useState(() => crypto.randomUUID());
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const normal = normalScope({
    resources:
      covers === "all" ? "*" : covers === "linked" ? linked : someResources,
    reads: everyRead ? "*" : someReads,
    writes,
    autoApprove,
    to: { projects: toProjects, automations },
  });
  const changing = !!existing && !renew;
  const unchanged =
    changing &&
    lasts === "keep" &&
    JSON.stringify(normal) === JSON.stringify(normalScope(existing.scope));
  // Taking away needs no passkey; anything more is a new signature.
  const narrowing =
    changing && lasts === "keep" && scopeWithin(normal, existing.scope);
  const key = JSON.stringify([accessId, connection.credential, normal, lasts]);
  // The statement is ready before the click, as Safari requires.
  useEffect(() => {
    if (narrowing) return setPrepared(undefined);
    let cancelled = false;
    void prepareAccess({
      accessId,
      connectionId: connection.id,
      credential: connection.credential,
      scope: normal,
      expiresAt:
        lasts === "keep"
          ? existing!.expiresAt
          : new Date(Date.now() + lasts * 86400_000).toISOString(),
    }).then((p) => !cancelled && setPrepared({ ...p, key }));
    return () => {
      cancelled = true;
    };
  }, [key, narrowing]);

  const writeOptions = withGone<AccessConnection["writes"][number]>(
    connection.writes,
    start?.writes ?? [],
    (id) => ({
      id,
      title: connection.names.operations.get(id)!,
      alwaysAsks: "Can't run without asking while it isn't offered",
    }),
  );
  // Kept from before: it may stay in a narrowing, but not be signed again.
  const cantRun = narrowing
    ? undefined
    : writeOptions.find((o) => o.alwaysAsks && autoApprove.includes(o.id));

  // What's still missing, in the order it's asked. No resources, or more
  // than a grant can name one by one, is refused by the server too: it's
  // never all of them by omission.
  const nobody = !everyProject && !someProjects.length && !automations.length;
  const problem = nobody
    ? "Choose the projects or automations it's for."
    : (accessResourcesProblem(normal.resources) ??
      (normal.reads !== "*" && !normal.reads.length && !normal.writes.length
        ? existing
          ? "Choose what it may read or change, or go back and revoke it."
          : "Choose what it may read or change."
        : cantRun &&
          `${cantRun.title} can't run without asking now. Choose another option for it.`));
  const noPasskey = !narrowing && passkeys && !passkeys.length;

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (narrowing) {
        await api(`/access/${existing.id}/narrow`, "POST", { scope: normal });
        if (live.current) done(`Reduced access on ${connection.name}.`);
        return;
      }
      if (prepared?.key !== key)
        throw new Error("Getting ready; try again in a moment.");
      const assertion = await signWithPasskey(prepared, passkeys ?? []);
      await api(`/connections/${connection.id}/access`, "POST", {
        id: accessId,
        scope: normal,
        expiresAt: prepared.expiresAt,
        assertion,
        ...(existing && { replaces: existing.id }),
        ...(request && { request: request.id }),
      });
      const g = await verdict(accessId);
      if (g.status !== "active") {
        // A refused grant keeps its id, so trying again signs a new one.
        setAccessId(crypto.randomUUID());
        throw new Error(g.error ?? "The runner refused the signature.");
      }
      if (live.current) done(`Access on ${connection.name} is active.`);
    } catch (e) {
      setError(passkeyError(e));
    } finally {
      setBusy(false);
    }
  };

  const { names } = state;
  const projectOptions = withGone(
    state.projects
      .filter((p) => !p.scope && !p.archivedAt)
      .map((p) => ({ id: p.id, name: names.projects.get(p.id)! })),
    start?.to.projects ?? [],
    (id) => ({ id, name: names.projects.get(id)! }),
  );
  const automationOptions = withGone(
    state.automations.map((a) => ({
      id: a.id,
      name: names.automations.get(a.id)!,
    })),
    start?.to.automations ?? [],
    (id) => ({ id, name: names.automations.get(id)! }),
  );
  const resourceOptions = withGone(
    connection.resources.map((r) => ({
      id: r.id,
      name: r.name,
      address: r.address,
    })),
    !start || start.resources === "*" ? [] : start.resources.map((r) => r.id),
    (id) => ({
      id,
      name: connection.names.resources.get(id)!,
      address: undefined,
    }),
  );
  const builtIn = connection.reads.filter((o) => o.builtIn);
  const readOptions = withGone<{ id: string; title: string }>(
    connection.reads.filter(
      (o) => !o.builtIn || (start?.reads ?? []).includes(o.id),
    ),
    start?.reads ?? [],
    (id) => ({ id, title: connection.names.operations.get(id)! }),
  );
  const linkedNames = linked.map(
    (r) => connection.resources.find((x) => x.id === r.id)?.name ?? r.id,
  );
  return (
    // Not a <form>: Settings is one already, and forms don't nest.
    <div
      role="form"
      className="access-form"
      aria-label={`Access on ${connection.name}`}
    >
      {request && (
        <div className="access-asked">
          <strong>
            Asked for by work in{" "}
            {names.projects.get(request.projectId) ?? "a project"}
          </strong>
          <p>{request.reason}</p>
          <p className="hint">You can change anything before you sign it.</p>
        </div>
      )}
      <fieldset>
        <legend>Who can use it</legend>
        <p className="hint">
          Covers your sessions and the Workspace's work in these projects.
          Automations' own runs are covered only if you choose them.
        </p>
        <Option
          type="radio"
          name={`${group}-projects`}
          checked={everyProject}
          onChange={() => setEveryProject(true)}
        >
          All projects, including new ones
        </Option>
        <Option
          type="radio"
          name={`${group}-projects`}
          checked={!everyProject}
          onChange={() => setEveryProject(false)}
        >
          Only the projects I choose
        </Option>
        {!everyProject && (
          <div className="access-choices" role="group" aria-label="Projects">
            {projectOptions.map((p) => (
              <Option
                key={p.id}
                checked={someProjects.includes(p.id)}
                onChange={(on) =>
                  setSomeProjects(toggle(someProjects, p.id, on))
                }
              >
                {p.name}
              </Option>
            ))}
            {!projectOptions.length && <p className="hint">No projects yet.</p>}
          </div>
        )}
        {!!automationOptions.length && (
          <div role="group" aria-label="Automations">
            <h4>Automations</h4>
            <div className="access-choices flush">
              {automationOptions.map((a) => (
                <Option
                  key={a.id}
                  checked={automations.includes(a.id)}
                  onChange={(on) =>
                    setAutomations(toggle(automations, a.id, on))
                  }
                >
                  {a.name}
                </Option>
              ))}
            </div>
          </div>
        )}
      </fieldset>
      <fieldset>
        <legend>Resources</legend>
        <Option
          type="radio"
          name={`${group}-resources`}
          checked={covers === "linked"}
          onChange={() => setCovers("linked")}
          note={
            nobody
              ? "Follows who can use it, chosen above."
              : linkedNames.length
                ? linkedNames.map(quoted).join(", ")
                : "None are linked. Choose them yourself below."
          }
        >
          {everyProject
            ? "Those linked to your projects now"
            : "Those linked to what I chose above"}
        </Option>
        <Option
          type="radio"
          name={`${group}-resources`}
          checked={covers === "some"}
          onChange={() => {
            // Starts from what was covered until now.
            if (covers === "linked" || !someResources.length)
              setSomeResources(linked);
            setCovers("some");
          }}
        >
          Only the ones I choose
        </Option>
        {covers === "some" && (
          <div
            className="access-choices"
            role="group"
            aria-label={`Resources of ${connection.name}`}
          >
            {resourceOptions.map((r) => (
              <Option
                key={r.id}
                checked={someResources.some((x) => x.id === r.id)}
                onChange={(on) =>
                  setSomeResources([
                    ...someResources.filter((x) => x.id !== r.id),
                    ...(on
                      ? [{ id: r.id, ...(r.address && { address: r.address }) }]
                      : []),
                  ])
                }
              >
                {r.name}
              </Option>
            ))}
            {!resourceOptions.length && (
              <p className="hint">None found on this connection yet.</p>
            )}
          </div>
        )}
        <Option
          type="radio"
          name={`${group}-resources`}
          checked={covers === "all"}
          onChange={() => setCovers("all")}
        >
          All of {connection.name}, including any added later
        </Option>
      </fieldset>
      {(!!connection.reads.length || !!readOptions.length || everyRead) && (
        <fieldset>
          <legend>What it can read</legend>
          {!!builtIn.length && (
            <p className="hint">
              Always available, without access:{" "}
              {builtIn.map((o) => o.title).join(", ")}.
            </p>
          )}
          {(!!readOptions.length || everyRead) && (
            <>
              <Option
                type="radio"
                name={`${group}-reads`}
                checked={everyRead}
                onChange={() => setEveryRead(true)}
              >
                Everything it offers, including any added later
              </Option>
              <Option
                type="radio"
                name={`${group}-reads`}
                checked={!everyRead}
                onChange={() => setEveryRead(false)}
              >
                {readOptions.length
                  ? "Only what I choose"
                  : "Only what's always available"}
              </Option>
              {!everyRead && !!readOptions.length && (
                <div className="access-choices" role="group" aria-label="Reads">
                  {readOptions.map((o) => (
                    <Option
                      key={o.id}
                      checked={someReads.includes(o.id)}
                      onChange={(on) =>
                        setSomeReads(toggle(someReads, o.id, on))
                      }
                    >
                      {o.title}
                    </Option>
                  ))}
                </div>
              )}
            </>
          )}
        </fieldset>
      )}
      {!!writeOptions.length && (
        <fieldset>
          <legend>What it can change</legend>
          <ul className="access-writes">
            {writeOptions.map((o) => {
              const auto = autoApprove.includes(o.id);
              const noteId = `${group}-write-${o.id}`;
              return (
                <li key={o.id}>
                  <span>
                    {o.title}
                    {o.alwaysAsks && (
                      <small className="hint" id={noteId}>
                        {o.alwaysAsks}
                      </small>
                    )}
                  </span>
                  <Select
                    aria-label={o.title}
                    aria-describedby={o.alwaysAsks ? noteId : undefined}
                    value={auto ? "auto" : writes.includes(o.id) ? "ask" : "no"}
                    onChange={(e) => {
                      const to = e.target.value;
                      setWrites(toggle(writes, o.id, to !== "no"));
                      setAutoApprove(toggle(autoApprove, o.id, to === "auto"));
                    }}
                  >
                    <option value="no">Not allowed</option>
                    <option value="ask">Ask me each time</option>
                    {(!o.alwaysAsks || auto) && (
                      <option value="auto">Without asking</option>
                    )}
                  </Select>
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}
      <fieldset>
        <legend>How long it lasts</legend>
        <Select
          className="access-lasts"
          aria-label="How long it lasts"
          value={lasts}
          onChange={(e) =>
            setLasts(
              e.target.value === "keep" ? "keep" : Number(e.target.value),
            )
          }
        >
          {changing && (
            <option value="keep">
              Until {day(existing.expiresAt)}, as now
            </option>
          )}
          {durations.map((d) => (
            <option key={d} value={d}>
              {d} days{changing ? " from now" : ""}
            </option>
          ))}
        </Select>
      </fieldset>
      <div className="access-footer">
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="access-summary" aria-live="polite">
          {problem ? (
            <p>{problem}</p>
          ) : (
            describeScope(normal, connection, state, 3).map((line) => (
              <p key={line}>{line}</p>
            ))
          )}
          {!problem && changing && !unchanged && (
            <p className="hint">
              {narrowing
                ? "This only takes access away, so it needs no passkey."
                : "This adds access, so it needs your passkey."}
            </p>
          )}
          {noPasskey && (
            <p className="hint">
              Signing needs a passkey. Add one under Passkeys in Accounts first.
            </p>
          )}
        </div>
        <div className="access-buttons">
          <button type="button" onClick={cancel}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => void submit()}
            disabled={
              busy ||
              !!problem ||
              unchanged ||
              (!narrowing && (!prepared || !passkeys?.length))
            }
          >
            {busy
              ? narrowing
                ? "Saving…"
                : "Signing…"
              : narrowing
                ? "Save"
                : "Sign with passkey"}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The form on a page of its own within Accounts, holding what it opened with.
 * The list refreshes behind it, but nothing the owner is reviewing changes
 * unless they change it: a resource linked meanwhile never joins what's
 * signed, and a request stays while its signature is checked.
 */
function AccessPage({
  editing,
  state,
  passkeys,
  done,
  back,
}: {
  editing: AccessEditing;
  state: NamedState;
  passkeys?: PasskeyView[];
  done: (message: string) => void;
  back: () => void;
}) {
  const [opened] = useState(() => ({
    state,
    connection: state.connections.find((c) => c.id === editing.connectionId),
    existing: state.grants.find(
      (g) => g.id === editing.grantId && g.status === "active",
    ),
    request: state.requests.find((r) => r.id === editing.requestId),
  }));
  const { connection, existing, request } = opened;
  const gone =
    !connection ||
    (editing.grantId && !existing) ||
    (editing.requestId && !request);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const panel = heading.current?.closest(".settings-panel");
    if (panel) panel.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section className="settings-section access-page" aria-label="Access">
      <button type="button" className="access-back" onClick={back}>
        <Icon icon={ChevronLeft} /> Accounts
      </button>
      <h3 ref={heading} tabIndex={-1}>
        {editing.renew
          ? "Renew access to"
          : editing.grantId
            ? "Change access to"
            : editing.requestId
              ? "Review access to"
              : "Add access to"}{" "}
        {connection?.name ?? "a connection"}
      </h3>
      {gone ? (
        <p>
          {editing.requestId
            ? "This request isn't waiting any more: it was signed, turned down or withdrawn."
            : "This access isn't in use any more."}
        </p>
      ) : (
        <AccessForm
          connection={connection}
          state={opened.state}
          passkeys={passkeys}
          existing={existing}
          renew={editing.renew}
          request={request}
          done={done}
          cancel={back}
        />
      )}
    </section>
  );
}

/** One grant in the list: how it stands, what it covers, what can be done. */
function GrantRow({
  grant: g,
  lines,
  change,
  renew,
  revoke,
}: {
  grant: AccessGrantView;
  lines: string[];
  change: () => void;
  renew: () => void;
  revoke: () => void;
}) {
  return (
    <div className="access-grant" role="group" aria-label={`Access ${g.id}`}>
      <div className="access-grant-head">
        <span className={`operations-state ${statusClass[g.status]}`}>
          {statusWords[g.status]}
        </span>
        <small>
          {g.status === "active" || g.status === "verifying"
            ? `Until ${day(g.expiresAt)}`
            : g.status === "expired"
              ? day(g.expiresAt)
              : day(g.revokedAt ?? g.updatedAt)}
          {g.syncing && " · telling the runner"}
        </small>
        {g.status === "active" && (
          <span className="access-grant-actions">
            {g.renewable && (
              <button type="button" onClick={renew}>
                Renew
              </button>
            )}
            <button type="button" onClick={change}>
              Change
            </button>
            <button type="button" onClick={revoke}>
              Revoke
            </button>
          </span>
        )}
      </div>
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {g.error && (
        <p role="alert" className="error-text">
          {g.error}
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
  editing,
  setEditing,
}: {
  projects: Project[];
  /** The access whose page is open, instead of the list. */
  editing?: AccessEditing;
  setEditing: (editing: AccessEditing | undefined) => void;
}) {
  const [loaded, setLoaded] = useState<AccessState>(),
    [passkeys, setPasskeys] = useState<PasskeyView[]>(),
    [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const state = useMemo(
    () => loaded && withDistinctNames(loaded, projects),
    [loaded, projects],
  );
  const load = () =>
    api<AccessState>("/access").then(
      (value) => {
        setLoaded(value);
        setError("");
      },
      (e) => setError((e as Error).message),
    );
  const loadPasskeys = () =>
    api<{ passkeys: PasskeyView[] }>("/passkeys").then(
      (p) => setPasskeys(p.passkeys),
      () => undefined,
    );
  useEffect(() => {
    void load();
    void loadPasskeys();
    const timer = setInterval(() => {
      void load();
      // One added below, in Passkeys, can sign here without reopening.
      void loadPasskeys();
    }, 10_000);
    return () => clearInterval(timer);
  }, []);
  // Leaving the page returns to the connection it was for.
  const section = useRef<HTMLElement>(null),
    left = useRef<string>(undefined);
  useEffect(() => {
    if (editing) {
      left.current = editing.connectionId;
      return;
    }
    if (!left.current) return;
    const row = section.current?.querySelector<HTMLElement>(
      `[data-access-connection="${left.current}"]`,
    );
    left.current = undefined;
    row?.scrollIntoView({ block: "center" });
    row?.querySelector("button")?.focus({ preventScroll: true });
  }, [editing]);
  if (editing && state)
    return (
      <AccessPage
        key={JSON.stringify(editing)}
        editing={editing}
        state={state}
        passkeys={passkeys}
        done={(message) => {
          setNotice(message);
          setEditing(undefined);
          void load();
        }}
        back={() => setEditing(undefined)}
      />
    );
  if (!state?.connections.length) return null;
  const canSign = !!passkeys?.length;
  const open = (next: AccessEditing) => {
    setNotice("");
    setEditing(next);
  };
  const revoke = (g: AccessGrantView, lines: string[]) => {
    if (
      !confirm(
        [`Revoke this access on ${g.connectionName}?`, ...lines].join("\n\n"),
      )
    )
      return;
    api(`/access/${g.id}/revoke`, "POST").then(
      () => {
        setNotice(`Revoked access on ${g.connectionName}.`);
        void load();
      },
      (e) => setError((e as Error).message),
    );
  };
  return (
    <section ref={section} className="settings-section" aria-label="Access">
      <h3>Access</h3>
      <p className="hint">
        What agents and automations may use on each connection without asking
        you every time. You sign it with a passkey; taking it away needs none.
      </p>
      {passkeys && !canSign && (
        <p className="hint">Add a passkey below to sign access.</p>
      )}
      {notice && (
        <p role="status" className="access-notice">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <ul
        className="operations-list access-list"
        aria-label="Access by connection"
      >
        {state.connections.map((c) => {
          const grants = state.grants.filter(
            (g) =>
              g.connectionId === c.id &&
              (g.status === "active" ||
                g.status === "verifying" ||
                Date.parse(g.updatedAt) > Date.now() - 7 * 86400_000),
          );
          // Ended access folds away, once the runner knows it ended.
          const ended = (g: AccessGrantView) =>
            g.status === "expired" || (g.status === "revoked" && !g.syncing);
          const past = grants.filter(ended);
          const asked = state.requests.filter((r) => r.connectionId === c.id);
          const rows = (list: AccessGrantView[]) =>
            list.map((g) => {
              const lines = describeScope(g.scope, c, state);
              return (
                <GrantRow
                  key={g.id}
                  grant={g}
                  lines={lines}
                  change={() => open({ connectionId: c.id, grantId: g.id })}
                  renew={() =>
                    open({ connectionId: c.id, grantId: g.id, renew: true })
                  }
                  revoke={() => revoke(g, lines)}
                />
              );
            });
          return (
            <li key={c.id} data-access-connection={c.id}>
              <div className="operations-row">
                <strong>{c.name}</strong>
                {!grants.some((g) => g.status === "active") && (
                  <small>Only what's built in</small>
                )}
                <div className="operations-actions">
                  <button
                    type="button"
                    disabled={!canSign}
                    onClick={() => open({ connectionId: c.id })}
                  >
                    Add access
                  </button>
                </div>
              </div>
              {asked.map((r) => (
                <div
                  key={r.id}
                  className="access-grant"
                  role="group"
                  aria-label={`Request ${r.id}`}
                >
                  <div className="access-grant-head">
                    <span className="operations-state blocked">Asked for</span>
                    <span className="access-grant-actions">
                      <button
                        type="button"
                        onClick={() =>
                          api(`/approvals/${r.id}/discard`, "POST").then(
                            () => {
                              setNotice(
                                `Turned down the request on ${c.name}.`,
                              );
                              void load();
                            },
                            (e) => setError((e as Error).message),
                          )
                        }
                      >
                        Turn down
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          open({ connectionId: c.id, requestId: r.id })
                        }
                      >
                        Review
                      </button>
                    </span>
                  </div>
                  <p>“{r.reason}”</p>
                  {describeScope(r.scope, c, state).map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </div>
              ))}
              {rows(grants.filter((g) => !ended(g)))}
              {!!past.length && (
                <details className="access-past">
                  <summary>Ended in the last week ({past.length})</summary>
                  {rows(past)}
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
