/** Workspace color theme: the single source of every UI color. */
export const themeFormat = "workbench-theme/1";
export const themeMime = "application/vnd.workbench.theme+json";
export const themeStorageKey = "workspace-theme";
export type ThemeMode = "light" | "dark" | "system";
export type Scheme = "light" | "dark";

export const themeGroups = [
  "Surfaces",
  "Text",
  "Borders",
  "Accent",
  "Status",
  "Terminal",
  "Code",
] as const;
interface ThemeColorDefinition {
  name: string;
  group: (typeof themeGroups)[number];
  label: string;
  light: string;
  dark: string;
  /** Background colors this color is read against, for contrast warnings. */
  readOn?: string[];
}
export const themeColors = [
  {
    name: "bg",
    group: "Surfaces",
    label: "Page background",
    light: "#ffffff",
    dark: "#0f0f0f",
  },
  {
    name: "surface",
    group: "Surfaces",
    label: "Cards, inputs and menus",
    light: "#ffffff",
    dark: "#171717",
  },
  {
    name: "surface-muted",
    group: "Surfaces",
    label: "Sidebar and secondary areas",
    light: "#f6f6f6",
    dark: "#131313",
  },
  {
    name: "surface-hover",
    group: "Surfaces",
    label: "Hovered controls",
    light: "#f0f0f0",
    dark: "#202020",
  },
  {
    name: "surface-selected",
    group: "Surfaces",
    label: "Selected items",
    light: "#e9e9e9",
    dark: "#2a2a2a",
  },
  {
    name: "overlay",
    group: "Surfaces",
    label: "Dialog backdrop",
    light: "#00000040",
    dark: "#00000099",
  },
  {
    name: "shadow",
    group: "Surfaces",
    label: "Shadows",
    light: "#00000026",
    dark: "#00000080",
  },
  {
    name: "ink",
    group: "Text",
    label: "Primary text",
    light: "#111111",
    dark: "#f2f2f2",
    readOn: ["bg", "surface", "surface-muted", "surface-selected"],
  },
  {
    name: "muted",
    group: "Text",
    label: "Secondary text",
    light: "#555555",
    dark: "#a3a3a3",
    readOn: ["bg", "surface", "surface-muted", "surface-selected"],
  },
  {
    name: "faint",
    group: "Text",
    label: "Hints and timestamps",
    light: "#6b6b6b",
    dark: "#8a8a8a",
    readOn: ["bg", "surface", "surface-muted"],
  },
  {
    name: "line",
    group: "Borders",
    label: "Dividers",
    light: "#e4e4e4",
    dark: "#2b2b2b",
  },
  {
    name: "line-strong",
    group: "Borders",
    label: "Input and control borders",
    light: "#cccccc",
    dark: "#3d3d3d",
  },
  {
    name: "accent",
    group: "Accent",
    label: "Primary buttons and links",
    light: "#111111",
    dark: "#f2f2f2",
    readOn: ["bg", "surface"],
  },
  {
    name: "accent-hover",
    group: "Accent",
    label: "Hovered primary buttons",
    light: "#333333",
    dark: "#d6d6d6",
  },
  {
    name: "on-accent",
    group: "Accent",
    label: "Text on primary buttons",
    light: "#ffffff",
    dark: "#111111",
    readOn: ["accent", "accent-hover"],
  },
  {
    name: "accent-soft",
    group: "Accent",
    label: "Pressed toggles",
    light: "#efefef",
    dark: "#262626",
  },
  {
    name: "danger",
    group: "Status",
    label: "Errors and failures",
    light: "#b42318",
    dark: "#f07a6a",
    readOn: ["surface", "danger-soft"],
  },
  {
    name: "danger-soft",
    group: "Status",
    label: "Error backgrounds",
    light: "#fdecea",
    dark: "#3a1d19",
  },
  {
    name: "warn",
    group: "Status",
    label: "Warnings and attention",
    light: "#8a5a00",
    dark: "#e0a93b",
    readOn: ["surface", "warn-soft"],
  },
  {
    name: "warn-soft",
    group: "Status",
    label: "Warning backgrounds",
    light: "#fbf3e2",
    dark: "#33290f",
  },
  {
    name: "success",
    group: "Status",
    label: "Running and healthy",
    light: "#1f7a3f",
    dark: "#5cc27f",
    readOn: ["surface"],
  },
  {
    name: "success-soft",
    group: "Status",
    label: "Success backgrounds",
    light: "#e9f5ee",
    dark: "#15301f",
  },
  {
    name: "info",
    group: "Status",
    label: "Tool activity",
    light: "#555555",
    dark: "#a3a3a3",
    readOn: ["surface"],
  },
  {
    name: "terminal-bg",
    group: "Terminal",
    label: "Terminal background",
    light: "#171717",
    dark: "#000000",
  },
  {
    name: "terminal-fg",
    group: "Terminal",
    label: "Terminal text",
    light: "#e6e6e6",
    dark: "#e6e6e6",
    readOn: ["terminal-bg"],
  },
  {
    name: "code-keyword",
    group: "Code",
    label: "Keywords",
    light: "#111111",
    dark: "#f2f2f2",
    readOn: ["surface"],
  },
  {
    name: "code-name",
    group: "Code",
    label: "Definitions and functions",
    light: "#333333",
    dark: "#d6d6d6",
    readOn: ["surface"],
  },
  {
    name: "code-string",
    group: "Code",
    label: "Strings",
    light: "#555555",
    dark: "#b8b8b8",
    readOn: ["surface"],
  },
  {
    name: "code-number",
    group: "Code",
    label: "Numbers and literals",
    light: "#444444",
    dark: "#c7c7c7",
    readOn: ["surface"],
  },
  {
    name: "code-comment",
    group: "Code",
    label: "Comments",
    light: "#6b6b6b",
    dark: "#8a8a8a",
    readOn: ["surface"],
  },
] as const satisfies readonly ThemeColorDefinition[];
export type ThemeColorName = (typeof themeColors)[number]["name"];
export type Palette = Partial<Record<ThemeColorName, string>>;
export interface Theme {
  format: typeof themeFormat;
  name?: string;
  light: Palette;
  dark: Palette;
}
/** What a browser stores: its mode and only the colors that differ from the defaults. */
export interface StoredTheme {
  mode: ThemeMode;
  light: Palette;
  dark: Palette;
}

const names = new Set<string>(themeColors.map((c) => c.name));
export const isThemeColorName = (name: string): name is ThemeColorName =>
  names.has(name);
// Hex only, so a stored or pasted theme can never inject other CSS.
export const isHexColor = (value: unknown): value is string =>
  typeof value === "string" && /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value);
export const defaultColor = (name: ThemeColorName, scheme: Scheme) =>
  themeColors.find((c) => c.name === name)![scheme];

/** Validates theme JSON from an import or an agent artifact. Unknown names and non-hex values are reported and skipped. */
export function parseTheme(input: unknown): {
  theme?: Theme;
  errors: string[];
} {
  let value = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      return { errors: ["Theme is not valid JSON"] };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { errors: ["Theme must be a JSON object"] };
  const raw = value as Record<string, unknown>;
  if (raw.format !== themeFormat)
    return { errors: [`Theme format must be "${themeFormat}"`] };
  const errors: string[] = [],
    theme: Theme = { format: themeFormat, light: {}, dark: {} };
  if (typeof raw.name === "string" && raw.name.trim())
    theme.name = raw.name.trim().slice(0, 100);
  for (const scheme of ["light", "dark"] as const) {
    const colors = raw[scheme];
    if (colors === undefined) continue;
    if (!colors || typeof colors !== "object" || Array.isArray(colors)) {
      errors.push(`"${scheme}" must be an object of colors`);
      continue;
    }
    for (const [name, color] of Object.entries(colors)) {
      if (!isThemeColorName(name))
        errors.push(`Unknown color "${name}" in ${scheme}`);
      else if (!isHexColor(color))
        errors.push(`${scheme} ${name} must be #rrggbb or #rrggbbaa`);
      else theme[scheme][name] = color.toLowerCase();
    }
  }
  if (!Object.keys(theme.light).length && !Object.keys(theme.dark).length)
    errors.push("Theme has no valid colors");
  return { theme, errors };
}

/** Keeps a stored theme to known names, hex values and colors that differ from the defaults. */
export function normalizeStoredTheme(input: unknown): StoredTheme {
  const raw = (input && typeof input === "object" ? input : {}) as Record<
    string,
    unknown
  >;
  const stored: StoredTheme = {
    mode: raw.mode === "light" || raw.mode === "dark" ? raw.mode : "system",
    light: {},
    dark: {},
  };
  for (const scheme of ["light", "dark"] as const) {
    const colors = raw[scheme];
    if (!colors || typeof colors !== "object") continue;
    for (const [name, color] of Object.entries(colors))
      if (
        isThemeColorName(name) &&
        isHexColor(color) &&
        color.toLowerCase() !== defaultColor(name, scheme)
      )
        stored[scheme][name] = color.toLowerCase();
  }
  return stored;
}

/** Applies theme colors on top of a stored theme; colors it does not list keep their current value. */
export const mergeTheme = (stored: StoredTheme, theme: Theme): StoredTheme =>
  normalizeStoredTheme({
    mode: stored.mode,
    light: { ...stored.light, ...theme.light },
    dark: { ...stored.dark, ...theme.dark },
  });

export const resolvePalette = (stored: StoredTheme, scheme: Scheme) =>
  Object.fromEntries(
    themeColors.map((c) => [c.name, stored[scheme][c.name] ?? c[scheme]]),
  ) as Record<ThemeColorName, string>;

/** The complete current palette, which owners export and agents start from. */
export const exportTheme = (stored: StoredTheme, name?: string): Theme => ({
  format: themeFormat,
  ...(name ? { name } : {}),
  light: resolvePalette(stored, "light"),
  dark: resolvePalette(stored, "dark"),
});

const channel = (v: number) =>
  v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) =>
    channel(parseInt(hex.slice(i, i + 2), 16) / 255),
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG contrast ratio between two opaque hex colors (alpha is ignored). */
export function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
/** Lowest contrast of a text color against the backgrounds it is read on, when that is below 4.5:1. */
export function contrastWarning(
  palette: Record<ThemeColorName, string>,
  name: ThemeColorName,
) {
  const color = themeColors.find(
    (c) => c.name === name,
  ) as ThemeColorDefinition;
  let lowest: { ratio: number; on: string } | undefined;
  for (const on of color.readOn ?? []) {
    const ratio = contrast(palette[name], palette[on as ThemeColorName]);
    if (ratio < 4.5 && (!lowest || ratio < lowest.ratio))
      lowest = { ratio, on };
  }
  return lowest;
}

/**
 * CSS for the default palette. Each color follows the root color-scheme and
 * can be overridden per scheme with --<name>-light and --<name>-dark.
 */
export const themeCss = () =>
  `:root{color-scheme:light dark;${themeColors
    .map(
      (c) =>
        `--${c.name}:light-dark(var(--${c.name}-light,${c.light}),var(--${c.name}-dark,${c.dark}));`,
    )
    .join(
      "",
    )}}:root[data-theme="light"]{color-scheme:light}:root[data-theme="dark"]{color-scheme:dark}`;

/** Runs before the first paint so a stored theme never flashes the default. web/theme.ts applies the same storage at runtime. */
export const themeBootScript = `try{var t=JSON.parse(localStorage.getItem(${JSON.stringify(themeStorageKey)})||"null"),r=document.documentElement,n=/^[a-z][a-z-]*$/,h=/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/i;if(t){if(t.mode==="light"||t.mode==="dark")r.dataset.theme=t.mode;["light","dark"].forEach(function(s){var p=t[s]||{};Object.keys(p).forEach(function(k){if(n.test(k)&&h.test(p[k]))r.style.setProperty("--"+k+"-"+s,p[k])})})}}catch(e){}`;
