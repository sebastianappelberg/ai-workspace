// What GitHub Actions did on a repository: its workflows, their runs, and one
// run with its jobs, failed steps, annotations and the end of its logs.
// Everything here is untrusted CI output, so each text is redacted and
// clipped, only named fields go further, and only links to GitHub are kept.
// A run is shown with what could be read; `notes` says what couldn't.
import { logRows, redactCi } from "../../contract/redact.ts";
import type { Api } from "../../contract/integration.ts";
import {
  commitSha,
  conclusions,
  logLines,
  refName,
  workflowRef,
} from "./description.ts";
import {
  absent,
  clip,
  enc,
  fullSha,
  get,
  GitHubError,
  isObject,
  limitOf,
  list,
  request,
  resolveCommit,
  type Repository,
} from "./api.ts";

export const runLimits = {
  /** Jobs listed, and those read to find the failed ones among. */
  jobs: 50,
  jobsRead: 300,
  /** Jobs shown in detail. */
  details: 5,
  annotations: 10,
  steps: 10,
  /** How much of a log's end is read, and the longest line shown. */
  logBytes: 256 * 1024,
  logMs: 30_000,
  lineChars: 500,
  /** The run as a whole, serialized: well within what agents are shown. */
  bytes: 48 * 1024,
  /** Its notes' part of that. */
  noteBytes: 12 * 1024,
};
const needs =
  "The connected GitHub credential needs read access to Actions on this repository: the repo scope, or Actions: read";
const passing = new Set(["success", "neutral", "skipped"]);

/** Untrusted text on one line, redacted before it's cut. */
const words = (value: unknown, max = 200) => {
  if (typeof value !== "string" || !value) return undefined;
  const clean = redactCi(value.slice(0, 8000));
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
/** One of GitHub's own words, such as a status, and nothing else. */
const word = (value: unknown) =>
  typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : undefined;
const time = (value: unknown) =>
  typeof value === "string" && /^[\dTZ:.+-]{10,40}$/.test(value)
    ? value
    : undefined;
const link = (value: unknown) =>
  typeof value === "string" && /^https:\/\/github\.com\/[^\s]+$/.test(value)
    ? words(value, 500)
    : undefined;
const number = (value: unknown) =>
  Number.isSafeInteger(value) ? (value as number) : undefined;
const failed = (x: { status?: string; conclusion?: string }) =>
  !!x.conclusion && !passing.has(x.conclusion);

/** A refusal said with what the credential would need. */
async function permitted<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof GitHubError && error.kind === "forbidden")
      throw new GitHubError("forbidden", `${needs}. ${clip(error, 300)}`);
    throw error;
  }
}
const refused = (message: string) => new GitHubError("invalid", message);
const given = (value: unknown) =>
  value === undefined || value === null || value === "" ? undefined : value;

export async function workflows(
  api: Api,
  repo: Repository,
  input: Record<string, unknown>,
) {
  const { items, more } = await permitted(
    list(
      api,
      `${repo.path}/actions/workflows`,
      limitOf(input.limit, 50, 100),
      100,
      (entry) => {
        const id = isObject(entry) ? number(entry.id) : undefined;
        if (!isObject(entry) || id === undefined) return undefined;
        const path = words(entry.path, 250);
        return {
          id,
          name: words(entry.name) ?? "",
          path,
          // What workflow_runs takes: GitHub's own workflows have no file.
          ...(path?.startsWith(".github/workflows/") && {
            file: path.slice(".github/workflows/".length),
          }),
          state: word(entry.state),
          url: link(entry.html_url),
        };
      },
      "workflows",
    ),
  );
  return { workflows: items, ...(more && { more: true }) };
}

const runOf = (entry: unknown) => {
  const id = isObject(entry) ? number(entry.id) : undefined;
  if (!isObject(entry) || id === undefined) return undefined;
  return {
    id,
    workflow: words(entry.name) ?? "",
    workflowId: number(entry.workflow_id),
    title: words(entry.display_title),
    number: number(entry.run_number),
    attempt: number(entry.run_attempt),
    event: word(entry.event),
    branch: words(entry.head_branch),
    commit:
      typeof entry.head_sha === "string" && fullSha.test(entry.head_sha)
        ? entry.head_sha
        : undefined,
    status: word(entry.status),
    conclusion: word(entry.conclusion),
    createdAt: time(entry.created_at),
    updatedAt: time(entry.updated_at),
    url: link(entry.html_url),
  };
};

export async function workflowRuns(
  api: Api,
  repo: Repository,
  input: Record<string, unknown>,
) {
  const workflow = given(input.workflow);
  const branch = given(input.branch);
  const commit = given(input.commit);
  const conclusion = given(input.conclusion);
  if (
    workflow !== undefined &&
    (typeof workflow !== "string" || !workflowRef.test(workflow))
  )
    throw refused("workflow must be a file name, such as ci.yml, or an id.");
  if (
    branch !== undefined &&
    (typeof branch !== "string" || !refName.test(branch))
  )
    throw refused("branch isn't a name Git allows.");
  if (
    commit !== undefined &&
    (typeof commit !== "string" || !commitSha.test(commit))
  )
    throw refused("commit isn't a commit SHA.");
  if (conclusion !== undefined && !conclusions.includes(String(conclusion)))
    throw refused(`conclusion must be one of ${conclusions.join(", ")}.`);
  const query = new URLSearchParams();
  if (branch) query.set("branch", String(branch));
  if (conclusion) query.set("status", String(conclusion));
  if (commit) {
    // GitHub finds runs by the full SHA only.
    const asked = String(commit).toLowerCase();
    const sha = fullSha.test(asked)
      ? asked
      : await resolveCommit(api, repo, asked);
    if (!sha)
      throw refused(
        `${asked} names no single commit on GitHub: give its full SHA.`,
      );
    query.set("head_sha", sha);
  }
  const filters = query.toString();
  const path = `${repo.path}/actions${workflow ? `/workflows/${enc(String(workflow))}` : ""}/runs${filters && `?${filters}`}`;
  try {
    const { items, more } = await permitted(
      list(api, path, limitOf(input.limit, 20, 50), 50, runOf, "workflow_runs"),
    );
    return { runs: items, ...(more && { more: true }) };
  } catch (error) {
    if (workflow && (await absent(api, repo, error)))
      throw new GitHubError(
        "not_found",
        `There's no workflow ${clip(workflow, 200)} in ${repo.owner}/${repo.name}; list them with workflows.`,
      );
    throw error;
  }
}

const jobOf = (entry: unknown) => {
  const id = isObject(entry) ? number(entry.id) : undefined;
  if (!isObject(entry) || id === undefined) return undefined;
  const steps = (Array.isArray(entry.steps) ? entry.steps : []).flatMap((s) =>
    isObject(s)
      ? [
          {
            number: number(s.number),
            name: words(s.name) ?? "",
            conclusion: word(s.conclusion),
          },
        ]
      : [],
  );
  return {
    id,
    name: words(entry.name) ?? "",
    status: word(entry.status),
    conclusion: word(entry.conclusion),
    startedAt: time(entry.started_at),
    completedAt: time(entry.completed_at),
    url: link(entry.html_url),
    failedSteps: steps.filter(failed).slice(0, runLimits.steps),
  };
};
type RunJob = NonNullable<ReturnType<typeof jobOf>>;
/** Failed jobs first, those that failed by themselves before those stopped. */
const rank = (j: RunJob) =>
  !failed(j) ? 2 : j.conclusion === "cancelled" ? 1 : 0;

interface Annotation {
  level?: string;
  path?: string;
  line?: number;
  title?: string;
  message: string;
}
interface Log {
  excerpt: string;
  /** Lines were left out, before or after these. */
  truncated?: boolean;
}
type Detail = RunJob & { annotations?: Annotation[]; log?: Log };

const annotationOf = (entry: unknown): Annotation | undefined =>
  isObject(entry)
    ? {
        level: word(entry.annotation_level),
        path: words(entry.path, 300),
        line: number(entry.start_line),
        title: words(entry.title),
        message: words(entry.message, 600) ?? "",
      }
    : undefined;

/**
 * The part of a log worth showing: up to its last error, where the failed
 * step ended, or else its end. Redacted whole first, so a secret's lines are
 * recognised before any is left out.
 */
export function logExcerpt(text: string, most: number, dropped = false): Log {
  // The first line kept of a longer log may be cut: start at a whole one.
  const whole = dropped ? text.slice(text.indexOf("\n") + 1) : text;
  // Lines are bounded before redaction, which is slow on a very long one.
  const bounded = logRows(whole).map((l) => l.slice(0, 4000));
  const rows = redactCi(bounded.join("\n")).split("\n");
  const last = rows.findLastIndex((l) => l.startsWith("##[error]"));
  const end = last < 0 ? rows.length : Math.min(rows.length, last + 3);
  const start = Math.max(0, end - most);
  return {
    excerpt: rows
      .slice(start, end)
      .map((l) =>
        l.length > runLimits.lineChars
          ? `${l.slice(0, runLimits.lineChars - 1)}…`
          : l,
      )
      .join("\n"),
    ...((dropped || start > 0 || end < rows.length) && { truncated: true }),
  };
}

async function detail(
  api: Api,
  repo: Repository,
  job: RunJob,
  lines: number,
  note: (text: string) => void,
): Promise<Detail> {
  const at = `job ${job.id}`;
  const annotations = list(
    api,
    // A job's check run has the job's own id.
    `${repo.path}/check-runs/${job.id}/annotations`,
    runLimits.annotations,
    runLimits.annotations,
    annotationOf,
  ).then(
    ({ items, more }) => {
      if (more)
        note(
          `Only the first ${runLimits.annotations} annotations of ${at} are shown; there may be more.`,
        );
      return items;
    },
    (error) => {
      const hint =
        error instanceof GitHubError && error.kind === "forbidden"
          ? " The credential may lack read access to Checks (the repo scope, or Checks: read)."
          : "";
      note(
        `The annotations of ${at} couldn't be read: ${clip(error, 300)}.${hint}`,
      );
      return undefined;
    },
  );
  const log = async (): Promise<Log | undefined> => {
    if (!lines) return undefined;
    if (job.status !== "completed") {
      note(`The log of ${at} isn't available until the job finishes.`);
      return undefined;
    }
    try {
      const { body, dropped } = await request(
        api,
        "GET",
        `${repo.path}/actions/jobs/${job.id}/logs`,
        undefined,
        {
          accept: "application/vnd.github+json",
          download: true,
          tail: true,
          maxBytes: runLimits.logBytes,
          timeoutMs: runLimits.logMs,
        },
      );
      const shown = logExcerpt(String(body ?? ""), lines, dropped);
      if (shown.excerpt) return shown;
      note(`The log of ${at} is empty.`);
    } catch (error) {
      const kind = error instanceof GitHubError ? error.kind : undefined;
      note(
        kind === "not_found"
          ? `The log of ${at} isn't on GitHub: it expired, was deleted, or the job never ran.`
          : kind === "forbidden"
            ? `The log of ${at} was refused. ${needs}. ${clip(error, 200)}`
            : `The log of ${at} couldn't be read: ${clip(error, 300)}`,
      );
    }
    return undefined;
  };
  const [found, excerpt] = await Promise.all([annotations, log()]);
  return {
    ...job,
    ...(found && { annotations: found }),
    ...(excerpt && { log: excerpt }),
  };
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * Cuts a run to `max` bytes, the longest of each first: logs, annotations
 * and listed jobs down to a few of each, and only then further. Then failed
 * steps down to each job's first, and last whole details, so it always ends
 * within `max`: the run itself is a few short fields.
 */
function fit(run: { jobs: unknown[]; details: Detail[] }, max: number) {
  let cut = false;
  for (const keep of [
    { rows: 10, annotations: 3, jobs: 20 },
    { rows: 1, annotations: 0, jobs: 0 },
  ])
    while (bytesOf(run) > max) {
      const rowsOf = (d: Detail) => d.log?.excerpt.split("\n") ?? [];
      const size = (d: Detail) => d.log?.excerpt.length ?? 0;
      const longest = run.details
        .filter((d) => rowsOf(d).length > keep.rows)
        .sort((a, b) => size(b) - size(a))[0];
      const noisy = run.details
        .filter((d) => (d.annotations?.length ?? 0) > keep.annotations)
        .sort((a, b) => b.annotations!.length - a.annotations!.length)[0];
      // The end of a log is where it failed, so its start goes first.
      if (longest) {
        const rows = rowsOf(longest);
        longest.log = {
          excerpt: rows.slice(Math.ceil(rows.length / 4)).join("\n"),
          truncated: true,
        };
      } else if (noisy) noisy.annotations!.pop();
      else if (run.jobs.length > keep.jobs) run.jobs.pop();
      else break;
      cut = true;
    }
  while (bytesOf(run) > max && run.details.length) {
    const most = run.details.reduce((a, b) =>
      b.failedSteps.length > a.failedSteps.length ? b : a,
    );
    if (most.failedSteps.length > 1) most.failedSteps.pop();
    else run.details.pop();
    cut = true;
  }
  return cut;
}
/** Shortens the longest notes until all fit: each starts with what it's about. */
function fitNotes(notes: string[], max: number) {
  while (bytesOf(notes) > max) {
    const longest = notes.reduce(
      (at, n, i) => (bytesOf(n) > bytesOf(notes[at]) ? i : at),
      0,
    );
    const text = notes[longest];
    notes[longest] = `${text.slice(0, Math.floor(text.length * 0.75))}…`;
  }
}

export async function workflowRun(
  api: Api,
  repo: Repository,
  input: Record<string, unknown>,
) {
  const id = number(input.run);
  const wanted = given(input.job);
  if (!id || id < 1) throw refused("run must be a run's id.");
  if (wanted !== undefined && !((number(wanted) ?? 0) > 0))
    throw refused("job must be a job's id.");
  const lines =
    input.logLines === 0
      ? 0
      : limitOf(input.logLines, logLines.usual, logLines.most);
  let body: unknown;
  try {
    ({ body } = await permitted(get(api, `${repo.path}/actions/runs/${id}`)));
  } catch (error) {
    if (await absent(api, repo, error))
      throw new GitHubError(
        "not_found",
        `There's no workflow run ${id} in ${repo.owner}/${repo.name}; find runs with workflow_runs.`,
      );
    throw error;
  }
  const run = runOf(body);
  if (!run || run.id !== id)
    throw new GitHubError("unreachable", "GitHub's answer isn't that run.");
  // Jobs are read of this attempt by number, so a rerun started meanwhile
  // can't put its own under this one's conclusion. A job's id, and so its
  // log and annotations, belongs to one attempt.
  const { attempt } = run;
  if (!attempt)
    throw new GitHubError(
      "unreachable",
      "GitHub didn't say the run's attempt.",
    );
  const notes: string[] = [];
  const note = (text: string) => void notes.push(clip(text, 700));
  let jobs: RunJob[] = [];
  let more = false;
  let read = true;
  try {
    ({ items: jobs, more } = await permitted(
      list(
        api,
        `${repo.path}/actions/runs/${id}/attempts/${attempt}/jobs`,
        runLimits.jobsRead,
        100,
        jobOf,
        "jobs",
      ),
    ));
  } catch (error) {
    read = false;
    note(`The run's jobs couldn't be read: ${clip(error, 400)}`);
  }
  if (more)
    note(
      `Only the first ${runLimits.jobsRead} jobs were read, so failed ones may be missing.`,
    );
  const named = wanted && jobs.find((j) => j.id === wanted);
  if (wanted && !named && read) {
    if (!more)
      throw refused(
        `Run ${id} has no job ${wanted} in its latest attempt, ${attempt}.`,
      );
    note(`Job ${wanted} isn't among the jobs read.`);
  }
  jobs.sort((a, b) => rank(a) - rank(b));
  const failing = jobs.filter(failed);
  const chosen = wanted
    ? named
      ? [named]
      : []
    : failing.slice(0, runLimits.details);
  if (!wanted && failing.length > chosen.length)
    note(
      `${failing.length} jobs failed and ${chosen.length} are shown in detail; name another with job.`,
    );
  if (jobs.length > runLimits.jobs)
    note(`${jobs.length} jobs were read and ${runLimits.jobs} are listed.`);
  if (read && !jobs.length && failed(run))
    note(
      "The run failed with no job, which can mean its workflow file is invalid: see its page.",
    );
  const details = await Promise.all(
    chosen.map((j) => detail(api, repo, j, lines, note)),
  );
  const out = {
    run,
    ...(read && { jobCount: jobs.length }),
    jobs: jobs
      .slice(0, runLimits.jobs)
      .map(({ id, name, status, conclusion, url }) => ({
        id,
        name,
        status,
        conclusion,
        url,
      })),
    details,
  };
  // Besides the notes, room for the fields around them.
  if (fit(out, runLimits.bytes - runLimits.noteBytes - 100))
    note(
      `Logs, annotations, failed steps or jobs were cut to fit the output's limit${details.length < chosen.length ? `, leaving ${details.length} jobs in detail` : ""}; name one with job to see more of it.`,
    );
  fitNotes(notes, runLimits.noteBytes);
  return {
    ...out,
    partial: notes.length > 0,
    ...(notes.length && { notes }),
  };
}
