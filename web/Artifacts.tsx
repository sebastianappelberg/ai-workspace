import { useEffect, useState } from "react";
import {
  binaryArtifact,
  testExitCode,
  type Artifact,
  type ArtifactVersion,
  type SessionView,
  type ViewArtifact,
} from "../shared/types.ts";
import { proposalMime } from "../shared/workspace.ts";
import { ThemeArtifact, isThemeArtifact } from "./Appearance.tsx";
import { Markdown, Review } from "./Primitives.tsx";
import type { ActionRunner, State, WorkbenchMemory } from "./app-types.ts";
import { api } from "./ui.tsx";

/** An owner-only change a workspace agent proposed: published as JSON in the action format. */
const isProposal = (a: Artifact) => a.mime === proposalMime;

function Proposal({
  artifact,
  state,
  action,
}: {
  artifact: Artifact;
  state: State;
  action: ActionRunner;
}) {
  const [proposal, setProposal] = useState<{
    status: string;
    action?: string;
    title?: string;
    warning?: string;
    before?: unknown;
    after?: unknown;
    message?: string;
  }>();
  useEffect(() => {
    let current = true;
    api<typeof proposal>(`/artifacts/${artifact.id}/proposal`)
      .then((value) => {
        if (current) setProposal(value);
      })
      .catch(() => {
        if (current) setProposal({ status: "unavailable" });
      });
    return () => {
      current = false;
    };
  }, [artifact.id, artifact.appliedAt, state.cursor]);
  let reason: string | undefined;
  try {
    reason = JSON.parse(artifact.content).reason;
  } catch {
    /* Invalid proposals stay view-only. */
  }
  return (
    <div className="proposal">
      <p className="eyebrow">Proposed by Workspace</p>
      <p>
        <strong>
          {proposal?.title ??
            proposal?.action?.replaceAll("_", " ") ??
            artifact.name}
        </strong>
      </p>
      {typeof reason === "string" && <Markdown content={reason} />}
      {proposal?.warning && <p className="hint warning">{proposal.warning}</p>}
      {proposal?.after !== undefined && (
        <>
          <details>
            <summary>Current values</summary>
            <pre>{JSON.stringify(proposal.before, null, 2)}</pre>
          </details>
          <details open>
            <summary>Proposed values (exact changes)</summary>
            <pre>{JSON.stringify(proposal.after, null, 2)}</pre>
          </details>
        </>
      )}
      {proposal?.status === "pending" ? (
        <button
          type="button"
          className="primary"
          onClick={() =>
            void action(async () => {
              await api(`/artifacts/${artifact.id}/apply`, "POST", {
                requestId: crypto.randomUUID(),
                expectedVersionId: artifact.id,
              });
              setProposal((value) => value && { ...value, status: "applied" });
            })
          }
        >
          Apply
        </button>
      ) : (
        <p role="status" className="hint">
          {!proposal
            ? "Loading proposal…"
            : proposal.status === "applied"
              ? "Applied."
              : proposal.status === "in_effect"
                ? "Already in effect: the project already holds these values."
                : proposal.status === "stale"
                  ? "The target changed. Ask Workspace for an updated proposal."
                  : proposal.status === "superseded"
                    ? "A newer version replaces this proposal."
                    : proposal.status === "discarded"
                      ? "Discarded from Approvals. Ask Workspace again if you want it."
                      : proposal.status === "expired"
                        ? "This proposal expired after a week. Ask Workspace again if you still want it."
                        : (proposal.message ??
                          "This proposal needs a new validated version before it can be applied.")}
        </p>
      )}
    </div>
  );
}

// Kinds the panel lists. Attachments belong to messages, the summary to
// Changes, and diffs are read live there.
export const isResult = (a: Pick<Artifact, "kind">) =>
  !["attachment", "summary", "diff"].includes(a.kind);

export const artifactKey = (a: Pick<Artifact, "artifactId">) => a.artifactId;

const isDeliverable = (a: Pick<Artifact, "kind">) =>
  ["plan", "document", "screenshot"].includes(a.kind);

/** The exit code a recorded test run reports, if it reports one. */
function exitCode(a: Pick<ViewArtifact, "kind" | "content" | "exitCode">) {
  if (a.kind !== "test") return undefined;
  return (
    a.exitCode ??
    (a.content === undefined ? undefined : testExitCode(a.content))
  );
}

/** Deliverables and evidence, newest first. */
function artifactGroups(listed: ViewArtifact[]) {
  const newest = listed.slice().reverse();
  return (
    [
      ["Deliverables", newest.filter(isDeliverable)],
      ["Evidence", newest.filter((a) => !isDeliverable(a))],
    ] as const
  ).filter(([, items]) => items.length);
}

function TestStatus({
  artifact,
}: {
  artifact: Pick<ViewArtifact, "kind" | "content" | "exitCode">;
}) {
  const code = exitCode(artifact);
  if (code === undefined) return null;
  return code === 0 ? (
    <span className="test-status passed"> · Passed</span>
  ) : (
    <span className="test-status failed"> · Failed</span>
  );
}

/** Results a turn published, linked from its reply. */
export function Published({
  versions,
  show,
}: {
  versions: ArtifactVersion[];
  show: (v: ArtifactVersion) => void;
}) {
  const latest = [
    ...new Map(versions.map((v) => [artifactKey(v), v])).values(),
  ];
  if (!latest.length) return null;
  return (
    <div className="message-artifacts" aria-label="Published results">
      {latest.map((v) => (
        <button key={v.id} type="button" onClick={() => show(v)}>
          {v.name}
          {v.version > 1 && ` v${v.version}`}
        </button>
      ))}
    </div>
  );
}

/** The bytes of one artifact version; images load from here, not the view. */
const artifactContentUrl = (id: string) =>
  `/api/artifacts/${encodeURIComponent(id)}/content`;

// Recently read versions. Content never changes for a version id, so going
// back to a result shows it at once; only a few stay, since they may be long.
const readVersions = new Map<string, Artifact>();

function rememberVersion(a: Artifact) {
  readVersions.delete(a.id);
  readVersions.set(a.id, a);
  for (const id of readVersions.keys())
    if (readVersions.size > 12) readVersions.delete(id);
  return a;
}

/**
 * One result with its version picker. The view carries only small text, so
 * other content (long documents, older versions) loads when shown, and images
 * load straight from their content URL.
 */
function ArtifactView({
  latest,
  versions,
  versionId,
  pick,
  state,
  action,
}: {
  latest: ViewArtifact;
  versions: ArtifactVersion[];
  versionId?: string;
  pick: (id: string) => void;
  state: State;
  action: ActionRunner;
}) {
  const chosen =
    versionId &&
    versionId !== latest.id &&
    versions.some((v) => v.id === versionId)
      ? versionId
      : latest.id;
  const shown = versions.find((v) => v.id === chosen) ?? latest;
  const image = binaryArtifact(shown);
  const inline =
    chosen === latest.id && latest.content !== undefined
      ? (latest as Artifact)
      : undefined;
  const [read, setRead] = useState<Artifact | null>();
  useEffect(() => {
    if (image || inline) return setRead(undefined);
    let current = true;
    const known = readVersions.get(chosen);
    setRead(known);
    if (!known)
      api<Artifact>(`/artifacts/${chosen}`).then(
        (a) => current && setRead(rememberVersion(a)),
        () => current && setRead(null),
      );
    return () => {
      current = false;
    };
  }, [chosen, image, !!inline]);
  // The latest version's record can change (a proposal gets applied), so the
  // view's copy of it wins over what was read; only its content is taken.
  const artifact: Artifact | null | undefined =
    inline ??
    (read && chosen === latest.id
      ? { ...read, ...latest, content: read.content }
      : read);
  const listedVersions = versions.some((v) => v.id === latest.id)
    ? versions
    : [...versions, latest];
  return (
    <div className="artifact-content">
      <header className="artifact-header">
        <h3>{artifact?.name ?? shown.name}</h3>
        {listedVersions.length > 1 ? (
          <select
            aria-label="Version"
            value={chosen}
            onChange={(ev) => pick(ev.target.value)}
          >
            {listedVersions
              .slice()
              .reverse()
              .map((v) => (
                <option key={v.id} value={v.id}>
                  v{v.version}
                  {v.id === latest.id ? " (latest)" : ""} ·{" "}
                  {shortDate(v.createdAt)}
                </option>
              ))}
          </select>
        ) : (
          <small>
            v{latest.version} · {shortDate(latest.createdAt)}
          </small>
        )}
        {chosen === latest.id ? (
          <TestStatus artifact={latest} />
        ) : (
          artifact && <TestStatus artifact={artifact} />
        )}
      </header>
      {image ? (
        <img key={chosen} alt={shown.name} src={artifactContentUrl(chosen)} />
      ) : artifact === undefined ? (
        <p className="artifact-note">Loading this version…</p>
      ) : artifact === null ? (
        <p className="artifact-note">This version couldn’t be loaded.</p>
      ) : (
        <ArtifactBody
          key={artifact.id}
          artifact={artifact}
          state={state}
          action={action}
        />
      )}
    </div>
  );
}

function ArtifactBody({
  artifact,
  state,
  action,
}: {
  artifact: Artifact;
  state: State;
  action: ActionRunner;
}) {
  return binaryArtifact(artifact) ? (
    <img alt={artifact.name} src={artifactContentUrl(artifact.id)} />
  ) : artifact.kind === "review" ? (
    <Review content={artifact.content} />
  ) : isThemeArtifact(artifact) ? (
    <ThemeArtifact content={artifact.content} />
  ) : isProposal(artifact) ? (
    <Proposal artifact={artifact} state={state} action={action} />
  ) : artifact.mime === "text/markdown" ? (
    <Markdown content={artifact.content} />
  ) : (
    <pre>{artifact.content}</pre>
  );
}

const shortDate = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export function ArtifactsPanel({
  view,
  memory,
  update,
  state,
  action,
}: {
  view: SessionView;
  memory: WorkbenchMemory;
  update: (value: Partial<WorkbenchMemory>) => void;
  state: State;
  action: ActionRunner;
}) {
  const listed = view.artifacts.filter(isResult);
  const artifact =
    listed.find((a) => artifactKey(a) === memory.artifactKey) || listed.at(-1);
  return (
    <div className="artifacts-panel">
      <div className="artifact-list">
        {artifactGroups(listed).map(([group, items]) => (
          <div
            key={group}
            className="artifact-group"
            role="group"
            aria-label={group}
          >
            <span className="artifact-group-name">{group}</span>
            {items.map((a) => (
              <button
                key={a.id}
                className={artifact?.id === a.id ? "active" : ""}
                onClick={() =>
                  update({
                    artifactKey: artifactKey(a),
                    artifactVersionId: undefined,
                  })
                }
              >
                <small>
                  {a.kind}
                  {a.version > 1 && ` · v${a.version}`}
                  <TestStatus artifact={a} />
                </small>
                {a.name}
              </button>
            ))}
          </div>
        ))}
      </div>
      {artifact ? (
        <ArtifactView
          key={artifactKey(artifact)}
          latest={artifact}
          versions={(view.artifactIndex ?? []).filter(
            (v) => artifactKey(v) === artifactKey(artifact),
          )}
          versionId={memory.artifactVersionId}
          pick={(id) =>
            update({
              artifactVersionId: id === artifact.id ? undefined : id,
            })
          }
          state={state}
          action={action}
        />
      ) : (
        <div className="empty">
          <h3>Results stay with the session.</h3>
          <p>
            Plans, documents, screenshots, reviews and test results will appear
            here.
          </p>
        </div>
      )}
    </div>
  );
}
