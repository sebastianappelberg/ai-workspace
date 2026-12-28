// A project's automations and their runs, in its Operations area: the list
// with an editor and Run now, and the Runs view beside the activity feed.
import { useEffect, useState } from "react";
import type {
  AutomationView,
  Grant,
  Model,
  Project,
  RunView,
  TurnMode,
} from "../shared/types.ts";
import { grants } from "../shared/types.ts";
import {
  signalLabels,
  triggerKinds,
  workspaceTriggers,
  type TriggerKind,
} from "../shared/signals.ts";
import { api } from "./ui.tsx";
import { SnippetTextarea } from "./Snippets.tsx";
import { automationModel } from "../shared/models.ts";
import {
  ModelFields,
  modelLabel,
  type AutomationModelOptions,
} from "./Models.tsx";
import type { AccessGrantView } from "../contract/access.ts";

const grantLabels: Record<Grant, string> = {
  read: "Read and report",
  build: "Build",
  review_fix: "Build, then review and fix",
  draft_pr: "Build, then open a draft PR",
  merge_main: "Build, then merge to main",
};
const orchestrateGrantLabels: Record<Grant, string> = {
  read: "Read and report",
  build: "Orchestrate: start and steer sub-sessions",
  review_fix: "Orchestrate, and review and fix sub-sessions",
  draft_pr: "Orchestrate, and open draft PRs for sub-sessions",
  merge_main: "Orchestrate, and merge sub-sessions to main",
};
/** In the Workspace, a run builds nothing itself: it coordinates. */
const workspaceGrantLabels: Record<Grant, string> = {
  read: "Read and report",
  build: "Coordinate: propose operations, start and message sessions",
  review_fix: "Coordinate, and have the sessions it starts reviewed and fixed",
  draft_pr: "Coordinate, and open draft PRs of the sessions it starts",
  merge_main: "Coordinate, and merge the sessions it starts to main",
};
const statusLabels: Record<RunView["status"], string> = {
  pending: "Starting",
  started: "Running",
  skipped: "Skipped",
  succeeded: "Done",
  failed: "Failed",
  needs_owner: "Needs you",
};
function when(at?: string) {
  return at ? new Date(at).toLocaleString() : "";
}

type Draft = {
  model?: Model;
  name: string;
  trigger: TriggerKind;
  cron: string;
  tz: string;
  prompt: string;
  mode: TurnMode;
  grant: Grant;
  enabled: boolean;
  concurrent: number;
  perDay: number;
  maxDepth: number;
  quotaFloor: string;
};
const draftOf = (a?: AutomationView): Draft => ({
  model: a?.action.model,
  name: a?.name ?? "",
  trigger: a?.trigger.kind ?? "schedule.fired",
  cron: a?.schedule?.cron ?? "0 9 * * 1-5",
  tz:
    a?.schedule?.tz ??
    Intl.DateTimeFormat().resolvedOptions().timeZone ??
    "UTC",
  prompt: a?.action.prompt ?? "",
  mode: a?.action.mode ?? "build",
  grant: a?.grant ?? "build",
  enabled: a?.enabled ?? true,
  concurrent: a?.limits.concurrent ?? 1,
  perDay: a?.limits.perDay ?? 5,
  maxDepth: a?.limits.maxDepth ?? 1,
  quotaFloor:
    a?.limits.quotaFloor === undefined ? "" : String(a.limits.quotaFloor),
});

/** One active grant's part for an automation, in words. */
function accessWords(g: AccessGrantView) {
  const s = g.scope;
  const reads =
    s.reads === "*" ? "every read" : s.reads.length ? s.reads.join(", ") : "";
  const parts = [
    reads && `reads ${reads}`,
    s.writes.length &&
      `proposes ${s.writes.filter((w) => !s.autoApprove.includes(w)).join(", ") || "nothing else"}`,
    s.autoApprove.length && `${s.autoApprove.join(", ")} without asking`,
  ].filter(Boolean);
  return `${g.connectionName}: ${parts.join("; ") || "nothing"}`;
}
/**
 * What an automation may do on connections on its own: each active access
 * grant that names it. Access is changed in Settings, with a passkey.
 */
function AutomationAccess({ automationId }: { automationId: string }) {
  const [grants, setGrants] = useState<AccessGrantView[]>();
  useEffect(() => {
    let live = true;
    void api<{ grants: AccessGrantView[] }>("/access").then(
      (a) => live && setGrants(a.grants),
      () => live && setGrants([]),
    );
    return () => {
      live = false;
    };
  }, [automationId]);
  if (!grants) return null;
  const mine = grants.filter(
    (g) =>
      g.status === "active" && g.scope.to.automations.includes(automationId),
  );
  return (
    <div
      role="group"
      className="automation-access"
      aria-label="Access on connections"
    >
      <strong>On connections</strong>
      {mine.length ? (
        <ul>
          {mine.map((g) => (
            <li key={g.id}>
              {accessWords(g)} · until{" "}
              {new Date(g.expiresAt).toLocaleDateString()}
            </li>
          ))}
        </ul>
      ) : (
        <p className="hint">
          Only what's built in. Access you sign in Settings → Accounts → Access
          can name this automation.
        </p>
      )}
    </div>
  );
}
function Editor({
  modelOptions,
  automation,
  workspace,
  save,
  cancel,
}: {
  modelOptions: AutomationModelOptions;
  automation?: AutomationView;
  /** One of the Workspace's own, whose runs work across projects. */
  workspace?: boolean;
  save: (body: Record<string, unknown>) => Promise<boolean>;
  cancel: () => void;
}) {
  const [d, setD] = useState(() => draftOf(automation));
  const set = (patch: Partial<Draft>) => setD({ ...d, ...patch });
  const builtIn = !!automation?.builtIn;
  // Other signals belong to a project and never reach the Workspace; one
  // saved before keeps showing what it is.
  const triggers: readonly TriggerKind[] = workspace
    ? [
        ...workspaceTriggers,
        ...(automation &&
        !(workspaceTriggers as readonly string[]).includes(
          automation.trigger.kind,
        )
          ? [automation.trigger.kind]
          : []),
      ]
    : triggerKinds;
  const labels = workspace
    ? workspaceGrantLabels
    : d.mode === "orchestrate" && d.grant !== "read"
      ? orchestrateGrantLabels
      : grantLabels;
  // The editor has no field for a trigger's filter: it keeps the one set
  // through the API or the Workspace while the trigger stays the same.
  const filter =
    automation?.trigger.kind === d.trigger
      ? automation.trigger.filter
      : undefined;
  const filtered = Object.entries(filter ?? {});
  return (
    <form
      className="operations-form"
      aria-label={automation ? `Edit ${automation.name}` : "New automation"}
      onSubmit={(event) => {
        event.preventDefault();
        void save({
          name: d.name,
          enabled: d.enabled,
          ...(!builtIn && {
            trigger: { kind: d.trigger, ...(filter && { filter }) },
          }),
          ...(!builtIn &&
            d.trigger === "schedule.fired" && {
              schedule: { cron: d.cron, tz: d.tz },
            }),
          // The grant decides Plan for read; otherwise Build or Orchestrate.
          action: {
            prompt: d.prompt,
            ...(!workspace &&
              !builtIn &&
              d.grant !== "read" && {
                mode: d.mode === "orchestrate" ? "orchestrate" : "build",
              }),
            ...(d.model
              ? { model: d.model }
              : automation
                ? { model: null }
                : {}),
          },
          grant: d.grant,
          limits: {
            concurrent: d.concurrent,
            perDay: d.perDay,
            maxDepth: d.maxDepth,
            ...(d.quotaFloor.trim() && { quotaFloor: Number(d.quotaFloor) }),
          },
        });
      }}
    >
      <label>
        Name
        <input
          required
          autoFocus
          value={d.name}
          onChange={(e) => set({ name: e.target.value })}
        />
      </label>
      {!builtIn && (
        <label>
          Starts when
          <select
            value={d.trigger}
            onChange={(e) => set({ trigger: e.target.value as TriggerKind })}
          >
            {triggers.map((kind) => (
              <option key={kind} value={kind}>
                {signalLabels[kind]}
              </option>
            ))}
          </select>
        </label>
      )}
      {!!filtered.length && (
        <p className="hint">
          Only when{" "}
          {filtered.map(([key, value]) => `${key} is ${value}`).join(", ")}
        </p>
      )}
      {!builtIn && d.trigger === "schedule.fired" && (
        <>
          <label>
            Schedule (cron: minute hour day month weekday)
            <input
              required
              value={d.cron}
              onChange={(e) => set({ cron: e.target.value })}
            />
          </label>
          <label>
            Time zone
            <input
              required
              value={d.tz}
              onChange={(e) => set({ tz: e.target.value })}
            />
          </label>
        </>
      )}
      <label>
        Instructions for each run
        <SnippetTextarea
          required
          rows={5}
          value={d.prompt}
          onChange={(prompt) => set({ prompt })}
        />
      </label>
      {!workspace && !builtIn && d.grant !== "read" && (
        <label>
          Session mode
          <select
            value={d.mode === "orchestrate" ? "orchestrate" : "build"}
            onChange={(e) => set({ mode: e.target.value as TurnMode })}
          >
            <option value="build">Build: edits code directly</option>
            <option value="orchestrate">
              Orchestrate: delegates via sub-sessions
            </option>
          </select>
        </label>
      )}
      <label>
        Each run may
        <select
          value={d.grant}
          onChange={(e) => set({ grant: e.target.value as Grant })}
        >
          {grants.map((g) => (
            <option key={g} value={g}>
              {labels[g]}
            </option>
          ))}
        </select>
      </label>
      {workspace && (
        <p className="hint">
          Each run is a Workspace session working across your projects. To
          propose operations it needs Coordinate or more, and access you sign in
          Settings → Accounts → Access that names this automation.
        </p>
      )}
      <section aria-label="Automation model">
        <label className="checkbox">
          <input
            type="checkbox"
            checked={!!d.model}
            onChange={(e) =>
              set({
                model: e.target.checked
                  ? automationModel(d, modelOptions.automation)
                  : undefined,
              })
            }
          />
          Override model
        </label>
        {d.model ? (
          <ModelFields
            value={d.model}
            onChange={(model) => set({ model })}
            catalogs={modelOptions.catalogs}
            defaults={modelOptions.defaults}
          />
        ) : (
          <p className="hint">
            Uses default automation model:{" "}
            {modelLabel(modelOptions.automation, modelOptions.catalogs)}.
          </p>
        )}
      </section>
      {automation && <AutomationAccess automationId={automation.id} />}
      <fieldset className="automation-limits">
        <legend>Limits</legend>
        <label>
          At once
          <input
            type="number"
            min={1}
            max={10}
            value={d.concurrent}
            onChange={(e) => set({ concurrent: Number(e.target.value) })}
          />
        </label>
        <label>
          Per day
          <input
            type="number"
            min={1}
            max={100}
            value={d.perDay}
            onChange={(e) => set({ perDay: Number(e.target.value) })}
          />
        </label>
        <label>
          Chain depth
          <input
            type="number"
            min={1}
            max={5}
            value={d.maxDepth}
            onChange={(e) => set({ maxDepth: Number(e.target.value) })}
          />
        </label>
        <label>
          Quota floor (% left)
          <input
            type="number"
            min={0}
            max={100}
            value={d.quotaFloor}
            onChange={(e) => set({ quotaFloor: e.target.value })}
          />
        </label>
      </fieldset>
      <label className="checkbox">
        <input
          type="checkbox"
          checked={d.enabled}
          onChange={(e) => set({ enabled: e.target.checked })}
        />
        On
      </label>
      <div className="operations-buttons">
        <button type="submit" className="primary">
          {automation ? "Save automation" : "Create automation"}
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function RunRow({
  run,
  open,
}: {
  run: RunView;
  open: (sessionId: string) => void;
}) {
  return (
    <li>
      <div className="operations-row">
        <span>
          <strong>{run.automationName ?? "Deleted automation"}</strong> ·{" "}
          {run.signalLabel}
          {run.signal.summary ? `: ${run.signal.summary}` : ""}
        </span>
        <small className="operations-actions">
          <span>{statusLabels[run.status]}</span>
          {run.reason && <span> · {run.reason}</span>}
          {run.sessionId && (
            <>
              {" · "}
              <button
                type="button"
                className="link"
                onClick={() => open(run.sessionId!)}
              >
                {run.sessionTitle ?? "Open session"}
              </button>
            </>
          )}
          {" · "}
          <time dateTime={run.createdAt}>{when(run.createdAt)}</time>
        </small>
      </div>
    </li>
  );
}

/** Runs: upcoming, running, needing the owner, and finished. */
function Runs({
  automations,
  runs,
  open,
}: {
  automations: AutomationView[];
  runs: RunView[];
  open: (sessionId: string) => void;
}) {
  const upcoming = automations.filter((a) => a.nextAt);
  const running = runs.filter(
    (r) => r.status === "pending" || r.status === "started",
  );
  const needs = runs.filter((r) => r.status === "needs_owner");
  const finished = runs.filter(
    (r) =>
      r.status === "succeeded" ||
      r.status === "failed" ||
      r.status === "skipped",
  );
  if (!upcoming.length && !runs.length) return null;
  const group = (title: string, list: RunView[]) =>
    !!list.length && (
      <>
        <h3>{title}</h3>
        <ul className="operations-list" aria-label={title}>
          {list.map((r) => (
            <RunRow key={r.id} run={r} open={open} />
          ))}
        </ul>
      </>
    );
  return (
    <section className="operations-runs" aria-label="Runs">
      <h2>Runs</h2>
      {!!upcoming.length && (
        <>
          <h3>Upcoming</h3>
          <ul className="operations-list" aria-label="Upcoming">
            {upcoming.map((a) => (
              <li key={a.id}>
                <div className="operations-row">
                  <span>{a.name}</span>
                  <small className="operations-actions">
                    <time dateTime={a.nextAt}>{when(a.nextAt)}</time>
                  </small>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {group("Running", running)}
      {group("Needs you", needs)}
      {group("Finished", finished.slice(0, 30))}
    </section>
  );
}

export function Automations({
  modelOptions,
  project,
  automations,
  runs,
  reload,
  open,
}: {
  modelOptions: AutomationModelOptions;
  project: Project;
  /** Loaded with the rest of Operations, so the page appears in one paint. */
  automations: AutomationView[];
  runs: RunView[];
  reload: () => Promise<unknown>;
  open: (sessionId: string) => void;
}) {
  const [editing, setEditing] = useState<string | "new">(),
    [error, setError] = useState("");
  useEffect(() => setEditing(undefined), [project.id]);
  const act = async (path: string, method: string, body?: unknown) => {
    try {
      await api(path, method, body);
      setError("");
      await reload();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  return (
    <>
      <Runs automations={automations} runs={runs} open={open} />
      <section aria-label="Automations">
        <h2>Automations</h2>
        <p className="hint">
          Work that starts by itself when something happens. Each run is a new
          session here, and goes only as far as its automation allows.
        </p>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {!!automations.length && (
          <ul className="operations-list" aria-label="Automations">
            {automations.map((a) =>
              editing === a.id ? (
                <li key={a.id}>
                  <Editor
                    modelOptions={modelOptions}
                    automation={a}
                    workspace={!!project.scope}
                    cancel={() => setEditing(undefined)}
                    save={(body) =>
                      act(`/automations/${a.id}`, "PATCH", body).then(
                        (done) => {
                          if (done) setEditing(undefined);
                          return done;
                        },
                      )
                    }
                  />
                </li>
              ) : (
                <li key={a.id}>
                  <div className="operations-row">
                    <span>
                      <strong>{a.name}</strong> · {signalLabels[a.trigger.kind]}
                      {a.schedule
                        ? ` (${a.schedule.cron}, ${a.schedule.tz})`
                        : ""}{" "}
                      ·{" "}
                      {
                        (project.scope
                          ? workspaceGrantLabels
                          : a.action.mode === "orchestrate"
                            ? orchestrateGrantLabels
                            : grantLabels)[a.grant]
                      }
                      {!a.enabled && " · Off"}
                    </span>
                    <small className="operations-actions">
                      {a.lastRun && (
                        <span>
                          Last run: {statusLabels[a.lastRun.status]}{" "}
                          {when(a.lastRun.createdAt)}
                        </span>
                      )}
                      {a.attention && (
                        <span className="error-text">
                          {a.attention.message} (since {when(a.attention.since)}
                          )
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={!a.enabled}
                        onClick={() =>
                          void act(`/automations/${a.id}/run`, "POST", {
                            requestId: crypto.randomUUID(),
                          })
                        }
                      >
                        Run now
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void act(`/automations/${a.id}`, "PATCH", {
                            enabled: !a.enabled,
                          })
                        }
                      >
                        {a.enabled ? "Turn off" : "Turn on"}
                      </button>
                      <button type="button" onClick={() => setEditing(a.id)}>
                        Edit
                      </button>
                      {!a.builtIn && (
                        <button
                          type="button"
                          onClick={() =>
                            void act(`/automations/${a.id}`, "DELETE")
                          }
                        >
                          Delete
                        </button>
                      )}
                    </small>
                  </div>
                </li>
              ),
            )}
          </ul>
        )}
        {editing === "new" ? (
          <Editor
            modelOptions={modelOptions}
            workspace={!!project.scope}
            cancel={() => setEditing(undefined)}
            save={(body) =>
              act("/automations", "POST", {
                ...body,
                projectId: project.id,
              }).then((done) => {
                if (done) setEditing(undefined);
                return done;
              })
            }
          />
        ) : (
          <div className="operations-add">
            <button type="button" onClick={() => setEditing("new")}>
              New automation
            </button>
          </div>
        )}
      </section>
    </>
  );
}
