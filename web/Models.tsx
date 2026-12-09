import { ChevronDown } from "lucide-react";
import type { Model, Settings, HarnessCatalog } from "../shared/types.ts";
import { harnessIds, harnessInfo } from "../shared/harnesses.ts";
import { modelDisplayName } from "../shared/models.ts";
import { Icon, Select } from "./ui.tsx";

export interface AutomationModelOptions {
  catalogs: HarnessCatalog[];
  defaults: Settings["providers"];
  automation: Model;
}

export function modelLabel(model: Model, catalogs: HarnessCatalog[]) {
  const catalogModel = catalogs
    .find((c) => c.harness === model.harness)
    ?.models.find((m) => m.id === model.model);
  const name =
    catalogModel?.name ||
    modelDisplayName(model.model) ||
    "Awaiting model catalog";
  const effort =
    catalogModel && !catalogModel.efforts.length ? undefined : model.effort;
  return effort
    ? `${harnessInfo[model.harness].name} · ${name} · ${effort}`
    : `${harnessInfo[model.harness].name} · ${name}`;
}

/** The model new work starts with; opens its fields to change it. */
export function ModelSummary({
  model,
  catalogs,
  open,
  onToggle,
}: {
  model: Model;
  catalogs: HarnessCatalog[];
  open: boolean;
  onToggle: () => void;
}) {
  const catalogModel = catalogs
    .find((c) => c.harness === model.harness)
    ?.models.find((m) => m.id === model.model);
  const modelName = catalogModel?.name || modelDisplayName(model.model);
  const harness = harnessInfo[model.harness].name;
  const effort =
    catalogModel && !catalogModel.efforts.length ? undefined : model.effort;
  return (
    <button
      type="button"
      className="model-summary"
      aria-expanded={open}
      aria-label={`Model settings: ${harness} ${modelName}${effort ? ` ${effort}` : ""}`}
      onClick={onToggle}
    >
      {harness} · {modelName}
      {effort ? ` · ${effort}` : ""}
      <Icon icon={ChevronDown} />
    </button>
  );
}
export function ModelFields({
  value,
  onChange,
  catalogs = [],
  fixedProvider = false,
  disabled = false,
  defaults,
}: {
  value: Model;
  onChange: (m: Model) => void;
  catalogs?: HarnessCatalog[];
  fixedProvider?: boolean;
  disabled?: boolean;
  /** Configured defaults to use when the provider changes. */
  defaults?: Settings["providers"];
}) {
  const models =
    catalogs.find((c) => c.harness === value.harness)?.models || [];
  const selectedModel = models.find((m) => m.id === value.model);
  const noEffort = selectedModel !== undefined && !selectedModel.efforts.length;
  const supportedEfforts = selectedModel?.efforts.length
    ? selectedModel.efforts
    : value.effort
      ? [value.effort]
      : [];
  function choose(harness: Model["harness"], model: string) {
    const selected = catalogs
      .find((c) => c.harness === harness)
      ?.models.find((m) => m.id === model);
    const available = selected?.efforts || [];
    if (selected && !available.length) {
      onChange({ harness, model });
      return;
    }
    const effort =
      value.effort && available.includes(value.effort)
        ? value.effort
        : available.includes("high")
          ? "high"
          : available[0] || value.effort;
    onChange(effort ? { harness, model, effort } : { harness, model });
  }
  return (
    <div className="model-fields">
      <label>
        Provider
        <Select
          value={value.harness}
          disabled={fixedProvider || disabled}
          onChange={(e) => {
            const harness = e.target.value as Model["harness"];
            if (defaults?.[harness].model) {
              const saved = defaults[harness];
              const selected = catalogs
                .find((c) => c.harness === harness)
                ?.models.find((m) => m.id === saved.model);
              return onChange(
                selected && !selected.efforts.length
                  ? { harness: saved.harness, model: saved.model }
                  : saved,
              );
            }
            const alternatives =
              catalogs.find((c) => c.harness === harness)?.models || [];
            choose(harness, alternatives[0]?.id || "");
          }}
        >
          {harnessIds.map((id) => (
            <option key={id} value={id}>
              {harnessInfo[id].name}
            </option>
          ))}
        </Select>
      </label>
      <label>
        Model
        <Select
          value={value.model}
          title={
            value.harness === "claude"
              ? "Each model follows Claude updates to its newest version."
              : undefined
          }
          disabled={!models.length || disabled}
          required
          onChange={(e) => choose(value.harness, e.target.value)}
        >
          {!selectedModel && (
            <option value={value.model} disabled>
              {value.model
                ? `${value.model} (saved selection)`
                : "Select a model"}
            </option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </Select>
      </label>
      {!models.length && (
        <p className="hint">
          Model choices will appear when the agent worker reports available
          models.
        </p>
      )}
      {!noEffort && (
        <label>
          Effort
          <Select
            value={value.effort ?? ""}
            disabled={disabled || !supportedEfforts.length}
            onChange={(e) =>
              onChange({ ...value, effort: e.target.value as Model["effort"] })
            }
          >
            {value.effort && !supportedEfforts.includes(value.effort) && (
              <option value={value.effort} disabled>
                {value.effort} (saved selection)
              </option>
            )}
            {supportedEfforts.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </Select>
        </label>
      )}
    </div>
  );
}
