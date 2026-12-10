// Reads what GitHub Actions did on a commit the workbench delivered, on the
// trusted worker with the connected GitHub token. Session containers never
// see that token: they get the bounded, redacted result this module returns.
// Everything read here (names, annotations, logs) is untrusted CI output.
import { redact } from "../contract/redact.ts";
import type { CiFailure, CiReport } from "../shared/types.ts";
import { ciFailureTitle } from "../shared/ci.ts";

export const ciLimits = {
  /** Runs a report lists, and runs whose jobs are inspected. */
  runs: 10,
  /** Runs on a commit are read in pages of this many, up to `runPages`. */
  runsPerPage: 100,
  runPages: 3,
  /** Failed jobs read in detail, across all runs. */
  jobs: 5,
  annotations: 10,
  annotationChars: 600,
  logLines: 200,
  /** The report as a whole, serialized. */
  bytes: 20_000,
  /** How much of a log's end is kept while reading it. */
  logTailBytes: 256 * 1024,
};
/** How the worker follows Actions on a commit pushed to the default branch. */
export const ciWatch = {
  /** Between readings. */
  pollMs: 60_000,
  /** Before the first reading, so the push's workflows have been created. */
  settleMs: 30_000,
  /**
   * No workflow run appeared this long after the push, though the repository
   * has workflows: none of them ran on it. A repository without any settles
   * as none at its first reading instead (see `workflowPresence`).
   */
  noRunsMs: 3 * 60_000,
  /** Runs still unfinished this long after the push are no longer followed. */
  timeoutMs: 30 * 60_000,
};

type Fetcher = typeof fetch;
const api = "https://api.github.com";
const headers = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
});
interface GhWorkflowRun {
  id?: unknown;
  name?: unknown;
  display_title?: unknown;
  html_url?: unknown;
  status?: unknown;
  conclusion?: unknown;
  head_sha?: unknown;
}
interface GhWorkflowRunsResponse {
  workflow_runs?: GhWorkflowRun[];
  total_count?: unknown;
}
interface GhStep {
  name?: unknown;
  status?: string;
  conclusion?: string | null;
}
interface GhJob {
  id?: unknown;
  name?: unknown;
  status?: string;
  conclusion?: string | null;
  steps?: GhStep[];
}
interface GhJobsResponse {
  jobs?: GhJob[];
}
interface GhAnnotation {
  annotation_level?: unknown;
  path?: unknown;
  start_line?: unknown;
  title?: unknown;
  message?: unknown;
}
interface GhWorkflow {
  state?: unknown;
}
interface GhWorkflowsResponse {
  workflows?: GhWorkflow[];
  total_count?: unknown;
}
interface GhContentEntry {
  type?: unknown;
  name?: unknown;
}

async function github<T = unknown>(
  path: string,
  token: string,
  fetcher: Fetcher,
): Promise<T> {
  const r = await fetcher(`${api}${path}`, {
    headers: headers(token),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok)
    throw new Error(
      `GitHub returned ${r.status} for ${path.split("?")[0]}: ${redact(await r.text()).slice(-500)}`,
    );
  return r.json() as Promise<T>;
}

/** Common secret formats, beyond the workbench's own, that CI logs print. */
export function redactCi(value: string) {
  return redact(value)
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[redacted private key]",
    )
    .replace(
      /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bnpm_[A-Za-z0-9]{36}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}\b|\bglpat-[A-Za-z0-9_-]{20,}|\b(?:sk|rk)_live_[A-Za-z0-9]{16,}|\bsk-ant-[A-Za-z0-9_-]{16,}/g,
      "[redacted]",
    )
    .replace(
      /(\b(?:token|api[_-]?key|client[_-]?secret|private[_-]?key|authorization|NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN)\b["']?\s*[=:]\s*)["']?[^"'\s,;}]{8,}["']?/gi,
      "$1[redacted]",
    );
}

const passing = new Set(["success", "neutral", "skipped"]);
/** A finished run, job or step that did not pass. */
export const failedConclusion = (status?: string, conclusion?: string | null) =>
  status === "completed" && !passing.has(conclusion || "");
const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;
const name = (value: unknown, fallback: string) =>
  clip(redactCi(String(value || fallback)), 200);

/**
 * The last lines of a job's log. GitHub answers with a redirect to a signed,
 * short-lived URL; that request carries no Authorization header, so the token
 * never leaves api.github.com.
 */
export async function jobLog(
  repo: string,
  jobId: number,
  token: string,
  fetcher: Fetcher = fetch,
  lines = ciLimits.logLines,
) {
  const first = await fetcher(
    `${api}/repos/${repo}/actions/jobs/${jobId}/logs`,
    {
      headers: headers(token),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    },
  );
  let response = first;
  if (first.status >= 300 && first.status < 400) {
    const location = first.headers.get("location");
    if (!location) throw new Error("GitHub redirected the job log nowhere");
    const target = new URL(location, api);
    if (target.protocol !== "https:")
      throw new Error("GitHub redirected the job log to a non-HTTPS address");
    await first.body?.cancel().catch(() => {});
    response = await fetcher(target, {
      redirect: "follow",
      signal: AbortSignal.timeout(30_000),
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`GitHub returned ${response.status} for the job log`);
  }
  return logTail(await tailText(response, ciLimits.logTailBytes), lines);
}
/** The end of a response body, keeping at most `max` bytes while it streams. */
async function tailText(response: Response, max: number) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0,
    dropped = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    while (chunks.length > 1 && size - chunks[0].length >= max) {
      size -= chunks.shift()!.length;
      dropped = true;
    }
  }
  let text = Buffer.concat(chunks).toString("utf8");
  if (text.length > max) {
    text = text.slice(-max);
    dropped = true;
  }
  // The first line may be cut off; start at a whole one.
  return dropped ? text.slice(text.indexOf("\n") + 1) : text;
}
/** A log's last lines, without timestamps or terminal colors, redacted. */
export function logTail(text: string, lines = ciLimits.logLines) {
  const rows = text
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""));
  while (rows.length && !rows.at(-1)!.trim()) rows.pop();
  return redactCi(rows.slice(-lines).join("\n"));
}

interface Run {
  id: number;
  name: string;
  url: string;
  status: string;
  conclusion?: string;
}
/** Failed runs first, then unfinished ones, then the rest, newest first within each. */
const rank = (r: Run) =>
  failedConclusion(r.status, r.conclusion)
    ? 0
    : r.status !== "completed"
      ? 1
      : 2;
/**
 * The latest attempt of every workflow run on a commit, newest first, read
 * up to `runPages` pages of 100. `covered` is false when GitHub reports more
 * runs than were read: their outcomes are unknown, so the commit can't be
 * called passed. `shown` is the bounded list a report keeps, failed and
 * unfinished runs first.
 */
export async function workflowRuns(
  repo: string,
  sha: string,
  token: string,
  fetcher: Fetcher = fetch,
) {
  const rows: GhWorkflowRun[] = [];
  let total = 0,
    read = 0,
    exhausted = false;
  for (let page = 1; page <= ciLimits.runPages; page++) {
    const body = await github<GhWorkflowRunsResponse>(
      `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=${ciLimits.runsPerPage}&page=${page}`,
      token,
      fetcher,
    );
    const batch = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
    total = Math.max(total, Number(body?.total_count) || 0);
    read += batch.length;
    rows.push(...batch.filter((r) => !r.head_sha || r.head_sha === sha));
    if (batch.length < ciLimits.runsPerPage || read >= total) {
      exhausted = true;
      break;
    }
  }
  const runs: Run[] = rows.map((r) => ({
    id: Number(r.id),
    name: name(r.name ?? r.display_title, "Workflow"),
    url: String(r.html_url || ""),
    status: String(r.status || "queued"),
    ...(r.conclusion ? { conclusion: String(r.conclusion) } : {}),
  }));
  const covered = exhausted && read >= total;
  const shown = [...runs]
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, ciLimits.runs);
  return {
    runs,
    shown,
    covered,
    truncated: !covered || runs.length > ciLimits.runs,
  };
}

/**
 * The failed jobs on a commit: workflow, job and failed step names, the
 * run's URL, the job's annotations and its log tail. Runs still in progress
 * are inspected too, since a job in them may already have failed. A finished
 * run that failed without a failed job (a workflow file error, say) is
 * reported on its own. Failures in `known` (an earlier reading) are kept as
 * read rather than fetched again.
 */
export async function runFailures(
  repo: string,
  runs: Run[],
  token: string,
  fetcher: Fetcher = fetch,
  known: CiFailure[] = [],
) {
  const failures: CiFailure[] = [];
  const candidates = runs
    .filter((r) => rank(r) < 2)
    .sort((a, b) => rank(a) - rank(b));
  let truncated = candidates.length > ciLimits.runs;
  for (const run of candidates.slice(0, ciLimits.runs)) {
    if (failures.length >= ciLimits.jobs) {
      truncated = true;
      break;
    }
    const body = await github<GhJobsResponse>(
      `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
      token,
      fetcher,
    );
    const jobs = (Array.isArray(body?.jobs) ? body.jobs : []).filter((j) =>
      failedConclusion(j.status, j.conclusion),
    );
    if (!jobs.length) {
      if (failedConclusion(run.status, run.conclusion))
        failures.push({
          workflow: run.name,
          job: run.conclusion || "failure",
          steps: [],
          url: run.url,
          annotations: [],
        });
      continue;
    }
    for (const job of jobs) {
      if (failures.length >= ciLimits.jobs) {
        truncated = true;
        break;
      }
      const jobId = Number(job.id);
      const seen = known.find((f) => f.jobId === jobId);
      if (seen) {
        failures.push(seen);
        continue;
      }
      const steps = (Array.isArray(job.steps) ? job.steps : [])
        .filter((s) => failedConclusion(s.status, s.conclusion))
        .map((s) => name(s.name, "Step"))
        .slice(0, 10);
      const [annotations, log] = await Promise.all([
        github<GhAnnotation[]>(
          `/repos/${repo}/check-runs/${jobId}/annotations?per_page=50`,
          token,
          fetcher,
        ).then(
          (rows) => {
            const list = Array.isArray(rows) ? rows : [];
            if (list.length > ciLimits.annotations) truncated = true;
            return list
              .slice(0, ciLimits.annotations)
              .map((a) =>
                clip(
                  redactCi(
                    `${a.annotation_level || "notice"}${a.path && a.path !== ".github" ? ` ${a.path}${a.start_line ? `:${a.start_line}` : ""}` : ""}: ${a.title ? `${a.title}: ` : ""}${a.message || ""}`,
                  ),
                  ciLimits.annotationChars,
                ),
              );
          },
          (e) => [`(annotations unavailable: ${clip(redact(String(e)), 200)})`],
        ),
        jobLog(repo, jobId, token, fetcher).catch(
          (e) => `(log unavailable: ${clip(redact(String(e)), 200)})`,
        ),
      ]);
      failures.push({
        workflow: run.name,
        job: name(job.name, "Job"),
        jobId,
        steps,
        url: run.url,
        annotations,
        ...(log && { log }),
      });
    }
  }
  return bounded(failures, ciLimits.bytes, truncated);
}

/**
 * Keeps failures within `max` serialized bytes by shortening the longest log
 * tails from their start, then dropping annotations, then failures.
 */
export function bounded(failures: CiFailure[], max: number, truncated = false) {
  const size = () => Buffer.byteLength(JSON.stringify(failures));
  failures = failures.map((f) => ({ ...f, annotations: [...f.annotations] }));
  while (size() > max) {
    truncated = true;
    const longest = failures
      .filter((f) => f.log)
      .sort((a, b) => b.log!.length - a.log!.length)[0];
    if (longest && longest.log!.length > 400) {
      const over = size() - max;
      const keep = Math.max(
        200,
        longest.log!.length - Math.max(over + 64, 200),
      );
      const cut = longest.log!.slice(-keep);
      longest.log = cut.slice(cut.indexOf("\n") + 1) || cut;
      continue;
    }
    const noisy = failures.find((f) => f.annotations.length > 1);
    if (noisy) {
      noisy.annotations.pop();
      continue;
    }
    if (longest) {
      delete longest.log;
      continue;
    }
    if (failures.length <= 1) break;
    failures.pop();
  }
  return { failures, truncated };
}

/** Everything a failed delivery's agent reads about the failures. */
export function formatFailures(failures: CiFailure[]) {
  return failures
    .map((f) =>
      [
        ciFailureTitle(f),
        f.url && `Run: ${f.url}`,
        f.annotations.length &&
          `Annotations:\n${f.annotations.map((a) => `- ${a}`).join("\n")}`,
        f.log && `Log tail:\n${f.log}`,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}

/** Reads Actions on a commit once: its runs and the failures found so far. */
export async function readCi(
  repo: string,
  sha: string,
  token: string,
  fetcher: Fetcher = fetch,
) {
  const listed = await workflowRuns(repo, sha, token, fetcher);
  const details = await runFailures(repo, listed.runs, token, fetcher);
  return {
    runs: listed.shown,
    complete:
      listed.covered &&
      listed.runs.length > 0 &&
      listed.runs.every((r) => r.status === "completed"),
    failures: details.failures,
    truncated: listed.truncated || details.truncated,
  };
}

const workflowFile = /\.ya?ml$/i;
/**
 * Whether GitHub Actions has any workflow that could run on a commit:
 * "none" only when the repository has no active workflow (dynamic ones such
 * as Pages builds or CodeQL default setup included) and the commit itself
 * carries no workflow file, so a workflow this very push adds, which GitHub
 * may not have registered yet, still counts. Anything GitHub does not answer
 * plainly counts as present, so following falls back to waiting for runs.
 */
export async function workflowPresence(
  repo: string,
  sha: string,
  token: string,
  fetcher: Fetcher = fetch,
): Promise<"none" | "present"> {
  const listed = await github<GhWorkflowsResponse>(
    `/repos/${repo}/actions/workflows?per_page=100`,
    token,
    fetcher,
  );
  const workflows = Array.isArray(listed?.workflows) ? listed.workflows : [];
  if (
    !Array.isArray(listed?.workflows) ||
    workflows.length < (Number(listed?.total_count) || 0) ||
    workflows.some((w) => w?.state === "active")
  )
    return "present";
  const r = await fetcher(
    `${api}/repos/${repo}/contents/.github/workflows?ref=${encodeURIComponent(sha)}`,
    { headers: headers(token), signal: AbortSignal.timeout(30_000) },
  );
  if (r.status === 404) {
    await r.body?.cancel().catch(() => {});
    return "none";
  }
  if (!r.ok)
    throw new Error(
      `GitHub returned ${r.status} for the commit's workflow files: ${redact(await r.text()).slice(-500)}`,
    );
  const files: unknown = await r.json();
  return Array.isArray(files) &&
    !files.some(
      (f) =>
        (f as GhContentEntry)?.type !== "dir" &&
        workflowFile.test(String((f as GhContentEntry)?.name)),
    )
    ? "none"
    : "present";
}

/** A new CI report for a commit just pushed to the default branch. */
export const pendingCi = (revision: string, at: string): CiReport => ({
  revision,
  status: "pending",
  startedAt: at,
  runs: [],
  failures: [],
});
/** Whether the worker should read a followed commit's Actions again now. */
export function ciDue(ci: CiReport, now = Date.now()) {
  if (ci.status !== "pending") return false;
  const started = Date.parse(ci.startedAt);
  if (now - started < ciWatch.settleMs) return false;
  return !ci.checkedAt || now - Date.parse(ci.checkedAt) >= ciWatch.pollMs;
}
const publicRun = ({ id: _, ...run }: Run) => run;
/**
 * One reading of a followed commit. It stays pending until every workflow
 * run read has finished, keeping failed jobs found meanwhile, then settles:
 * failed when anything failed; passed only when every run on the commit was
 * read and passed; incomplete when GitHub reported more runs than are read
 * and none read failed. While no run has appeared, it checks whether the
 * repository has any workflow at all: with none, it settles as none at once
 * (`workflows: "none"`); otherwise, or when that can't be told, it keeps
 * looking for delayed runs and settles as none after `noRunsMs`. Unfinished
 * runs after `timeoutMs` settle as timed_out with whatever already failed. A
 * failed reading keeps following.
 */
export async function followCi(
  repo: string,
  ci: CiReport,
  token: string,
  fetcher: Fetcher = fetch,
  now = Date.now(),
): Promise<CiReport> {
  const at = new Date(now).toISOString();
  const elapsed = now - Date.parse(ci.startedAt);
  const expired = elapsed >= ciWatch.timeoutMs;
  try {
    const listed = await workflowRuns(repo, ci.revision, token, fetcher);
    const base = {
      ...ci,
      runs: listed.shown.map(publicRun),
      checkedAt: at,
      error: undefined,
    };
    if (!listed.runs.length) {
      // Asked once per report until answered; a failed check just waits on.
      const workflows =
        ci.workflows ??
        (await workflowPresence(repo, ci.revision, token, fetcher).catch(
          () => undefined,
        ));
      const read = { ...base, ...(workflows && { workflows }) };
      return workflows === "none" || elapsed >= ciWatch.noRunsMs
        ? { ...read, status: "none", completedAt: at }
        : read;
    }
    const details = await runFailures(
      repo,
      listed.runs,
      token,
      fetcher,
      ci.failures,
    );
    const failed =
      details.failures.length > 0 ||
      listed.runs.some((r) => failedConclusion(r.status, r.conclusion));
    const finished = listed.runs.every((r) => r.status === "completed");
    const truncated = listed.truncated || details.truncated;
    const found = {
      ...base,
      failures: details.failures,
      truncated: truncated || undefined,
    };
    if (!finished && !expired) return found;
    return {
      ...found,
      status: !finished
        ? "timed_out"
        : failed
          ? "failed"
          : listed.covered
            ? "passed"
            : "incomplete",
      completedAt: at,
    };
  } catch (e) {
    const error = clip(redact(String(e)), 1000);
    return expired
      ? { ...ci, status: "timed_out", checkedAt: at, completedAt: at, error }
      : { ...ci, checkedAt: at, error };
  }
}
/** The repository a GitHub remote names, as `owner/name`. */
export const repoPath = (remote: string) =>
  remote.replace("https://github.com/", "").replace(/\.git$/, "");
