import { harnessInfo, perHarness } from "../../shared/harnesses.ts";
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

  // Turns requested before any model was configured follow the Settings default.
  // Models whose catalog lists no effort levels run without an effort flag,
  // even when a saved selection or older execution still carries one.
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
    const entry = store
      .get("harnesses", chosen.harness)
      ?.models.find((m) => m.id === chosen.model);
    if (!entry) return chosen;
    if (!entry.efforts.length)
      return { harness: chosen.harness, model: chosen.model };
    if (!chosen.effort)
      return {
        harness: chosen.harness,
        model: chosen.model,
        effort: entry.efforts.includes("high") ? "high" : entry.efforts[0],
      };
    return chosen;
  }

  // Unset models default to the worker-reported catalog so agents can run
  // before the owner visits Settings. Explicit choices are never replaced.
  function applyCatalogDefaults() {
    const settings = store.require("settings", "settings");
    const fill = (role: Model): Model => {
      if (role.model.trim()) return role;
      const models = store.get("harnesses", role.harness)?.models || [];
      const choice =
        models.find((m) => m.id === harnessInfo[role.harness].preferredModel) ||
        models[0];
      if (!choice) return role;
      const effort = choice.efforts.length
        ? role.effort && choice.efforts.includes(role.effort)
          ? role.effort
          : choice.efforts[0]
        : undefined;
      return {
        harness: role.harness,
        model: choice.id,
        ...(effort && { effort }),
      };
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
    resolveModel,
    applyCatalogDefaults,
    defaultModel,
    defaultReviewModel,
    reviewModel,
    persistResolvedReviewModel,
    defaultAutomationModel,
  };
}

export type Models = ReturnType<typeof createModels>;
