import { harnessIds, harnessInfo, perHarness } from "../../shared/harnesses.ts";
import { supportedModel } from "../../shared/models.ts";
import { balancedModel } from "../../shared/quotas.ts";
import type { Execution, Model, Session } from "../../shared/types.ts";
import { entity, type Store } from "../store.ts";
import type { WorkerStatus } from "./worker-status.ts";

export function createModels(
  store: Store,
  worker: Pick<WorkerStatus, "workerStatus">,
) {
  function seedSettings() {
    if (!store.get("settings", "settings"))
      store.put("settings", {
        ...entity("settings"),
        providers: perHarness((harness) => ({
          harness,
          model: process.env[harnessInfo[harness].modelEnv] || "",
          effort: "high" as const,
        })),
        automation: {
          harness: "codex",
          model: process.env.CODEX_MODEL || "",
          effort: "high",
        },
        review: {
          harness: "codex",
          model: process.env.CODEX_MODEL || "",
          effort: "high",
        },
        defaultProvider: "codex",
        capacity: 2,
      });
  }

  /** The selection with an effort its model accepts, as last reported. */
  function supported(model: Model): Model {
    const catalog = store.get("harnesses", model.harness);
    return catalog ? supportedModel(model, [catalog]) : model;
  }

  // Turns requested before any model was configured follow the Settings default.
  // A saved selection or older execution may still carry an effort its model
  // does not accept, which the harness would refuse.
  function resolveModel(model: Model, kind?: Execution["kind"]): Model {
    let chosen = model;
    if (!chosen.model.trim()) {
      const settings = store.require("settings", "settings");
      const fallback =
        kind === "review" && settings.review.harness === model.harness
          ? settings.review
          : settings.providers[model.harness];
      if (fallback.model.trim()) chosen = fallback;
    }
    return supported(chosen);
  }

  /** What a run passes its harness for a resolved selection. The worker can
   * claim before it has reported a catalog, and a catalog may not list a saved
   * model; the saved selection keeps its effort until one does. */
  function runModel(resolved: Model): Model {
    const { harness, model } = resolved;
    const listed = store
      .get("harnesses", harness)
      ?.models.some((m) => m.id === model);
    return listed || !harnessInfo[harness].strictEffort
      ? resolved
      : { harness, model };
  }

  // Unset models default to the worker-reported catalog so agents can run
  // before the owner visits Settings. Explicit models are never replaced; an
  // effort their model does not accept is, wherever the selection is saved.
  function applyCatalogDefaults() {
    store.transaction(() => {
      fillSettings();
      for (const s of store.all("sessions")) {
        const model = supported(s.model);
        const reviewModel = s.reviewModel && supported(s.reviewModel);
        if (model === s.model && reviewModel === s.reviewModel) continue;
        store.put("sessions", {
          ...s,
          model,
          ...(reviewModel && { reviewModel }),
        });
        store.event("session.updated", { id: s.id }, s.projectId, s.id);
      }
      for (const a of store.all("automations")) {
        const saved = a.action.model;
        const model = saved && supported(saved);
        if (model === saved) continue;
        store.put("automations", { ...a, action: { ...a.action, model } });
        store.event("automation.updated", { id: a.id }, a.projectId);
      }
    });
  }

  function fillSettings() {
    const settings = store.require("settings", "settings");
    const fill = (role: Model): Model => {
      if (role.model.trim()) return supported(role);
      const models = store.get("harnesses", role.harness)?.models || [];
      const choice =
        models.find((m) => m.id === harnessInfo[role.harness].preferredModel) ||
        models[0];
      if (!choice) return role;
      return supported({ ...role, model: choice.id });
    };
    const next = {
      ...settings,
      providers: perHarness((id) => fill(settings.providers[id])),
      review: fill(settings.review),
      automation: fill(settings.automation),
    };
    if (JSON.stringify(next) !== JSON.stringify(settings))
      store.put("settings", next);
  }

  /** Providers whose login an agent run found refused, with no success since. */
  function failingLogins(owner: string): string[] {
    return store.providersFailingSince(owner, [
      "%authenticat%",
      "%unauthoriz%",
      "%expired%token%",
      "%refresh%token%",
    ]);
  }

  /** The one of these models to start work on now so usage stays balanced;
   * the first where quotas don't tell. */
  function balanced(owner: string, models: Model[]): Model {
    const quotas = store.list("quotas");
    const signedIn = worker.workerStatus().subscriptions;
    // Work sent to a broken login fails without using quota, so it would
    // attract all of it. A quota error alone is no proof: a run may renew an
    // expired login. Once signed in again, the quota reads without an error.
    const unread = quotas.filter((q) => q.error).map((q) => q.provider);
    const failing = unread.length ? failingLogins(owner) : [];
    const usable = models
      .filter((m) => m.model.trim() && signedIn?.[m.harness] !== false)
      .filter(
        (m) => !(unread.includes(m.harness) && failing.includes(m.harness)),
      );
    const runs = (["queued", "running"] as const).flatMap((status) =>
      store.all("executions", { status }),
    );
    return balancedModel(usable, quotas, runs) ?? models[0];
  }

  /** `chosen`, or while balancing, it or another provider's default model. */
  function chosenOrBalanced(owner: string, chosen: Model): Model {
    const { balanceProviders, providers } = store.require(
      "settings",
      "settings",
    );
    if (!balanceProviders) return chosen;
    const others = harnessIds.filter((id) => id !== chosen.harness);
    return balanced(owner, [chosen, ...others.map((id) => providers[id])]);
  }

  /** The model new sessions start with. */
  function defaultModel(owner: string): Model {
    const settings = store.require("settings", "settings");
    return chosenOrBalanced(
      owner,
      settings.providers[settings.defaultProvider],
    );
  }

  /** The model a first review runs on in a session without one of its own. */
  function defaultReviewModel(owner: string): Model {
    return chosenOrBalanced(
      owner,
      store.require("settings", "settings").review,
    );
  }

  /** The review model a new session keeps. While balancing, only one chosen
   * for it: otherwise its first review picks one, by the quotas then. */
  function sessionReviewModel(chosen?: Model): Model | undefined {
    const settings = store.require("settings", "settings");
    const kept =
      chosen ?? (settings.balanceProviders ? undefined : settings.review);
    return kept && supported(kept);
  }

  function reviewModel(s: Session): Model {
    return s.reviewModel ?? defaultReviewModel(s.ownerId);
  }

  // The first review of a session without a review model of its own settles
  // it, so its later rounds keep one reviewer. So does the first after a
  // provider chosen before its catalog loaded resolves to a real model: later
  // Settings edits cannot silently move it.
  function persistResolvedReviewModel(s: Session, resolved: Model): Session {
    if (
      !resolved.model.trim() ||
      (s.reviewModel &&
        (s.reviewModel.model.trim() ||
          s.reviewModel.harness !== resolved.harness))
    )
      return s;
    const updated = store.put("sessions", {
      ...s,
      reviewModel: resolved,
    });
    store.event("session.updated", { id: s.id }, s.projectId, s.id);
    return updated;
  }

  function defaultAutomationModel(): Model {
    return store.require("settings", "settings").automation;
  }

  return {
    seedSettings,
    supported,
    resolveModel,
    runModel,
    applyCatalogDefaults,
    failingLogins,
    defaultModel,
    defaultReviewModel,
    sessionReviewModel,
    reviewModel,
    persistResolvedReviewModel,
    defaultAutomationModel,
  };
}

export type Models = ReturnType<typeof createModels>;
