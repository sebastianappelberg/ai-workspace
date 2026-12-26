import { harnessInfo, perHarness } from "../../shared/harnesses.ts";
import { supportedModel } from "../../shared/models.ts";
import type { Execution, Model, Session } from "../../shared/types.ts";
import { entity, type Store } from "../store.ts";

export function createModels(store: Store) {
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

  function defaultModel(): Model {
    const settings = store.require("settings", "settings");
    return settings.providers[settings.defaultProvider];
  }

  function defaultReviewModel(): Model {
    return store.require("settings", "settings").review;
  }

  function reviewModel(s: Session): Model {
    return s.reviewModel ?? defaultReviewModel();
  }

  // Once a review provider chosen before its catalog loaded resolves to a real
  // model, persist that choice on the session so later Settings edits cannot
  // silently move it.
  function persistResolvedReviewModel(s: Session, resolved: Model): Session {
    if (
      !s.reviewModel ||
      s.reviewModel.model.trim() ||
      s.reviewModel.harness !== resolved.harness ||
      !resolved.model.trim()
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
    defaultModel,
    defaultReviewModel,
    reviewModel,
    persistResolvedReviewModel,
    defaultAutomationModel,
  };
}

export type Models = ReturnType<typeof createModels>;
