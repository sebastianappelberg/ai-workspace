import { useState } from "react";
import type {
  DefinitionValidation,
  EnvironmentDefinition,
  Project,
  SessionView,
} from "../shared/types.ts";
import { Markdown } from "./Primitives.tsx";
import { ResourcePanel, TokenUsagePanel } from "./Telemetry.tsx";
import type { ActionRunner } from "./app-types.ts";
import { api } from "./ui.tsx";

/** What became of the owner's latest save of this definition to the project. */
function SaveValidation({
  validation,
  onFlag,
  disabled,
}: {
  validation?: DefinitionValidation;
  onFlag: () => void;
  disabled: boolean;
}) {
  if (!validation) return null;
  if (validation.status === "running")
    return (
      <p className="hint">
        Validating: setup, start, the test command and any pre-merge tests run
        before the project default changes.
      </p>
    );
  if (validation.status === "passed")
    return (
      <p className="hint">
        Saved as the project default: setup, start and its tests passed.
      </p>
    );
  if (validation.status === "flagged")
    return (
      <p className="hint warning">
        Saved as the project default, flagged: {validation.reason}
      </p>
    );
  return (
    <div className="save-validation">
      <p className="hint warning">
        Not saved to the project:{" "}
        {validation.step ? `${validation.step} failed` : "validation failed"}
        {validation.exitCode !== undefined &&
          ` (exit code ${validation.exitCode})`}
        . The agent is fixing it in this session and saves it once it passes.
      </p>
      {validation.output && (
        <details>
          <summary>Failure output</summary>
          <pre className="code-input">{validation.output}</pre>
        </details>
      )}
      <button type="button" disabled={disabled} onClick={onFlag}>
        Save anyway (flagged)
      </button>
    </div>
  );
}

function EnvironmentForm({
  path,
  definition,
  validation,
  disabled,
  action,
}: {
  path: string;
  definition: EnvironmentDefinition;
  validation?: DefinitionValidation;
  disabled: boolean;
  action: ActionRunner;
}) {
  const [value, setValue] = useState(JSON.stringify(definition, null, 2));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        // The definition is proven in the session before the project saves it.
        void action(() =>
          api(path + "/environment", "PATCH", {
            definition: JSON.parse(value),
            saveProject: true,
          }),
        );
      }}
    >
      <label>
        Environment definition
        <textarea
          className="code-input"
          rows={14}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={disabled}
        />
      </label>
      <button disabled={disabled}>Save and prepare</button>
      <p className="hint">
        Prepares the session with this definition and runs its test command. It
        becomes the project default only when setup, start and the tests pass,
        including any <code>testBeforeMerge</code>; otherwise the agent fixes
        it. Code and data volumes remain available.
      </p>
      <SaveValidation
        validation={validation}
        disabled={disabled}
        onFlag={() =>
          void action(() =>
            api(path + "/environment", "PATCH", {
              definition: JSON.parse(value),
              saveProject: true,
              flag: {},
            }),
          )
        }
      />
      <p className="hint">
        Set <code>refresh</code> to a build command for applications without hot
        reload. Changes then rebuild and restart the preview while keeping
        services and data. Set <code>testOnTurn: true</code> to run the full
        test command after every edit; otherwise the agent chooses targeted
        checks. Set <code>testBeforeMerge</code> to a command for slower tests
        that run once per merge or draft PR instead: after its review passes and
        before anything is published. The preview is then opened once to check
        that it starts. Failures go back to the agent. Watching development
        servers can set <code>refreshOnPrepare: false</code>
        to skip the initial build while retaining explicit rebuilds. The preview
        starts with <b>Start preview</b> or a visit to its address and stops
        after <code>idleMinutes</code>
        without use; set <code>previewAlwaysOn: true</code> to keep it running
        with the environment, for an application that is slow to start. To reuse
        installed dependencies across sessions, set <code>setupCache</code> with
        tracked input files and ignored directories, for example{" "}
        <code>
          {
            '{"inputs":["package.json","package-lock.json"],"directories":["node_modules"]}'
          }
        </code>
        . Cached setup must have no other required per-session side effects.
      </p>
    </form>
  );
}

export function ContextPanel({
  path,
  view,
  project,
  hasRuntime,
  setup,
  action,
}: {
  path: string;
  view: SessionView;
  project: Project;
  hasRuntime?: boolean;
  setup: () => void;
  action: ActionRunner;
}) {
  const { session: s, environment: e } = view;
  const isWorkspace = !!project.scope;
  const showRuntime = hasRuntime ?? (!isWorkspace && !s.orchestrate);
  const [diagnostics, setDiagnostics] = useState("");
  return (
    <div className="context-panel">
      <h3>Session context</h3>
      <p className="hint">
        Conversation and artifacts are retained between turns. Document
        selection controls what is supplied next; deselecting a document doesn’t
        erase earlier conversation context.
      </p>
      {showRuntime && (
        <>
          <details>
            <summary>Session environment</summary>
            <p className="hint">
              {e.localDefinition
                ? `Own definition · tuned in this session by the ${e.localDefinition.by}. It keeps it when the project’s changes.`
                : "Uses the project’s definition, and follows it when the project’s changes."}
            </p>
            <EnvironmentForm
              path={path}
              definition={e.definition}
              validation={e.validation}
              disabled={!!s.activeExecutionId || s.writer === "delivery"}
              action={action}
            />
          </details>
          {e.startup && (
            <details>
              <summary>Startup timings</summary>
              <p>
                Workspace ready after{" "}
                {((e.startup.workspaceMs ?? 0) / 1000).toFixed(1)} seconds.
                {e.startup.previewMs !== undefined &&
                  ` ${e.definition.previewAlwaysOn ? "Preview checked after" : "The preview last opened in"} ${(e.startup.previewMs / 1000).toFixed(1)} seconds.`}
              </p>
              <table>
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Started after</th>
                  </tr>
                </thead>
                <tbody>
                  {e.startup.steps.map((step, index) => (
                    <tr key={index}>
                      <td>{step.name}</td>
                      <td>{(step.elapsedMs / 1000).toFixed(1)} s</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </>
      )}
      {!isWorkspace && (
        <p className="hint">
          {s.sourceId
            ? project.sources.find((r) => r.id === s.sourceId)?.name
            : "Workspace without a repository"}
        </p>
      )}
      {showRuntime && <ResourcePanel path={path} />}
      <TokenUsagePanel view={view} />
      <details>
        <summary>Advanced settings</summary>
        <label className="checkbox">
          <input
            type="checkbox"
            disabled={!!s.activeExecutionId || s.writer === "delivery"}
            checked={s.readOnly}
            onChange={(event) =>
              void action(() =>
                api(path, "PATCH", {
                  readOnly: event.target.checked,
                }),
              )
            }
          />{" "}
          Read-only lock
        </label>
        <p className="hint">
          {s.orchestrate
            ? "Prevent starting, steering, or delivering sub-sessions across clients. Unlock it to use Orchestrate mode again."
            : "Prevent code changes, manual editing, and delivery for this session across clients. Unlock it to use Build mode again."}
        </p>
      </details>
      <details>
        <summary>
          {isWorkspace ? "Workspace instructions" : "Project instructions"}
        </summary>
        <Markdown
          content={
            project.instructions ||
            (isWorkspace
              ? "No Workspace instructions yet."
              : "No project instructions yet.")
          }
        />
      </details>
      <details>
        <summary>Documents</summary>
        {project.documents.map((d) => (
          <label className="checkbox" key={d.id}>
            <input
              type="checkbox"
              checked={s.contextDocumentIds.includes(d.id)}
              disabled={!!s.activeExecutionId}
              onChange={(ev) =>
                void action(() =>
                  api(path, "PATCH", {
                    contextDocumentIds: ev.target.checked
                      ? [...s.contextDocumentIds, d.id]
                      : s.contextDocumentIds.filter((id) => id !== d.id),
                  }),
                )
              }
            />
            {d.name}
          </label>
        ))}
      </details>
      <details>
        <summary>Diagnostics and logs</summary>
        <button
          onClick={() =>
            void action(async () => {
              const v = await api(path + "/diagnostics");
              setDiagnostics(JSON.stringify(v, null, 2));
            })
          }
        >
          Refresh diagnostics
        </button>
        <button
          onClick={() =>
            void action(async () => {
              const v = await api(path + "/logs");
              setDiagnostics(JSON.stringify(v, null, 2));
            })
          }
        >
          Read service logs
        </button>
        <pre>{diagnostics}</pre>
      </details>
      {showRuntime && (
        <details className="project-data">
          <summary>Project data</summary>
          <p>
            {project.data?.savedAt
              ? `New sessions start from data saved ${new Date(project.data.savedAt).toLocaleString()}${project.data.savedFrom === s.id ? " from this session" : ""}.`
              : e.definition.seed
                ? "New sessions start with empty data volumes and run the seed command."
                : "New sessions start with empty data volumes."}{" "}
            Sign-ins and records you set up here can become the starting point
            for every new session.
          </p>
          <button
            disabled={
              e.status === "new" ||
              e.status === "preparing" ||
              (!e.definition.volumes?.length &&
                !e.definition.services.some((x) => x.volume))
            }
            title="Copy this session’s data volumes as the project’s default data"
            onClick={() => {
              if (
                !project.data?.savedAt ||
                window.confirm(
                  "Replace the project’s saved data with this session’s data?",
                )
              )
                void action(() => api(path + "/data/save-default", "POST"));
            }}
          >
            Save as project data
          </button>
          <p>
            Resetting data does not restore code. It replaces this session’s
            database and file volumes with
            {project.data?.savedAt ? " the project data" : " empty volumes"}.
          </p>
          <button
            className="danger"
            disabled={!!s.writer || !!s.activeExecutionId}
            onClick={() => {
              if (
                window.confirm(
                  "Replace this session’s data? Code and checkpoints are preserved.",
                )
              )
                void action(() => api(path + "/data/reset", "POST"));
            }}
          >
            {project.data?.savedAt
              ? "Reset to project data"
              : "Reset development data"}
          </button>
        </details>
      )}
      <button onClick={setup}>
        {isWorkspace ? "Workspace setup" : "Project setup"}
      </button>
    </div>
  );
}
