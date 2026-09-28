import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { CronExpressionParser } from "cron-parser";
import { z } from "zod";
import type { Health, Monitor, Observation } from "../shared/types.ts";
import { entity, Store } from "./store.ts";

const seconds = (n: number) => n * 1000;
const digest = (token: string) => createHash("sha256").update(token).digest();
const dateEntity = (at: Date, id?: string) => ({
  ...entity(id),
  createdAt: at.toISOString(),
  updatedAt: at.toISOString(),
});
const nextOccurrence = (schedule: string, timezone: string, at: Date) =>
  CronExpressionParser.parse(schedule, {
    currentDate: at,
    tz: timezone,
    hashSeed: `${schedule}:${timezone}`,
  })
    .next()
    .toISOString()!;
const blockedAddress = (address: string) =>
  /^(169\.254\.|0\.|100\.100\.100\.200$|fe[89ab][0-9a-f]:|fd00:ec2:|::ffff:a9fe:|::ffff:169\.254\.)/i.test(
    address.replace(/^\[|\]$/g, ""),
  );

function httpUrl(value: string): URL {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    blockedAddress(url.hostname) ||
    /(^|\.)metadata(\.|$)/i.test(url.hostname)
  ) {
    throw new Error(
      "Use a credentials-free HTTP(S) URL; cloud metadata addresses are forbidden",
    );
  }
  return url;
}

function requestStatus(url: URL): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    // Validate the addresses used by this connection, avoiding a second DNS lookup.
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      method: "GET",
      signal: AbortSignal.timeout(15000),
      autoSelectFamily: false,
      headers: { "user-agent": "AI-Workspace-Monitor/1" },
      lookup(hostname, _options, callback) {
        lookup(hostname, { all: true }).then(
          (addresses) => {
            if (
              !addresses.length ||
              addresses.some((item) => blockedAddress(item.address))
            )
              callback(
                new Error("Cloud metadata destination is forbidden"),
                "",
                4,
              );
            else callback(null, addresses[0].address, addresses[0].family);
          },
          (error) => callback(error, "", 4),
        );
      },
    };
    const pending = request(url, options, (response) => {
      resolve(response.statusCode || 0);
      response.destroy();
    });
    pending.on("error", reject);
    pending.end();
  });
}

const monitorSchema = z
  .object({
    projectId: z.string().min(1),
    name: z.string().trim().min(1).max(160),
    kind: z.enum(["http", "heartbeat", "job"]),
    url: z.string().max(2048).optional(),
    schedule: z.string().max(160).optional(),
    timezone: z.string().default("UTC"),
    graceSeconds: z.number().int().min(0).max(604800).default(120),
    maxRuntimeSeconds: z.number().int().min(1).max(2592000).default(3600),
    intervalSeconds: z.number().int().min(10).max(604800).default(300),
    enabled: z.boolean().default(true),
  })
  .strict();

export function createMonitor(
  store: Store,
  input: unknown,
  at = new Date(),
): { monitor: Monitor; token?: string } {
  const value = monitorSchema.parse(input);
  store.require("projects", value.projectId);
  new Intl.DateTimeFormat("en", { timeZone: value.timezone });
  if (value.kind === "http") {
    if (!value.url) throw new Error("HTTP URL is required");
    httpUrl(value.url);
  }
  if (value.kind === "job" && !value.schedule)
    throw new Error("Job schedule is required");
  const token =
    value.kind === "http" ? undefined : randomBytes(32).toString("base64url");
  const monitor: Monitor = {
    ...dateEntity(at),
    ...value,
    intervalSeconds: value.kind === "http" ? 300 : value.intervalSeconds,
    status: "unknown",
    consecutiveFailures: 0,
    ...(token ? { tokenHash: digest(token).toString("hex") } : {}),
    ...(value.kind === "job"
      ? { nextExpectedAt: nextOccurrence(value.schedule!, value.timezone, at) }
      : {}),
  };
  store.put("monitors", monitor);
  // The hash is an internal implementation detail, never part of creation's response.
  const { tokenHash: _, ...publicMonitor } = monitor;
  return { monitor: publicMonitor, ...(token ? { token } : {}) };
}

function health(
  store: Store,
  monitor: Monitor,
  status: Health,
  detail: string,
  at: Date,
): Monitor {
  monitor.status = status;
  const ongoing = store
    .list("attention")
    .find(
      (item) =>
        item.kind === "incident" &&
        item.subjectId === monitor.id &&
        !item.resolvedAt,
    );
  if (["failing", "missing", "stale"].includes(status)) {
    const title = `${monitor.name}: ${status}`;
    if (!ongoing)
      store.put("attention", {
        ...dateEntity(at),
        projectId: monitor.projectId,
        kind: "incident",
        subjectId: monitor.id,
        title,
        detail,
      });
    else if (ongoing.title !== title || ongoing.detail !== detail)
      store.put("attention", { ...ongoing, title, detail, readAt: undefined });
  } else if (status === "healthy" && ongoing)
    store.put("attention", {
      ...ongoing,
      resolvedAt: at.toISOString(),
      detail: `${ongoing.detail}\nRecovered at ${at.toISOString()}`,
    });
  return store.put("monitors", monitor);
}

const reportSchema = z
  .object({
    event: z.enum(["heartbeat", "start", "complete", "failure"]),
    runId: z.string().min(1).max(200).optional(),
    output: z.string().max(65536).default(""),
    occurredAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

export function report(
  store: Store,
  monitorId: string,
  token: string,
  input: unknown,
  at = new Date(),
) {
  const result = store.transaction(() => {
    const monitor = store.require("monitors", monitorId);
    const hash = Buffer.from(monitor.tokenHash || "", "hex");
    if (hash.length !== 32 || !timingSafeEqual(hash, digest(token)))
      throw new Error("Invalid monitor token");
    if (!monitor.enabled) throw new Error("Monitor is disabled");
    const value = reportSchema.parse(input);
    if (
      monitor.kind === "heartbeat" &&
      value.event !== "heartbeat" &&
      value.event !== "failure"
    )
      throw new Error("Heartbeat monitors accept heartbeat or failure");
    if (monitor.kind === "job" && (!value.runId || value.event === "heartbeat"))
      throw new Error(
        "Job reports require runId and start, complete, or failure",
      );
    const occurred = value.occurredAt ? new Date(value.occurredAt) : at;
    if (
      +occurred > +at + seconds(30) ||
      +occurred < Date.parse(monitor.createdAt)
    )
      throw new Error(
        "Report timestamp is outside the monitor lifetime or in the future",
      );
    if (
      monitor.kind === "job" &&
      value.runId === monitor.lastRunId &&
      value.event !== "start" &&
      monitor.lastStartedAt &&
      +occurred < Date.parse(monitor.lastStartedAt)
    )
      throw new Error("Completion cannot precede its execution start");
    const id = value.runId
      ? digest(`${monitor.id}:${value.runId}:${value.event}`).toString("hex")
      : undefined;
    if (id && store.get("observations", id))
      return { monitor, duplicate: true };
    const observation: Observation = {
      ...dateEntity(occurred, id),
      monitorId,
      event: value.event,
      runId: value.runId,
      output: value.output,
    };
    const previousForRun = value.runId
      ? store
          .list("observations")
          .filter(
            (item) =>
              item.monitorId === monitorId && item.runId === value.runId,
          )
      : [];
    store.put("observations", observation);
    // Old evidence remains reviewable but cannot change the currently observed execution.
    const terminalExists = previousForRun.some(
      (item) => item.event === "complete" || item.event === "failure",
    );
    const oldTime =
      monitor.lastObservedAt && +occurred < Date.parse(monitor.lastObservedAt);
    const oldRun =
      monitor.kind === "job" &&
      monitor.lastRunId &&
      value.runId !== monitor.lastRunId &&
      (previousForRun.length > 0 || value.event !== "start");
    if (oldTime || oldRun || terminalExists)
      return { monitor, observation, ignored: true };
    monitor.lastObservedAt = occurred.toISOString();
    if (monitor.kind === "job") {
      monitor.lastRunId = value.runId;
      if (value.event === "start") {
        monitor.lastStartedAt = occurred.toISOString();
        monitor.nextExpectedAt = nextOccurrence(
          monitor.schedule!,
          monitor.timezone,
          occurred,
        );
      } else if (!monitor.lastStartedAt)
        monitor.nextExpectedAt = nextOccurrence(
          monitor.schedule!,
          monitor.timezone,
          occurred,
        );
    }
    let status: Health =
      value.event === "start"
        ? "running"
        : value.event === "failure"
          ? "failing"
          : "healthy";
    if (status === "healthy") {
      monitor.lastSuccessAt = occurred.toISOString();
      monitor.consecutiveFailures = 0;
    }
    if (status === "failing") monitor.consecutiveFailures++;
    // A report delayed in transit does not prove the process is healthy now.
    if (
      monitor.kind === "heartbeat" &&
      +at - +occurred > seconds(monitor.intervalSeconds + monitor.graceSeconds)
    )
      status = "stale";
    if (
      monitor.kind === "job" &&
      status === "healthy" &&
      monitor.nextExpectedAt &&
      +at > Date.parse(monitor.nextExpectedAt) + seconds(monitor.graceSeconds)
    )
      status = "missing";
    const detail =
      status === "missing"
        ? `No execution reported for ${monitor.nextExpectedAt} (${monitor.timezone}).`
        : value.event === "failure"
          ? "The process reported failure. See the retained report output."
          : "The latest process report is stale.";
    const result = health(store, monitor, status, detail, at);
    return { monitor: result, observation };
  });
  const { tokenHash: _, ...monitor } = result.monitor;
  return { ...result, monitor };
}

export function evaluateMonitors(store: Store, at = new Date()) {
  return store.transaction(() =>
    store
      .list("monitors")
      .filter((m) => m.enabled)
      .map((monitor) => {
        const elapsed =
          +at - Date.parse(monitor.lastObservedAt || monitor.createdAt);
        if (
          monitor.kind === "http" &&
          elapsed > seconds(600 + monitor.graceSeconds)
        )
          return health(
            store,
            monitor,
            "stale",
            "No recent HTTP observation; endpoint health is unknown.",
            at,
          );
        if (
          monitor.kind === "heartbeat" &&
          elapsed > seconds(monitor.intervalSeconds + monitor.graceSeconds)
        )
          return health(
            store,
            monitor,
            monitor.lastObservedAt ? "stale" : "missing",
            monitor.lastObservedAt
              ? "The latest heartbeat is stale."
              : "The first heartbeat is overdue.",
            at,
          );
        if (monitor.kind === "job") {
          const terminal = store
            .list("observations")
            .some(
              (o) =>
                o.monitorId === monitor.id &&
                o.runId === monitor.lastRunId &&
                (o.event === "complete" || o.event === "failure"),
            );
          if (monitor.lastStartedAt && !terminal) {
            if (
              +at >
              Date.parse(monitor.lastStartedAt) +
                seconds(monitor.maxRuntimeSeconds)
            )
              return health(
                store,
                monitor,
                "stale",
                "The reported execution exceeded its maximum runtime without a completion report.",
                at,
              );
          } else if (
            monitor.nextExpectedAt &&
            +at >
              Date.parse(monitor.nextExpectedAt) + seconds(monitor.graceSeconds)
          ) {
            return health(
              store,
              monitor,
              "missing",
              `No execution reported for ${monitor.nextExpectedAt} (${monitor.timezone}).`,
              at,
            );
          }
        }
        return monitor;
      }),
  );
}

const httpInFlight = new WeakMap<Store, Set<string>>();
export async function checkHttpMonitors(
  store: Store,
  at = new Date(),
  fetcher: typeof fetch = fetch,
) {
  let active = httpInFlight.get(store);
  if (!active) {
    active = new Set();
    httpInFlight.set(store, active);
  }
  for (const candidate of store
    .list("monitors")
    .filter((m) => m.kind === "http" && m.enabled)) {
    if (
      active.has(candidate.id) ||
      (candidate.lastObservedAt &&
        +at - Date.parse(candidate.lastObservedAt) < seconds(300))
    )
      continue;
    active.add(candidate.id);
    let success = false,
      statusCode: number | undefined,
      output = "";
    try {
      const url = httpUrl(candidate.url!);
      if (fetcher === fetch) {
        statusCode = await requestStatus(url);
        success = statusCode >= 200 && statusCode < 300;
      } else {
        const response = await fetcher(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(15000),
          headers: { "user-agent": "AI-Workspace-Monitor/1" },
        });
        statusCode = response.status;
        success = response.ok;
        await response.body?.cancel();
      }
      output = `HTTP ${statusCode}`;
    } catch (error) {
      output =
        error instanceof Error
          ? error.message.slice(0, 1000)
          : "HTTP request failed";
    }
    try {
      store.transaction(() => {
        const monitor = store.require("monitors", candidate.id);
        store.put("observations", {
          ...dateEntity(at),
          monitorId: monitor.id,
          event: success ? "success" : "failure",
          output,
          statusCode,
        });
        monitor.lastObservedAt = at.toISOString();
        monitor.consecutiveFailures = success
          ? 0
          : monitor.consecutiveFailures + 1;
        if (success) monitor.lastSuccessAt = at.toISOString();
        health(
          store,
          monitor,
          success
            ? "healthy"
            : monitor.consecutiveFailures >= 2
              ? "failing"
              : monitor.status,
          "Two consecutive HTTP checks failed. See the retained observations.",
          at,
        );
      });
    } finally {
      active.delete(candidate.id);
    }
  }
}

export function recordTick(store: Store, at = new Date(), detectGap = true) {
  const id = "monitoring:lastTick";
  const previous = store.get("meta", id);
  if (
    detectGap &&
    previous &&
    +at - Date.parse(previous.value) > seconds(120)
  ) {
    store.put("gaps", {
      ...dateEntity(at),
      start: previous.value,
      end: at.toISOString(),
      reason:
        "Monitoring observations were interrupted; the computer may have slept or the scheduler stopped responding.",
    });
  }
  store.put("meta", {
    ...(previous || dateEntity(at, id)),
    value: at.toISOString(),
  });
}

export function recordStartupGap(store: Store, at = new Date()) {
  store.transaction(() => {
    const open = store.list("gaps").filter((gap) => !gap.end);
    for (const gap of open)
      store.put("gaps", { ...gap, end: at.toISOString() });
    const previous = store.get("meta", "monitoring:lastTick");
    if (
      !open.length &&
      previous &&
      +at - Date.parse(previous.value) > seconds(120)
    ) {
      store.put("gaps", {
        ...dateEntity(at),
        start: previous.value,
        end: at.toISOString(),
        reason:
          "Workspace was unavailable; no monitoring observations exist for this interval.",
      });
    }
    recordTick(store, at, false);
  });
}
