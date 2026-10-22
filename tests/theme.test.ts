import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  contrastWarning,
  exportTheme,
  mergeTheme,
  normalizeStoredTheme,
  parseTheme,
  resolvePalette,
  themeColors,
  themeCss,
  themeFormat,
} from "../shared/theme.ts";

test("workspace UI colors come only from the theme", () => {
  const files = [
    "index.html",
    ...readdirSync("web").map((f) => `web/${f}`),
  ].filter((f) => /\.(css|tsx?|html)$/.test(f));
  const raw =
    /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|(?<![\w-])(?:white|black)(?![\w-])/i;
  const found = files.flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .map((line, i, lines) => ({ line, i, previous: lines[i - 1] || "" }))
      .filter(
        ({ line, previous }) =>
          raw.test(line.replace(/\/\/.*$|\/\*.*?\*\//g, "")) &&
          !previous.includes("theme-exempt"),
      )
      .map(({ line, i }) => `${file}:${i + 1}: ${line.trim()}`),
  );
  assert.deepEqual(found, []);
  const css = readFileSync("web/style.css", "utf8");
  for (const [, name] of css.matchAll(/var\(--([a-z-]+)/g))
    assert.ok(
      ["mono", "display"].includes(name) ||
        themeColors.some((c) => c.name === name),
      `style.css uses unknown color --${name}`,
    );
});

test("default palettes keep text readable", () => {
  for (const scheme of ["light", "dark"] as const) {
    const palette = resolvePalette(normalizeStoredTheme(null), scheme);
    for (const { name } of themeColors)
      assert.equal(
        contrastWarning(palette, name),
        undefined,
        `${scheme} ${name} has low contrast`,
      );
  }
});

test("theme JSON accepts only known names and hex colors", () => {
  assert.deepEqual(parseTheme("{").errors, ["Theme is not valid JSON"]);
  assert.equal(parseTheme({ light: { bg: "#000000" } }).theme, undefined);
  const { theme, errors } = parseTheme({
    format: themeFormat,
    name: "Ink",
    light: { accent: "#2244AA", bg: "red", sidebar: "#ffffff" },
    dark: { ink: "#ffffff;background:url(x)" },
  });
  assert.deepEqual(theme, {
    format: themeFormat,
    name: "Ink",
    light: { accent: "#2244aa" },
    dark: {},
  });
  assert.deepEqual(errors, [
    "light bg must be #rrggbb or #rrggbbaa",
    'Unknown color "sidebar" in light',
    "dark ink must be #rrggbb or #rrggbbaa",
  ]);
});

test("stored themes keep only changes and merge partial themes", () => {
  const stored = normalizeStoredTheme({
    mode: "dark",
    light: { bg: "#ffffff", accent: "#2244aa", nope: "#000000" },
    dark: { ink: "url(x)" },
  });
  assert.deepEqual(stored, {
    mode: "dark",
    light: { accent: "#2244aa" },
    dark: {},
  });
  assert.equal(normalizeStoredTheme({ mode: "neon" }).mode, "system");
  const merged = mergeTheme(stored, {
    format: themeFormat,
    light: { line: "#dddddd" },
    dark: { accent: "#88aaff" },
  });
  assert.deepEqual(merged.light, { accent: "#2244aa", line: "#dddddd" });
  assert.deepEqual(merged.dark, { accent: "#88aaff" });
  const exported = exportTheme(merged);
  assert.equal(Object.keys(exported.light).length, themeColors.length);
  assert.equal(exported.light.accent, "#2244aa");
  assert.deepEqual(parseTheme(JSON.stringify(exported)).errors, []);
});

test("theme CSS lets each scheme override every color", () => {
  const css = themeCss();
  for (const c of themeColors)
    assert.ok(
      css.includes(
        `--${c.name}:light-dark(var(--${c.name}-light,${c.light}),var(--${c.name}-dark,${c.dark}));`,
      ),
    );
  assert.match(css, /:root\[data-theme="dark"\]\{color-scheme:dark\}/);
});
