// Apps implementing the operations contract, workbench-ops/1: every request
// signed with the project's key, which the app trusts. Only named fields of an
// answer go further (docs/operations/check.mjs reads them).
import { redact } from "../../contract/redact.ts";
import {
  outputKeptBytes,
  sealedOutputsBytes,
  type ApplyInput,
  type JobApproval,
  type JobInputs,
  type JobOutput,
} from "../../contract/runner-protocol.ts";
import {
  canonicalJson,
  idempotencyKey,
  type ApprovedItem,
} from "../../contract/approvals.ts";
import {
  decideOperation,
  operationPath,
  queueActionPath,
} from "../../contract/operations.ts";
import {
  actionResults,
  catalogueBytes,
  checkContract,
  operationResults,
  outputBytes,
  readCatalogue,
  sealedHeader,
  sealThumbprint,
  healthChecks,
  healthProblems,
  logLines,
  logPageLimit,
  queueItems,
  queueItemsKept,
  queueList,
  queuePageLimit,
  signWrite,
} from "../../docs/operations/check.mjs";
import type {
  Adapter,
  AdapterContext,
  Api,
  ApiInit,
  Approved,
  Signer,
} from "../../contract/integration.ts";

/** What a page of logs may be, coming in and going on to the application. */
const logResponseBytes = 5 * 1024 * 1024;
const logReportBytes = 4 * 1024 * 1024;
/** A queue snapshot is cut to fit, item by item, like a page of logs. */
const queueReportBytes = 4 * 1024 * 1024;
/** How often one action is tried before it counts as failed. */
const actionAttempts = 3;
const clip = (value: unknown, max = 500) =>
  redact(String((value as Error)?.message ?? value)).slice(0, max);
/** The handle with a lower limit on what one answer may be. */
const limited = (api: Api, maxBytes: number): Api => ({
  hasCredential: api.hasCredential,
  fetch: (url, init, options) => api.fetch(url, init, { ...options, maxBytes }),
});

export const adapter: Adapter = {
  id: "ops-app",
  automatic: (approval, ctx) => automatic(approval, ctx),
  run: {
    health: (input, ctx) => readHealth(input, ctx.signer, ctx.api),
    conformance: (input, ctx) => checkConformance(input, ctx.signer, ctx.api),
    logs: (input, ctx) => readLogs(input, ctx.signer, ctx.api),
    queues: (input, ctx) => readQueues(input, ctx.signer, ctx.api),
    catalogue: (input, ctx) => readOperations(input, ctx.signer, ctx.api),
    read: (input, ctx) => runRead(input, ctx.signer, ctx.api),
    apply: (input, ctx) => runBatch(input, ctx),
  },
};
async function checkConformance(
  work: JobInputs["conformance"],
  key: Signer | undefined,
  api: Api,
): Promise<JobOutput<"conformance">> {
  if (!key)
    return {
      outcome: "credential_missing",
      reachable: false,
      problems: ["The runner no longer has this project's key."],
    };
  try {
    const result = await checkContract({
      base: work.baseUrl,
      key,
      fetcher: ((url: string, init?: ApiInit) =>
        api.fetch(url, init)) as typeof fetch,
    });
    return {
      outcome: result.outcome,
      reachable: result.reachable,
      problems: result.problems.map((p) => clip(p)),
      ...(result.contract && { contract: result.contract }),
    };
  } catch (error) {
    return {
      outcome: "unreachable",
      reachable: false,
      problems: [clip(error)],
    };
  }
}
async function readHealth(
  work: JobInputs["health"],
  key: Signer | undefined,
  api: Api,
): Promise<JobOutput<"health">> {
  if (!key)
    return {
      outcome: "credential_missing",
    };
  try {
    const { refused, status, body, latencyMs } = await signedGet(
      `${work.baseUrl.replace(/\/+$/, "")}/health`,
      work.baseUrl,
      key,
      api,
    );
    if (refused)
      return {
        outcome: refused.outcome,
        latencyMs,
        ...refused.detail,
      };
    if (status !== 200)
      return {
        outcome: "unreachable",
        latencyMs,
        message: `The app answered HTTP ${status}.`,
      };
    if (!isObject(body))
      return {
        outcome: "invalid",
        latencyMs,
        message: "The app's health answer isn't an object.",
      };
    const problems = healthProblems(body);
    if (problems.length)
      return {
        outcome: "invalid",
        latencyMs,
        message: clip(problems[0]),
      };
    const statusValue =
      body.status === "pass" || body.status === "warn" || body.status === "fail"
        ? body.status
        : undefined;
    return {
      outcome: "ok",
      latencyMs,
      status: statusValue,
      ...(typeof body.version === "string" && {
        version: body.version.slice(0, 200),
      }),
      // Named fields only: nothing else an app returns goes further.
      checks: healthChecks(body),
    };
  } catch (error) {
    return { outcome: "unreachable", message: clip(error) };
  }
}
/** One signed request to an app, and how it answered. */
async function signedGet(url: string, audience: string, key: Signer, api: Api) {
  const started = performance.now();
  const response = await api.fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${key.token(audience)}`,
    },
  });
  const latencyMs = performance.now() - started;
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    /* Non-JSON bodies are handled by status checks below. */
  }
  const error = isObject(body) && isObject(body.error) ? body.error : undefined;
  return {
    status: response.status,
    body,
    latencyMs,
    refused:
      response.status === 401 || response.status === 403
        ? {
            outcome:
              error?.code === "clock_skew"
                ? ("clock_skew" as const)
                : ("unauthorized" as const),
            detail:
              typeof error?.message === "string"
                ? { message: clip(error.message) }
                : {},
          }
        : undefined,
  };
}
/** Reads the page after the cursor it was given. Only named fields go further. */
async function readLogs(
  work: JobInputs["logs"],
  key: Signer | undefined,
  api: Api,
  limit = logPageLimit,
): Promise<JobOutput<"logs">> {
  if (!key) return { outcome: "credential_missing" };
  const query = new URLSearchParams({
    limit: String(limit),
    ...(work.after !== undefined && { after: work.after }),
  });
  try {
    const { refused, status, body } = await signedGet(
      `${work.baseUrl.replace(/\/+$/, "")}/logs?${query}`,
      work.baseUrl,
      key,
      limited(api, logResponseBytes),
    );
    if (refused) return { outcome: refused.outcome, ...refused.detail };
    if (status !== 200)
      return {
        outcome: "unreachable",
        message: `The app answered HTTP ${status}.`,
      };
    const all = logLines(body);
    if (!all)
      return {
        outcome: "invalid",
        message: "The app's logs don't follow the contract.",
      };
    // Lines left out here come next, because the cursor stops at the last one
    // reported, so a page of long lines can't outgrow the report.
    let size = 0;
    const count = all.findIndex(
      (line) =>
        (size += Buffer.byteLength(JSON.stringify(line))) > logReportBytes,
    );
    const lines = count < 0 ? all : all.slice(0, Math.max(count, 1));
    return {
      outcome: "ok",
      lines,
      ...(isObject(body) && body.gap === true && { gap: true }),
      // A cursor that didn't move means more asking wouldn't help.
      ...(all.length >= limit &&
        lines.at(-1)?.cursor !== work.after && { more: true }),
      ...(lines.length < all.length && { more: true }),
    };
  } catch (error) {
    // Long lines can make a page too big to read, which would stop the stream
    // for good, so ask for fewer of them.
    if (limit > 1 && /larger than/.test(String(error)))
      return readLogs(work, key, api, Math.max(1, Math.floor(limit / 10)));
    return { outcome: "unreachable", message: clip(error) };
  }
}

/**
 * Reads every queue the app lists, each up to the items the workbench keeps.
 * Only named fields go further, and the snapshot is cut to fit a report.
 */
async function readQueues(
  work: JobInputs["queues"],
  key: Signer | undefined,
  api: Api,
): Promise<JobOutput<"queues">> {
  if (!key) return { outcome: "credential_missing" };
  const base = work.baseUrl.replace(/\/+$/, "");
  // A page of 100 full items can be larger than a health answer.
  const get = (path: string) =>
    signedGet(
      `${base}${path}`,
      work.baseUrl,
      key,
      limited(api, logResponseBytes),
    );
  try {
    const listed = await get("/queues");
    if (listed.refused)
      return {
        outcome: listed.refused.outcome,
        ...listed.refused.detail,
      };
    if (listed.status !== 200)
      return {
        outcome: "unreachable",
        message: `The app answered HTTP ${listed.status}.`,
      };
    const queues = queueList(listed.body);
    if (!queues)
      return {
        outcome: "invalid",
        message: "The app's queues don't follow the contract.",
      };
    let size = 0;
    const out = [];
    for (const queue of queues) {
      const items: NonNullable<ReturnType<typeof queueItems>> = [];
      let after: string | undefined;
      // Pages until the workbench has what it keeps, or the app has no more.
      for (let page = 0; items.length < queueItemsKept && page < 20; page++) {
        const query = new URLSearchParams({
          limit: String(queuePageLimit),
          ...(after && { after }),
        });
        const answer = await get(
          `/queues/${encodeURIComponent(queue.id)}?${query}`,
        );
        if (answer.refused)
          return {
            outcome: answer.refused.outcome,
            ...answer.refused.detail,
          };
        if (answer.status !== 200)
          return {
            outcome: "unreachable",
            message: `The app answered HTTP ${answer.status} for the queue ${queue.id}.`,
          };
        const found = queueItems(answer.body);
        if (!found)
          return {
            outcome: "invalid",
            message: `The queue ${queue.id} doesn't follow the contract.`,
          };
        for (const item of found) {
          if (items.length >= queueItemsKept) break;
          // The same item twice, from a careless page, counts once.
          if (items.some((known) => known.id === item.id)) continue;
          size += Buffer.byteLength(JSON.stringify(item));
          if (size > queueReportBytes) break;
          items.push(item);
        }
        const next = isObject(answer.body) ? answer.body.next : undefined;
        if (
          typeof next !== "string" ||
          !next ||
          next === after ||
          size > queueReportBytes
        )
          break;
        after = next.slice(0, 500);
      }
      out.push({ ...queue, items });
    }
    return { outcome: "ok", queues: out };
  } catch (error) {
    return { outcome: "unreachable", message: clip(error) };
  }
}
/**
 * Whether an approval's writes may run without the owner's passkey, by the
 * app's own catalogue, read now with the project's key rather than taken
 * from the application: each must be a write the app says isn't destructive
 * or external and takes and gives no secrets.
 */
async function automatic(
  approval: JobApproval,
  ctx: AdapterContext,
): Promise<true | string> {
  const key = ctx.signer;
  if (!key || !approval.address)
    return "The runner can't read this app's operations, so nothing ran without your approval.";
  const current = await readOperations(
    { baseUrl: approval.address },
    key,
    ctx.api,
  );
  if (current.outcome !== "ok" || !current.operations)
    return "The runner couldn't read the app's operations to confirm they're safe, so nothing ran. Approve it yourself or try again.";
  for (const item of approval.items) {
    const spec = current.operations.find((o) => o.id === item.operation);
    if (!spec || spec.kind !== "write" || spec.unavailable)
      return `The app doesn't offer "${item.operation}" as a write now, so nothing ran.`;
    if (spec.destructive !== false)
      return `The app says "${item.operation}" is destructive, so it needs your approval each time.`;
    if (spec.external !== false && spec.external !== undefined)
      return `The app says "${item.operation}" acts outside the app, so it needs your approval each time.`;
    if (spec.fields.some((f) => f.secret) || spec.secretOutputs?.length)
      return `"${item.operation}" takes or gives secrets, so it needs your approval each time.`;
  }
  return true;
}
/** Reads the catalogue, normalised by check.mjs: only what a form can draw. */
async function readOperations(
  work: JobInputs["catalogue"],
  key: Signer | undefined,
  api: Api,
): Promise<JobOutput<"catalogue">> {
  if (!key) return { outcome: "credential_missing" };
  try {
    const answer = await signedGet(
      `${work.baseUrl.replace(/\/+$/, "")}/operations`,
      work.baseUrl,
      key,
      limited(api, catalogueBytes),
    );
    if (answer.refused)
      return {
        outcome: answer.refused.outcome,
        ...answer.refused.detail,
      };
    if (answer.status !== 200)
      return {
        outcome: "unreachable",
        message: `The app answered HTTP ${answer.status} for its operations.`,
      };
    const { catalogue, problems } = readCatalogue(answer.body);
    if (!catalogue)
      return {
        outcome: "invalid",
        message: clip(
          problems[0] ?? "The catalogue doesn't follow the contract.",
        ),
      };
    return {
      outcome: "ok",
      ...(catalogue.sealKey && { sealKey: catalogue.sealKey }),
      operations: catalogue.operations,
    };
  } catch (error) {
    return { outcome: "unreachable", message: clip(error) };
  }
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const fieldErrors = (value: unknown) =>
  Array.isArray(value)
    ? value
        .filter((e) => typeof e?.message === "string")
        .slice(0, 50)
        .map((e) => ({
          ...(typeof e.field === "string" && { field: e.field.slice(0, 64) }),
          message: clip(e.message),
        }))
    : undefined;
/** Runs one read. Its output goes to the application whole, up to 1 MB. */
async function runRead(
  work: JobInputs["read"],
  key: Signer | undefined,
  api: Api,
): Promise<JobOutput<"read">> {
  if (!key) return { outcome: "credential_missing" };
  const baseUrl = work.baseUrl;
  if (!baseUrl)
    return { outcome: "invalid", message: "No app address to read from." };
  try {
    const path = `${operationPath(work.operation)}${work.query ? `?${work.query}` : ""}`;
    const answer = await signedGet(
      `${baseUrl.replace(/\/+$/, "")}${path}`,
      baseUrl,
      key,
      limited(api, outputBytes + 1024),
    );
    if (answer.refused)
      return { outcome: answer.refused.outcome, ...answer.refused.detail };
    const error =
      isObject(answer.body) && isObject(answer.body.error)
        ? answer.body.error
        : undefined;
    const message =
      typeof error?.message === "string" ? clip(error.message) : undefined;
    if (answer.status === 422) {
      const fields = fieldErrors(error?.fields);
      return {
        outcome: "invalid_input",
        message: message ?? "The app refused the input.",
        ...(fields && { errors: fields }),
      };
    }
    if (answer.status === 404)
      return {
        outcome: "not_found",
        message: "The app doesn't offer this operation any more.",
      };
    if (answer.status !== 200)
      return {
        outcome: "unreachable",
        message: message ?? `The app answered HTTP ${answer.status}.`,
      };
    const output = isObject(answer.body) ? answer.body.output : undefined;
    if (!isObject(output))
      return {
        outcome: "invalid",
        message: 'The app\'s answer has no "output" object.',
      };
    return {
      outcome: "ok",
      output,
      outputBytes: Buffer.byteLength(JSON.stringify(output)),
    };
  } catch (error) {
    return { outcome: "unreachable", message: clip(error) };
  }
}
/** An output cut to what's kept: whole top-level properties, while they fit. */
export function clipOutput(output: Record<string, unknown>, max: number) {
  const kept: Record<string, unknown> = {};
  let size = 2;
  let clipped = false;
  for (const [name, value] of Object.entries(output)) {
    const length = Buffer.byteLength(JSON.stringify({ [name]: value })) - 1;
    if (size + length > max) {
      clipped = true;
      continue;
    }
    kept[name] = value;
    size += length;
  }
  return { output: kept, clipped };
}
type ActionOutcome = {
  status:
    "done" | "already_done" | "conflict" | "refused" | "unknown" | "failed";
  message?: string;
  errors?: { field?: string; message: string }[];
  output?: Record<string, unknown>;
  outputClipped?: boolean;
  sealed?: Record<string, string>;
  /** The app refused the workbench, so the rest would be refused too. */
  stop?: boolean;
};
/** One approved item as the app takes it: where, and the exact body. */
interface Request {
  index: number;
  path: string;
  body: string;
  write: boolean;
  /** Output properties the app seals: never passed on as they are. */
  secretOutputs?: string[];
}
/**
 * An approved item as a request. A queue decision goes to its item's action
 * with only the reason; a write goes to its operation with its input, as the
 * canonical JSON the owner signed, so its `bdh` is the signed hash.
 */
function requestOf(
  kind: Approved["kind"],
  item: ApprovedItem,
  work: ApplyInput,
): Request | undefined {
  const secretOutputs = work.secretOutputs?.[String(item.index)];
  // The signed kind says what an item is: a write may be named `decide` too.
  if (kind === "write")
    return {
      index: item.index,
      path: operationPath(item.operation),
      body: canonicalJson(item.input),
      write: true,
      ...(secretOutputs?.length && { secretOutputs }),
    };
  if (item.operation !== decideOperation) return undefined;
  const { queue, item: id, action, reason } = item.input;
  if (typeof queue !== "string" || typeof id !== "string") return undefined;
  if (typeof action !== "string") return undefined;
  return {
    index: item.index,
    path: queueActionPath(queue, id, action),
    body: canonicalJson(typeof reason === "string" ? { reason } : {}),
    write: false,
  };
}
/**
 * Sends one request exactly as the owner signed it, again after a lost answer:
 * the key makes that safe. Secret outputs go on only sealed; anything the app
 * sent unsealed under a secret's name is dropped.
 */
async function sendRequest(
  approval: Approved,
  request: Request,
  key: Signer,
  api: Api,
  retryMs: number,
): Promise<ActionOutcome> {
  const baseUrl = approval.address ?? "";
  const idempotency = idempotencyKey(approval.id, request.index);
  const results: readonly string[] = request.write
    ? operationResults
    : actionResults;
  let last = "";
  for (let attempt = 0; attempt < actionAttempts; attempt++) {
    if (attempt)
      await new Promise((done) => setTimeout(done, retryMs * attempt));
    try {
      const response = await limited(api, outputBytes + 64 * 1024).fetch(
        `${baseUrl.replace(/\/+$/, "")}${request.path}`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "Idempotency-Key": idempotency,
            Authorization: `Bearer ${signWrite(key, baseUrl, request.path, idempotency, request.body)}`,
          },
          body: request.body,
        },
      );
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        /* Non-JSON bodies are handled by status checks below. */
      }
      const record = isObject(body) ? body : undefined;
      const error = record && isObject(record.error) ? record.error : undefined;
      const message =
        typeof record?.message === "string"
          ? clip(record.message)
          : typeof error?.message === "string"
            ? clip(error.message)
            : undefined;
      if (
        response.status === 200 &&
        typeof record?.result === "string" &&
        results.includes(record.result)
      )
        return {
          status: record.result as ActionOutcome["status"],
          ...(message && { message }),
          ...answered(request, record),
        };
      if (response.status === 401 || response.status === 403)
        return {
          status: "failed",
          stop: true,
          message:
            error?.code === "clock_skew"
              ? "The app's clock looks wrong, so it refused the workbench."
              : "The app refused the workbench's signature.",
        };
      if (response.status === 409)
        return {
          status: "conflict",
          message: message ?? "The app reported a conflict.",
        };
      // Nothing was stored for these, and sending them again wouldn't help.
      if (response.status >= 400 && response.status < 500)
        return {
          status: "failed",
          message: message ?? `The app answered HTTP ${response.status}.`,
        };
      last = `The app answered HTTP ${response.status}.`;
    } catch (error) {
      last = clip(error);
    }
  }
  return { status: "failed", message: last || "The app could not be reached." };
}
/** An operation's errors, output and sealed outputs, each kept to its limit. */
function answered(
  request: Request,
  body: Record<string, unknown>,
): Partial<ActionOutcome> {
  const errors = fieldErrors(body.errors);
  if (!isObject(body.output)) return errors ? { errors } : {};
  const secret = new Set(request.secretOutputs ?? []);
  const sealed: Record<string, string> = {};
  const plain: Record<string, unknown> = {};
  const dropped: string[] = [];
  const tooLarge: string[] = [];
  let sealedLength = 0;
  for (const [name, value] of Object.entries(body.output)) {
    if (!secret.has(name)) plain[name] = value;
    else if (typeof value !== "string" || !sealedHeader(value))
      dropped.push(name);
    // Beyond what a report can carry: said plainly, rather than a report the
    // application refuses every time.
    else if (sealedLength + value.length > sealedOutputsBytes)
      tooLarge.push(name);
    else {
      sealed[name] = value;
      sealedLength += value.length;
    }
  }
  const { output, clipped } = clipOutput(plain, outputKeptBytes);
  return {
    ...(errors && { errors }),
    output,
    ...(clipped && { outputClipped: true }),
    ...(Object.keys(sealed).length && { sealed }),
    ...((dropped.length || tooLarge.length) && {
      errors: [
        ...(errors ?? []),
        ...(dropped.length
          ? [
              {
                message: `The app returned ${dropped.map((d) => `"${d}"`).join(", ")} unsealed, so it was discarded.`,
              },
            ]
          : []),
        ...(tooLarge.length
          ? [
              {
                message: `The app's sealed ${tooLarge.map((d) => `"${d}"`).join(", ")} went beyond the 1 MB a write's output may hold, so it was discarded.`,
              },
            ]
          : []),
      ],
    }),
  };
}
/**
 * Runs the items of an approval the runner already checked. Each result
 * reports as it happens, so a restart resumes where it stopped.
 */
async function runBatch(
  work: ApplyInput,
  ctx: AdapterContext,
): Promise<JobOutput<"apply">> {
  const { api, retryMs } = ctx;
  const approval = ctx.approval;
  if (!approval || !approval.address)
    return {
      kind: "finished",
      outcome: "refused",
      message: "No approval names the app's address, so nothing was sent.",
    };
  const key = ctx.signer;
  // Secrets were sealed to the key the owner's browser was shown. Before the
  // first send, the runner reads the app's key itself: if it changed, the app
  // couldn't open them, so nothing is sent and the owner types them again.
  if (approval.state === "start" && approval.sealKey && key) {
    const current = await readOperations(
      { baseUrl: approval.address },
      key,
      api,
    );
    const thumbprint = current.sealKey
      ? sealThumbprint(current.sealKey)
      : undefined;
    if (thumbprint !== approval.sealKey)
      return {
        kind: "finished",
        outcome: "refused",
        message:
          current.outcome !== "ok"
            ? "The runner couldn't read the app's sealing key, so nothing was sent. Apply it again."
            : "The app's sealing key changed since you approved this, so nothing was sent. Type the secrets again.",
      };
  }
  let stopped: string | undefined = key
    ? undefined
    : "The runner no longer has this project's key.";
  for (const index of work.pending) {
    const item = approval.items.find((x) => x.index === index);
    const request = item && requestOf(approval.kind, item, work);
    const outcome: ActionOutcome = !request
      ? { status: "failed", message: "This item can't be sent to an app." }
      : stopped
        ? { status: "failed", message: stopped }
        : await sendRequest(approval, request, key!, api, retryMs);
    if (outcome.stop) stopped = outcome.message;
    const { stop: _stop, ...result } = outcome;
    await ctx.report({ kind: "item", index, ...result });
  }
  return { kind: "finished", outcome: "ok" };
}
