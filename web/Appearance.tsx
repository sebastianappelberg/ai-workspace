import { useEffect, useState } from "react";
import type { Artifact } from "../shared/types.ts";
import {
  contrastWarning,
  exportTheme,
  isHexColor,
  mergeTheme,
  parseTheme,
  resolvePalette,
  themeColors,
  themeFormat,
  themeGroups,
  themeMime,
  type Scheme,
  type StoredTheme,
  type ThemeColorName,
  type ThemeMode,
} from "../shared/theme.ts";
import { saveTheme, useTheme } from "./theme.ts";

const modes: { mode: ThemeMode; label: string }[] = [
  { mode: "light", label: "Light" },
  { mode: "dark", label: "Dark" },
  { mode: "system", label: "System" },
];
const label = (name: string) =>
  themeColors.find((c) => c.name === name)?.label || name;
const customized = (stored: StoredTheme) =>
  Object.keys(stored.light).length + Object.keys(stored.dark).length;

function ColorField({
  name,
  scheme,
  stored,
}: {
  name: ThemeColorName;
  scheme: Scheme;
  stored: StoredTheme;
}) {
  const palette = resolvePalette(stored, scheme),
    value = palette[name],
    [draft, setDraft] = useState(value),
    warning = contrastWarning(palette, name),
    title = `${label(name)} (${scheme})`;
  useEffect(() => setDraft(value), [value]);
  const commit = (color: string) =>
    saveTheme({
      ...stored,
      [scheme]: { ...stored[scheme], [name]: color },
    });
  return (
    <td className="color-field">
      <span>
        <input
          type="color"
          aria-label={`${title} picker`}
          value={value.slice(0, 7)}
          onChange={(e) => commit(e.target.value + value.slice(7))}
        />
        <input
          className="code-input"
          aria-label={title}
          aria-invalid={!isHexColor(draft)}
          spellCheck={false}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (isHexColor(e.target.value)) commit(e.target.value);
          }}
          onBlur={() => setDraft(value)}
        />
      </span>
      {warning && (
        <small className="contrast-warning">
          {warning.ratio.toFixed(1)}:1 on {label(warning.on).toLowerCase()}
        </small>
      )}
    </td>
  );
}

/** Settings → Appearance: one palette for the whole workspace, saved in this browser. */
export function AppearanceSettings() {
  const stored = useTheme(),
    [json, setJson] = useState<string>(),
    [jsonStatus, setJsonStatus] = useState<{ text: string; error?: boolean }>(),
    current = JSON.stringify(exportTheme(stored), null, 2),
    changed = customized(stored);
  return (
    <section
      className="settings-section appearance-settings"
      // Colors save on change; Enter must not submit the surrounding settings form.
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.target instanceof HTMLInputElement)
          e.preventDefault();
      }}
    >
      <h3>Appearance</h3>
      <p className="hint">
        Applies to the whole workspace in this browser and saves immediately.
      </p>
      <div className="segmented" role="group" aria-label="Color mode">
        {modes.map(({ mode, label }) => (
          <button
            key={mode}
            type="button"
            aria-pressed={stored.mode === mode}
            onClick={() => saveTheme({ ...stored, mode })}
          >
            {label}
          </button>
        ))}
      </div>
      <details className="palette-editor">
        <summary>
          Customize colors{changed ? ` · ${changed} changed` : ""}
        </summary>
        <table>
          <thead>
            <tr>
              <th>Color</th>
              <th>Light</th>
              <th>Dark</th>
            </tr>
          </thead>
          {themeGroups.map((group) => (
            <tbody key={group}>
              <tr>
                <th colSpan={3} scope="rowgroup">
                  {group}
                </th>
              </tr>
              {themeColors
                .filter((c) => c.group === group)
                .map((c) => (
                  <tr key={c.name}>
                    <td>
                      {c.label}
                      <small>--{c.name}</small>
                    </td>
                    <ColorField name={c.name} scheme="light" stored={stored} />
                    <ColorField name={c.name} scheme="dark" stored={stored} />
                  </tr>
                ))}
            </tbody>
          ))}
        </table>
        <label>
          Theme JSON
          <textarea
            className="code-input"
            rows={8}
            spellCheck={false}
            value={json ?? current}
            onChange={(e) => {
              setJson(e.target.value);
              setJsonStatus(undefined);
            }}
          />
        </label>
        <p className="hint">
          Ask an agent in any session to adjust this JSON, then paste it here or
          apply the theme artifact it publishes. Colors it leaves out keep their
          current value.
        </p>
        {jsonStatus && (
          <p
            role={jsonStatus.error ? "alert" : "status"}
            className={jsonStatus.error ? "error-text" : "hint"}
          >
            {jsonStatus.text}
          </p>
        )}
        <div className="inline">
          <button
            type="button"
            disabled={json === undefined || json === current}
            onClick={() => {
              const { theme, errors } = parseTheme(json);
              if (!theme || errors.length) {
                setJsonStatus({ text: errors.join(". "), error: true });
                return;
              }
              saveTheme(mergeTheme(stored, theme));
              setJson(undefined);
              setJsonStatus({ text: "Theme applied." });
            }}
          >
            Apply JSON
          </button>
          <button
            type="button"
            onClick={() =>
              void navigator.clipboard
                ?.writeText(current)
                .then(() => setJsonStatus({ text: "Copied theme JSON." }))
                .catch(() =>
                  setJsonStatus({
                    text: "Copy is unavailable here; select the JSON instead.",
                    error: true,
                  }),
                )
            }
          >
            Copy JSON
          </button>
          <button
            type="button"
            disabled={!changed}
            onClick={() => {
              saveTheme({ mode: stored.mode, light: {}, dark: {} });
              setJson(undefined);
              setJsonStatus({ text: "Colors reset to the default." });
            }}
          >
            Reset colors
          </button>
        </div>
      </details>
    </section>
  );
}

/** Theme JSON from an agent: published with the theme mime or as JSON in the theme format. */
export const isThemeArtifact = (a: Artifact) =>
  a.mime === themeMime ||
  (a.mime.includes("json") && a.content.includes(themeFormat));

export function ThemeArtifact({ content }: { content: string }) {
  const stored = useTheme(),
    { theme, errors } = parseTheme(content),
    [previous, setPrevious] = useState<StoredTheme>();
  if (!theme) return <p className="error-text">{errors.join(". ")}</p>;
  const colors = (["light", "dark"] as const).flatMap((scheme) =>
    Object.entries(theme[scheme]).map(([name, color]) => ({
      scheme,
      name,
      color,
    })),
  );
  return (
    <div className="theme-artifact">
      <p>
        Workspace theme{theme.name ? ` “${theme.name}”` : ""} · {colors.length}{" "}
        {colors.length === 1 ? "color" : "colors"}
      </p>
      {(["light", "dark"] as const).map(
        (scheme) =>
          Object.keys(theme[scheme]).length > 0 && (
            <div key={scheme} className="theme-swatches">
              <small>{scheme === "light" ? "Light" : "Dark"}</small>
              <ul>
                {colors
                  .filter((c) => c.scheme === scheme)
                  .map((c) => (
                    <li key={c.name} title={`${label(c.name)} ${c.color}`}>
                      <i style={{ background: c.color }} />
                      <span>{c.name}</span>
                      <code>{c.color}</code>
                    </li>
                  ))}
              </ul>
            </div>
          ),
      )}
      {errors.length > 0 && (
        <p className="hint warning">Skipped: {errors.join(". ")}</p>
      )}
      <div className="inline">
        {previous ? (
          <>
            <span role="status" className="hint">
              Applied to the workspace in this browser.
            </span>
            <button
              type="button"
              onClick={() => {
                saveTheme(previous);
                setPrevious(undefined);
              }}
            >
              Undo
            </button>
          </>
        ) : (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setPrevious(stored);
              saveTheme(mergeTheme(stored, theme));
            }}
          >
            Apply to workspace
          </button>
        )}
      </div>
    </div>
  );
}
