import test from "node:test";
import assert from "node:assert/strict";
import { Store, entity } from "../server/store.ts";
import { Domain } from "../server/domain.ts";
import { createActions } from "../server/actions.ts";
import { harnessArgs } from "../server/execution.ts";
import type { Gateway } from "../server/gateway.ts";
import { model, closeAfterTest, rated } from "./fixtures.ts";
import { finish, setup, spendAutomaticRetry } from "./domain-fixture.ts";

test("unset models default to the reported catalog without replacing explicit choices", (t) => {
  const store = closeAfterTest(t, new Store()),
    domain = new Domain(store),
    project = domain.createProject("local-owner", "Example");
  const unset = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "What are our options?",
    requestId: "unset",
  });
  const catalog = (harness: "codex" | "claude", ids: string[]) =>
    store.put("harnesses", {
      ...entity(harness),
      harness,
      version: "1",
      checkedAt: new Date().toISOString(),
      models: ids.map((id) => ({
        id,
        name: id,
        efforts: ["low", "medium"] as ("low" | "medium")[],
      })),
    });
  assert.equal(domain.claim(), null);
  catalog("codex", ["codex-first", "codex-second"]);
  catalog("claude", ["sonnet", "opus"]);
  store.put("settings", {
    ...store.require("settings", "settings"),
    review: { harness: "claude", model: "chosen", effort: "high" },
  });
  domain.applyCatalogDefaults();
  const settings = store.require("settings", "settings");
  assert.deepEqual(settings.providers.codex, {
    harness: "codex",
    model: "codex-first",
    effort: "low",
  });
  assert.equal(settings.providers.claude.model, "opus");
  assert.deepEqual(settings.automation, {
    harness: "codex",
    model: "codex-first",
    effort: "low",
  });
  assert.deepEqual(settings.review, {
    harness: "claude",
    model: "chosen",
    effort: "high",
  });
  const first = domain.claim()!;
  assert.equal(first.execution.model, "codex-first");
  assert.equal(store.require("sessions", unset.id).model.model, "");
  finish(domain, first);
  store.put("settings", {
    ...settings,
    review: { harness: "codex", model: "", effort: "high" },
  });
  domain.requestDelivery(unset.id, "local-owner");
  store.put("settings", {
    ...settings,
    providers: {
      ...settings.providers,
      codex: { harness: "codex", model: "provider-choice", effort: "high" },
    },
    review: { harness: "codex", model: "review-choice", effort: "high" },
  });
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  assert.equal(review.execution.model, "review-choice");
});

test("models without effort levels strip stale effort on claim and omit effort in defaults", (t) => {
  const store = closeAfterTest(t, new Store()),
    domain = new Domain(store),
    project = domain.createProject("local-owner", "Example");
  // Queue a session before the catalog is reported, carrying a stale effort.
  const stale = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "use orchestrator",
    requestId: "stale-effort",
    model: {
      harness: "antigravity",
      model: "gemini-pro-orchestrator-neon",
      effort: "high",
    },
  });
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.5.27",
    checkedAt: new Date().toISOString(),
    models: [
      {
        id: "gemini-pro-orchestrator-neon",
        name: "Orchestrator (Neon)",
        efforts: [],
      },
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
    ],
  });
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
  });
  domain.applyCatalogDefaults();
  assert.deepEqual(
    store.require("settings", "settings").providers.antigravity,
    { harness: "antigravity", model: "gemini-pro-orchestrator-neon" },
  );

  // Even a queued execution saved before the catalog arrived runs without effort.
  const claimed = domain.claim()!;
  assert.equal(claimed.execution.sessionId, stale.id);
  assert.equal(claimed.execution.model, "gemini-pro-orchestrator-neon");
  assert.equal(claimed.execution.effort, undefined);
  // The session itself was corrected when the catalog arrived.
  assert.deepEqual(store.require("sessions", stale.id).model, {
    harness: "antigravity",
    model: "gemini-pro-orchestrator-neon",
  });

  // An effort-capable model omitting effort resolves to a supported default.
  assert.deepEqual(
    domain.resolveModel({ harness: "antigravity", model: "gemini-4-neon" }),
    { harness: "antigravity", model: "gemini-4-neon", effort: "high" },
  );
});

test("a saved effort its model rejects is corrected on load, on save and before a run", (t) => {
  const store = closeAfterTest(t, new Store());
  new Domain(store);
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.6.4",
    checkedAt: new Date().toISOString(),
    models: [
      { id: "gemini-pro-orchestrator", name: "Orchestrator", efforts: [] },
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
    ],
  });
  const stale = {
    harness: "antigravity" as const,
    model: "gemini-pro-orchestrator",
    effort: "high" as const,
  };
  const clean = { harness: stale.harness, model: stale.model };
  const unsupported = {
    harness: "antigravity" as const,
    model: "gemini-4-neon",
    effort: "max" as const,
  };
  const corrected = { ...unsupported, effort: "high" as const };
  const unlisted = { ...unsupported, model: "not-in-the-catalog" };
  const settings = store.require("settings", "settings");
  store.put("settings", {
    ...settings,
    providers: { ...settings.providers, antigravity: stale },
    review: unsupported,
    automation: unlisted,
  });

  // Starting on data an earlier version saved corrects Settings by itself.
  const domain = new Domain(store);
  const loaded = store.require("settings", "settings");
  assert.deepEqual(loaded.providers.antigravity, clean);
  assert.deepEqual(loaded.review, corrected);
  assert.deepEqual(loaded.automation, unlisted);

  // Every way of saving a selection stores only what its model accepts.
  const actions = createActions(store, domain, {} as Gateway);
  const saved = actions.updateSettings({
    providers: { antigravity: stale },
    review: stale,
    automation: unsupported,
    capacity: 2,
  });
  assert.deepEqual(saved.providers.antigravity, clean);
  assert.deepEqual(saved.review, clean);
  assert.deepEqual(saved.automation, corrected);
  const project = domain.createProject("local-owner", "Example");
  const session = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Use the orchestrator",
    requestId: "saved-effort",
    model: stale,
    reviewModel: unsupported,
  });
  assert.deepEqual(session.model, clean);
  assert.deepEqual(session.reviewModel, corrected);
  const updated = actions.updateSession("local-owner", session.id, {
    model: unsupported,
    reviewModel: stale,
  });
  assert.deepEqual(updated.model, corrected);
  assert.deepEqual(updated.reviewModel, clean);
  const automation = actions.automations.create("local-owner", {
    projectId: project.id,
    name: "Audit",
    trigger: { kind: "ops.check_down" },
    action: { prompt: "Audit", model: stale },
    grant: "read",
  });
  assert.deepEqual(automation.action.model, clean);
  assert.deepEqual(
    actions.automations.update("local-owner", automation.id, {
      action: { model: unsupported },
    }).action.model,
    corrected,
  );

  // Sessions and automations saved before this rule are corrected on load too.
  store.put("sessions", { ...updated, model: stale, reviewModel: unsupported });
  store.put("automations", {
    ...store.require("automations", automation.id),
    action: { ...automation.action, model: unsupported },
  });
  new Domain(store);
  const reloaded = store.require("sessions", session.id);
  assert.deepEqual(reloaded.model, clean);
  assert.deepEqual(reloaded.reviewModel, corrected);
  assert.deepEqual(
    store.require("automations", automation.id).action.model,
    corrected,
  );
  // With nothing left to correct, loading again writes nothing.
  const events = store.events(0, 500).length;
  new Domain(store);
  assert.equal(store.events(0, 500).length, events);

  // An execution queued with a stale effort reaches the CLI without it.
  const [queued] = store.list("executions", { sessionId: session.id });
  store.put("executions", { ...queued, ...stale });
  const { execution } = domain.claim()!;
  assert.equal(execution.id, queued.id);
  assert.equal(execution.effort, undefined);
  assert.ok(!harnessArgs(execution, "Prompt").includes("--effort"));
});

test("Antigravity runs without an effort until its catalog confirms the model takes one", (t) => {
  const store = closeAfterTest(t, new Store());
  const domain = new Domain(store);
  const project = domain.createProject("local-owner", "Example");
  const args = (
    harness: "antigravity" | "claude",
    model: string,
    requestId: string,
  ) => {
    const selection = { harness, model, effort: "high" as const };
    const session = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: "Start",
      requestId,
      model: selection,
    });
    // The owner's choice is kept for when the catalog arrives.
    assert.deepEqual(session.model, selection);
    const job = domain.claim()!;
    assert.equal(job.session.id, session.id);
    finish(domain, job);
    return harnessArgs(job.execution, "Prompt");
  };
  // The worker claims before it has reported any catalog.
  for (const id of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"])
    assert.ok(!args("antigravity", id, id).includes("--effort"));
  // Other harnesses accept an effort for any model.
  assert.ok(args("claude", "opus", "claude").includes("--effort"));
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.6.4",
    checkedAt: new Date().toISOString(),
    models: [{ id: "gemini-4-neon", name: "Neon", efforts: ["low", "high"] }],
  });
  // A catalog that doesn't list the model confirms nothing; one that does, does.
  assert.ok(
    !args("antigravity", "gemini-pro-orchestrator", "unlisted").includes(
      "--effort",
    ),
  );
  assert.ok(
    args("antigravity", "gemini-4-neon", "listed").includes("--effort"),
  );
});

test("a run paused by a provider limit resumes on the model configured since", (t) => {
  const { domain, store, session } = setup(t);
  finish(domain, domain.claim()!);
  const d = domain.requestDelivery(session.id, "local-owner");
  const limited = {
    status: "paused",
    error: "Provider limit reached; resume after the limit resets",
    retryAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const review = domain.claim()!;
  assert.equal(review.execution.kind, "review");
  finish(domain, review, limited);
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  const claude = {
    harness: "claude" as const,
    model: "opus",
    effort: "high" as const,
  };
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: claude,
  });
  domain.resume(session.id, "local-owner");
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.id, review.execution.id);
  assert.deepEqual(
    {
      harness: resumed.execution.harness,
      model: resumed.execution.model,
      retryAt: resumed.execution.retryAt,
    },
    { harness: "claude", model: "opus", retryAt: undefined },
  );

  // Turns follow the session's model; an unchanged model retries as before.
  finish(domain, resumed, rated({ L1: "Bug" }));
  const repair = domain.claim()!;
  finish(domain, repair, limited);
  domain.resume(session.id, "local-owner");
  const same = domain.claim()!;
  assert.equal(same.execution.id, repair.execution.id);
  assert.equal(same.execution.model, "test-model");
  finish(domain, same, limited);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    model: claude,
  });
  domain.resume(session.id, "local-owner");
  const moved = domain.claim()!;
  assert.equal(moved.execution.id, repair.execution.id);
  assert.equal(moved.execution.harness, "claude");

  // Pauses without a provider limit keep their model and native conversation.
  domain.interrupt(session.id, "local-owner");
  finish(domain, moved, { status: "paused" });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    model: model(),
  });
  domain.resume(session.id, "local-owner");
  assert.equal(domain.claim()!.execution.harness, "claude");
});

test("a provider limit retries at the reported quota reset, else after the backoff", (t) => {
  const { domain, store, session } = setup(t);
  const backoff = new Date(Date.now() + 3_600_000).toISOString(),
    reset = new Date(Date.now() + 3 * 3_600_000).toISOString(),
    later = new Date(Date.now() + 50 * 3_600_000).toISOString();
  const pause = () => {
    const job = domain.claim()!;
    finish(domain, job, { status: "paused", retryAt: backoff });
    const { retryAt } = store.require("executions", job.execution.id);
    domain.resume(session.id, "local-owner");
    return { retryAt };
  };
  assert.equal(pause().retryAt, backoff);
  store.put("quotas", {
    ...entity("codex"),
    provider: "codex",
    buckets: [
      {
        id: "codex",
        windows: [
          { usedPercent: 100, windowMinutes: 300, resetsAt: reset },
          { usedPercent: 40, windowMinutes: 10080, resetsAt: later },
        ],
      },
      // Another model's exhausted bucket does not hold this one.
      {
        id: "codex_other",
        name: "Other-Model",
        windows: [{ usedPercent: 100, windowMinutes: 10080, resetsAt: later }],
      },
    ],
  });
  assert.equal(pause().retryAt, reset);
  // A window that has already reset leaves the backoff.
  store.put("quotas", {
    ...store.require("quotas", "codex"),
    buckets: [
      {
        id: "codex",
        windows: [
          {
            usedPercent: 100,
            windowMinutes: 300,
            resetsAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      },
    ],
  });
  assert.equal(pause().retryAt, backoff);
});

test("a provider-reported reset sets the retry, unless the quota snapshot knows a later exhausted window", (t) => {
  const { domain, store, session } = setup(t);
  const start = Date.now(),
    at = (h: number) => new Date(start + h * 3_600_000).toISOString();
  const pause = (options: object) => {
    const job = domain.claim()!;
    finish(domain, job, {
      status: "paused",
      error: "Provider limit reached; resume after the limit resets",
      ...options,
    });
    const { status, retryAt } = store.require("executions", job.execution.id);
    assert.equal(status, "paused");
    assert.equal(store.require("sessions", session.id).status, "paused");
    domain.resume(session.id, "local-owner");
    return retryAt;
  };
  // The worker sends the reported reset as both retryAt and resetAt.
  assert.equal(pause({ retryAt: at(4), resetAt: at(4) }), at(4));
  store.put("quotas", {
    ...entity("codex"),
    provider: "codex",
    buckets: [
      {
        id: "codex",
        windows: [{ usedPercent: 100, windowMinutes: 300, resetsAt: at(2) }],
      },
    ],
  });
  // An earlier snapshot reset would only hit the limit again.
  assert.equal(pause({ retryAt: at(4), resetAt: at(4) }), at(4));
  // A later exhausted window in the snapshot holds the retry longer.
  assert.equal(pause({ retryAt: at(1), resetAt: at(1) }), at(2));
  // A reported reset that already passed falls back to the snapshot.
  assert.equal(pause({ retryAt: at(1), resetAt: at(-1) }), at(2));
});

test("a run paused by a provider limit resumes by itself once the limit resets", (t) => {
  const { domain, store, session } = setup(t);
  const past = new Date(Date.now() - 60_000).toISOString(),
    future = new Date(Date.now() + 3_600_000).toISOString();
  const job = domain.claim()!;
  finish(domain, job, { status: "paused", retryAt: future });
  assert.equal(domain.claim(), null);
  store.put("executions", {
    ...store.require("executions", job.execution.id),
    retryAt: past,
  });
  // Manual control holds it like any other paused work.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: "owner",
  });
  assert.equal(domain.claim(), null);
  store.put("sessions", {
    ...store.require("sessions", session.id),
    writer: null,
  });
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.id, job.execution.id);
  assert.equal(resumed.execution.retryAt, undefined);

  // Later work supersedes a limited turn, which then never restarts.
  finish(domain, resumed, { status: "paused", retryAt: past });
  domain.message(session.id, "local-owner", {
    content: "Try something else",
    attachments: [],
    requestId: "later",
  });
  finish(domain, domain.claim()!);
  domain.interrupt(session.id, "local-owner");
  assert.equal(domain.claim(), null);
  assert.equal(store.require("executions", job.execution.id).status, "paused");

  // A delivery's limited step continues its delivery.
  const d = domain.requestDelivery(session.id, "local-owner");
  const review = domain.claim()!;
  finish(domain, review, { status: "paused", retryAt: past });
  assert.equal(store.require("deliveries", d.id).status, "blocked");
  assert.equal(domain.claim()!.execution.id, review.execution.id);
  assert.equal(store.require("deliveries", d.id).status, "reviewing");
});

test("each project session snapshots its review model and runs independent reviews on it", (t) => {
  const { domain, store, project, session } = setup(t);
  const initialReview = store.require("settings", "settings").review;
  assert.deepEqual(session.reviewModel, initialReview);

  // Changing Settings later does not change an existing session's review model.
  const other = {
    harness: "claude" as const,
    model: "claude-opus-4-6",
    effort: "medium" as const,
  };
  store.put("settings", {
    ...store.require("settings", "settings"),
    review: other,
  });
  finish(domain, domain.claim()!);
  domain.message(session.id, "local-owner", {
    content: "Review this change independently.",
    attachments: [],
    intent: "review",
    requestId: "review-initial",
  });
  const firstReview = domain.claim()!;
  assert.equal(firstReview.execution.kind, "review");
  assert.equal(firstReview.execution.harness, initialReview.harness);
  assert.equal(firstReview.execution.model, initialReview.model);
  finish(domain, firstReview, {
    review: { passed: true, findings: [], items: [] },
  });

  // Updating the session's reviewModel changes subsequent reviews on that session.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: other,
  });
  domain.requestDelivery(session.id, "local-owner");
  const deliveryReview = domain.claim()!;
  assert.equal(deliveryReview.execution.kind, "review");
  assert.equal(deliveryReview.execution.harness, other.harness);
  assert.equal(deliveryReview.execution.model, other.model);
  assert.equal(deliveryReview.execution.effort, other.effort);

  // A new session can pick an explicit reviewModel; Workspace sessions omit and reject it.
  const explicit = {
    harness: "antigravity" as const,
    model: "gemini-pro-orchestrator-neon",
  };
  const custom = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Check custom review model",
    reviewModel: explicit,
    requestId: "custom-review-session",
  });
  assert.deepEqual(custom.reviewModel, explicit);
  const workspace = domain.workspace("local-owner");
  const wsSession = domain.createSession("local-owner", {
    projectId: workspace.id,
    prompt: "Workspace turn",
    requestId: "ws-no-review",
  });
  assert.equal(wsSession.reviewModel, undefined);
  assert.throws(
    () =>
      domain.createSession("local-owner", {
        projectId: workspace.id,
        prompt: "Workspace turn with reviewModel",
        reviewModel: other,
        requestId: "ws-bad-review",
      }),
    /Workspace sessions do not run independent reviews/,
  );
});

test("review provider chosen before its catalog loads waits within that provider and persists once resolved", (t) => {
  const { domain, store, project, session } = setup(t);
  finish(domain, domain.claim()!);

  // Global Settings review uses Codex; Antigravity has no catalog/model yet.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
    review: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });

  // Queueing a review stays on Antigravity (empty model) and stays queued rather
  // than falling back to Codex or a later Settings review provider.
  domain.message(session.id, "local-owner", {
    content: "Review on Antigravity once ready.",
    attachments: [],
    intent: "review",
    requestId: "review-awaiting-catalog",
  });
  assert.equal(domain.claim(), null);

  store.put("settings", {
    ...store.require("settings", "settings"),
    review: { harness: "claude", model: "claude-opus-4-6", effort: "high" },
  });
  assert.equal(domain.claim(), null);

  // Once Antigravity's catalog arrives, the queued review claims on Antigravity
  // and persists the resolved choice on the session.
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.5.28",
    checkedAt: new Date().toISOString(),
    models: [
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
      {
        id: "gemini-4-flash",
        name: "Gemini 4 Flash",
        efforts: ["low", "medium"],
      },
    ],
  });
  domain.applyCatalogDefaults();
  const claimed = domain.claim()!;
  assert.equal(claimed.execution.kind, "review");
  assert.equal(claimed.execution.harness, "antigravity");
  assert.equal(claimed.execution.model, "gemini-4-neon");
  assert.equal(claimed.execution.effort, "high");
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
  });
  finish(domain, claimed, {
    review: { passed: true, findings: [], items: [] },
  });

  // Later Settings changes to Antigravity or global review do not move this session.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
    review: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  domain.message(session.id, "local-owner", {
    content: "Second review keeps resolved model.",
    attachments: [],
    intent: "review",
    requestId: "review-persisted",
  });
  const second = domain.claim()!;
  assert.equal(second.execution.harness, "antigravity");
  assert.equal(second.execution.model, "gemini-4-neon");
  finish(domain, second, {
    review: { passed: true, findings: [], items: [] },
  });

  // Enqueueing when the provider already has a default resolves and persists immediately.
  const ready = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Check enqueue resolution",
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
    requestId: "enqueue-resolve-session",
  });
  finish(domain, domain.claim()!);
  domain.message(ready.id, "local-owner", {
    content: "Review with already-loaded provider default.",
    attachments: [],
    intent: "review",
    requestId: "review-enqueue-resolve",
  });
  assert.deepEqual(store.require("sessions", ready.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-flash",
    effort: "medium",
  });
  const third = domain.claim()!;
  assert.equal(third.execution.harness, "antigravity");
  assert.equal(third.execution.model, "gemini-4-flash");
  finish(domain, third, {
    review: { passed: true, findings: [], items: [] },
  });

  // Rate-limited review requeued after switching to an unloaded provider also waits
  // within that provider instead of re-running on the old or Settings provider.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      claude: { harness: "claude", model: "", effort: "high" },
    },
  });
  store.put("sessions", {
    ...store.require("sessions", ready.id),
    reviewModel: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  domain.message(ready.id, "local-owner", {
    content: "Review that hits a limit.",
    attachments: [],
    intent: "review",
    requestId: "review-rate-limit",
  });
  const limited = domain.claim()!;
  finish(domain, limited, {
    status: "paused",
    retryAt: new Date(Date.now() - 1000).toISOString(),
  });
  store.put("sessions", {
    ...store.require("sessions", ready.id),
    reviewModel: { harness: "claude", model: "", effort: "high" },
  });
  assert.equal(domain.claim(), null);
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      claude: { harness: "claude", model: "claude-opus-4-6", effort: "high" },
    },
  });
  const resumed = domain.claim()!;
  assert.equal(resumed.execution.harness, "claude");
  assert.equal(resumed.execution.model, "claude-opus-4-6");
  assert.deepEqual(store.require("sessions", ready.id).reviewModel, {
    harness: "claude",
    model: "claude-opus-4-6",
    effort: "high",
  });
});

test("draft PR, retry, and resume preserve resolved reviewModel, keep coding resume on base behavior, and avoid stale claim overwrite", (t) => {
  const { domain, store, project, session } = setup(t);
  finish(domain, domain.claim()!);

  // Configure Antigravity with a loaded default and Codex with an explicit model.
  store.put("harnesses", {
    ...entity("antigravity"),
    harness: "antigravity",
    version: "1.5.28",
    checkedAt: new Date().toISOString(),
    models: [
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
      },
      {
        id: "gemini-4-flash",
        name: "Gemini 4 Flash",
        efforts: ["low", "medium"],
      },
    ],
  });
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    },
  });

  // F1 (requestDelivery): draft PR with provider-only reviewModel preserves the resolved
  // model across touch(s) at the end of requestDelivery.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  const d = domain.requestDelivery(session.id, "local-owner");
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
  });
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
  });
  spendAutomaticRetry(store, d.id);
  const firstDeliveryReview = domain.claim()!;
  assert.equal(firstDeliveryReview.execution.harness, "antigravity");
  assert.equal(firstDeliveryReview.execution.model, "gemini-4-neon");
  // Fail the review so the delivery becomes blocked for retryDeliveryReview, then test F1 on retry.
  finish(domain, firstDeliveryReview, { status: "failed", error: "Crashed" });
  assert.equal(store.require("deliveries", d.id).status, "blocked");

  // F1 (retryDeliveryReview): retrying the blocked draft PR with a provider-only reviewModel
  // persists the resolved model on the session without touch(s) overwriting it.
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  domain.retryDeliveryReview(session.id, "local-owner", "retry-preserve");
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-flash",
    effort: "medium",
  });
  const retriedReview = domain.claim()!;
  assert.equal(retriedReview.execution.model, "gemini-4-flash");
  finish(domain, retriedReview, {
    review: { passed: true, findings: [], items: [] },
    pr: { number: 42, url: "https://github.com/org/repo/pull/42" },
  });

  // F1 (resumeLimited, resume, releaseControl): rate-limited review switched to a
  // provider-only reviewModel preserves the resolved choice across session status updates.
  const past = new Date(Date.now() - 1000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const checkResumePersistence = (
    name: string,
    expectedModel: string,
    trigger: (s: ReturnType<typeof domain.createSession>) => void,
  ) => {
    const s = domain.createSession("local-owner", {
      projectId: project.id,
      prompt: `Check ${name}`,
      reviewModel: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
      requestId: `session-${name}`,
    });
    finish(domain, domain.claim()!);
    domain.message(s.id, "local-owner", {
      content: "Review before limit.",
      attachments: [],
      intent: "review",
      requestId: `rev-${name}`,
    });
    const job = domain.claim()!;
    finish(domain, job, {
      status: "paused",
      retryAt: name === "resumeLimited" ? past : future,
    });
    store.put("settings", {
      ...store.require("settings", "settings"),
      providers: {
        ...store.require("settings", "settings").providers,
        antigravity: {
          harness: "antigravity",
          model: expectedModel,
          effort: "medium",
        },
      },
    });
    store.put("sessions", {
      ...store.require("sessions", s.id),
      reviewModel: { harness: "antigravity", model: "", effort: "high" },
    });
    trigger(s);
    assert.deepEqual(
      store.require("sessions", s.id).reviewModel,
      {
        harness: "antigravity",
        model: expectedModel,
        effort: "medium",
      },
      name,
    );
    finish(domain, domain.claim()!, {
      review: { passed: true, findings: [], items: [] },
    });
  };
  checkResumePersistence("resumeLimited", "gemini-4-neon", () => {
    domain.resumeLimited();
  });
  checkResumePersistence("resume", "gemini-4-flash", (s) => {
    domain.resume(s.id, "local-owner");
  });
  checkResumePersistence("releaseControl", "gemini-4-neon", (s) => {
    domain.interrupt(s.id, "local-owner", true);
    store.put("executions", {
      ...store.all("executions", { sessionId: s.id }).at(-1)!,
      retryAt: past,
    });
    domain.releaseControl(s.id, "local-owner");
  });

  // F5: A rate-limited coding turn paused on Codex stays on Codex when session.model
  // switches to a provider whose model ID is still empty, rather than getting stuck queued.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      claude: { harness: "claude", model: "", effort: "high" },
    },
  });
  const coding = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Coding turn hits limit",
    model: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
    requestId: "coding-rate-limit",
  });
  const limitedCoding = domain.claim()!;
  finish(domain, limitedCoding, { status: "paused", retryAt: past });
  store.put("sessions", {
    ...store.require("sessions", coding.id),
    model: { harness: "claude", model: "", effort: "high" },
  });
  const resumedCoding = domain.claim()!;
  assert.equal(resumedCoding.execution.id, limitedCoding.execution.id);
  assert.equal(resumedCoding.execution.harness, "codex");
  assert.equal(resumedCoding.execution.model, "gpt-6.2-sol");
  finish(domain, resumedCoding);

  // F6: Claiming an older queued review with a concrete model ID never overwrites
  // a newer provider-only reviewModel selection for the same provider.
  const newer = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Hold queue while selecting provider",
    reviewModel: {
      harness: "antigravity",
      model: "gemini-4-neon",
      effort: "high",
    },
    requestId: "f6-session",
  });
  // Take manual control so the queued review waits behind handoff while reviewModel updates.
  const activeTurn = domain.claim()!;
  domain.message(newer.id, "local-owner", {
    content: "Older review queued on Neon.",
    attachments: [],
    intent: "review",
    requestId: "f6-older-review",
  });
  finish(domain, activeTurn);
  domain.interrupt(newer.id, "local-owner", true);
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
  });
  store.put("sessions", {
    ...store.require("sessions", newer.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  domain.releaseControl(newer.id, "local-owner");
  const olderClaimed = domain.claim()!;
  assert.equal(olderClaimed.execution.model, "gemini-4-neon");
  assert.deepEqual(store.require("sessions", newer.id).reviewModel, {
    harness: "antigravity",
    model: "",
    effort: "high",
  });
  finish(domain, olderClaimed, {
    review: { passed: true, findings: [], items: [] },
  });
  domain.message(newer.id, "local-owner", {
    content: "Newer review resolves owner's provider-only choice.",
    attachments: [],
    intent: "review",
    requestId: "f6-newer-review",
  });
  const newerClaimed = domain.claim()!;
  assert.equal(newerClaimed.execution.model, "gemini-4-flash");
  assert.deepEqual(store.require("sessions", newer.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-flash",
    effort: "medium",
  });
  finish(domain, newerClaimed, {
    review: { passed: true, findings: [], items: [] },
  });
});

test("queued empty-model reviews resolve from current session reviewModel without shifting on Settings changes or blocking behind unavailable providers", (t) => {
  const { domain, store, project, session } = setup(t);
  finish(domain, domain.claim()!);

  // Case A: Two reviews queued before the catalog arrives resolve consistently to the
  // session's persisted model even if Settings changes before the second review claims.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
    review: { harness: "codex", model: "gpt-6.2-sol", effort: "high" },
  });
  store.put("sessions", {
    ...store.require("sessions", session.id),
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
  });
  domain.message(session.id, "local-owner", {
    content: "First review queued before catalog.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-a-1",
  });
  domain.message(session.id, "local-owner", {
    content: "Second review queued before catalog.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-a-2",
  });
  assert.equal(domain.claim(), null);

  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
      },
    },
  });
  const firstClaim = domain.claim()!;
  assert.equal(firstClaim.execution.harness, "antigravity");
  assert.equal(firstClaim.execution.model, "gemini-4-neon");
  // No catalog confirms the effort yet, so only the session keeps it.
  assert.equal(firstClaim.execution.effort, undefined);
  assert.deepEqual(store.require("sessions", session.id).reviewModel, {
    harness: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
  });
  finish(domain, firstClaim, {
    review: { passed: true, findings: [], items: [] },
  });

  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: {
        harness: "antigravity",
        model: "gemini-4-flash",
        effort: "medium",
      },
    },
  });
  const secondClaim = domain.claim()!;
  assert.equal(secondClaim.execution.harness, "antigravity");
  assert.equal(secondClaim.execution.model, "gemini-4-neon");
  assert.equal(secondClaim.execution.effort, undefined);
  finish(domain, secondClaim, {
    review: { passed: true, findings: [], items: [] },
  });

  // Case B: An unavailable provider with an empty model ID stops holding the queue once
  // the owner updates session.reviewModel to a working provider/model.
  store.put("settings", {
    ...store.require("settings", "settings"),
    providers: {
      ...store.require("settings", "settings").providers,
      antigravity: { harness: "antigravity", model: "", effort: "high" },
    },
  });
  const blocked = domain.createSession("local-owner", {
    projectId: project.id,
    prompt: "Switch away from unavailable review provider",
    reviewModel: { harness: "antigravity", model: "", effort: "high" },
    requestId: "f7-case-b-session",
  });
  finish(domain, domain.claim()!);
  domain.message(blocked.id, "local-owner", {
    content: "First review queued on unavailable provider.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-b-1",
  });
  assert.equal(domain.claim(), null);

  const chosen = {
    harness: "codex" as const,
    model: "gpt-6.2-sol",
    effort: "high" as const,
  };
  store.put("sessions", {
    ...store.require("sessions", blocked.id),
    reviewModel: chosen,
  });
  domain.message(blocked.id, "local-owner", {
    content: "Second review queued after selecting Codex.",
    attachments: [],
    intent: "review",
    requestId: "f7-case-b-2",
  });
  const unblockedFirst = domain.claim()!;
  assert.equal(unblockedFirst.execution.harness, "codex");
  assert.equal(unblockedFirst.execution.model, "gpt-6.2-sol");
  assert.equal(unblockedFirst.execution.effort, "high");
  finish(domain, unblockedFirst, {
    review: { passed: true, findings: [], items: [] },
  });
  const unblockedSecond = domain.claim()!;
  assert.equal(unblockedSecond.execution.harness, "codex");
  assert.equal(unblockedSecond.execution.model, "gpt-6.2-sol");
  assert.equal(unblockedSecond.execution.effort, "high");
  finish(domain, unblockedSecond, {
    review: { passed: true, findings: [], items: [] },
  });
});

/** Settings that balance, and a way to report how much a provider has used. */
function balancing(t: Parameters<typeof setup>[0]) {
  const f = setup(t);
  finish(f.domain, f.domain.claim()!);
  f.store.put("settings", {
    ...f.store.require("settings", "settings"),
    balanceProviders: true,
  });
  const report = (
    provider: "codex" | "claude" | "antigravity",
    usedPercent: number,
    error?: string,
  ) =>
    f.store.put("quotas", {
      ...entity(provider),
      provider,
      buckets: [
        { id: provider, windows: [{ usedPercent, windowMinutes: 10080 }] },
      ],
      checkedAt: new Date().toISOString(),
      error,
    });
  let n = 0;
  const start = (chosen?: ReturnType<typeof model>) =>
    f.domain.createSession("local-owner", {
      projectId: f.project.id,
      prompt: "Explore",
      requestId: `balanced-${n++}`,
      model: chosen,
    }).model.harness;
  const picked = () => f.domain.defaultModel("local-owner").harness;
  return { ...f, report, start, picked };
}

test("a balanced default follows the most quota left and falls back to the chosen provider", (t) => {
  const f = balancing(t);
  assert.equal(f.picked(), "codex", "no quota reported");
  f.report("codex", 60);
  f.report("claude", 20);
  assert.equal(f.picked(), "claude");
  assert.equal(f.start(model("codex")), "codex", "an explicit model is kept");
  f.report("claude", 100);
  assert.equal(f.picked(), "codex");
  f.store.put("settings", {
    ...f.store.require("settings", "settings"),
    balanceProviders: false,
    defaultProvider: "claude",
  });
  assert.equal(f.picked(), "claude", "a fixed default ignores quotas");
});

test("sessions started together spread out by the quota left", (t) => {
  const f = balancing(t);
  f.report("codex", 40);
  f.report("claude", 10);
  f.report("antigravity", 70);
  const started = Array.from({ length: 6 }, () => f.start());
  const count = (id: string) => started.filter((h) => h === id).length;
  assert.deepEqual(
    [count("claude"), count("codex"), count("antigravity")],
    [3, 2, 1],
  );
});

test("a balanced default skips providers that are signed out or whose login fails", (t) => {
  const f = balancing(t);
  f.report("codex", 60);
  f.report("claude", 0);
  const signedIn = (claude: boolean) =>
    f.domain.reportWorker({
      status: "ready",
      subscriptions: { codex: true, claude, antigravity: false },
    });
  signedIn(false);
  assert.equal(f.picked(), "codex");
  signedIn(true);
  assert.equal(f.picked(), "claude");
  // A run can renew an expired login, so the quota error alone is no reason.
  f.report("claude", 0, "Claude access token has expired");
  assert.equal(f.picked(), "claude");
  f.start(model("claude"));
  finish(f.domain, f.domain.claim()!, {
    status: "failed",
    error: "Authentication failed",
  });
  assert.equal(f.picked(), "codex");
  // Signing in again lets the quota be read before any run succeeds.
  f.report("claude", 0);
  assert.equal(f.picked(), "claude");
});

test("while balancing, a session keeps the reviewer its first review picks, or its own", (t) => {
  const f = balancing(t);
  const review = { ...model("codex"), model: "codex-reviewer" };
  f.store.put("settings", {
    ...f.store.require("settings", "settings"),
    review,
  });
  const start = (requestId: string, reviewModel?: typeof review) =>
    f.domain.createSession("local-owner", {
      projectId: f.project.id,
      prompt: "Explore",
      requestId,
      model: model("antigravity"),
      reviewModel,
    });
  const own = start("own-review", review);
  finish(f.domain, f.domain.claim()!);
  const session = start("balanced-review");
  finish(f.domain, f.domain.claim()!);
  assert.equal(session.reviewModel, undefined);
  let n = 0;
  const reviewed = (id: string) => {
    f.domain.message(id, "local-owner", {
      content: "Review this change independently.",
      attachments: [],
      intent: "review",
      requestId: `balanced-review-${n++}`,
    });
    const job = f.domain.claim()!;
    assert.equal(job.execution.kind, "review");
    finish(f.domain, job, {
      review: { passed: true, findings: [], items: [] },
    });
    return job.execution.model;
  };
  f.report("codex", 90);
  f.report("claude", 10);
  assert.equal(reviewed(session.id), model("claude").model);
  assert.equal(reviewed(own.id), review.model, "its own model is kept");
  // Later rounds keep that reviewer whatever the quotas say; another session
  // picks by them, with the review model on the provider chosen for reviews.
  f.report("claude", 95);
  assert.equal(reviewed(session.id), model("claude").model);
  assert.deepEqual(
    f.store.require("sessions", session.id).reviewModel,
    model("claude"),
  );
  const next = start("next-review");
  finish(f.domain, f.domain.claim()!);
  assert.equal(reviewed(next.id), review.model);
  f.store.put("settings", {
    ...f.store.require("settings", "settings"),
    balanceProviders: false,
  });
  assert.equal(reviewed(session.id), model("claude").model);
});
