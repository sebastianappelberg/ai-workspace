import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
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

// Standard CSS named colors; transparent/currentColor remain semantic values.
const namedColor = new RegExp(
  `(?<![\\w-])(?:${[
    "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse",
    "chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen",
    "darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue",
    "firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred",
    "indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink",
    "lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid",
    "mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab",
    "orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple",
    "red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow",
    "springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen",
  ]
    .join(" ")
    .split(" ")
    .join("|")})(?![\\w-])`,
  "i",
);

function themeViolations(root = ".") {
  const files = [
    "index.html",
    ...readdirSync(resolve(root, "web"), {
      recursive: true,
      encoding: "utf8",
    }).map((f) => `web/${f}`),
  ].filter((f) => /\.(css|[jt]sx?|html|svg)$/.test(f));
  const raw =
    /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|(?<![\w-])(?:white|black)(?![\w-])/i;
  return files.flatMap((file) =>
    readFileSync(resolve(root, file), "utf8")
      .split("\n")
      .map((line, i, lines) => ({ line, i, previous: lines[i - 1] || "" }))
      .flatMap(({ line, i, previous }) => {
        const source = line.replace(/\/\/.*$|\/\*.*?\*\//g, "");
        const location = `${file}:${i + 1}`;
        const errors: string[] = [];
        const declarations =
          source.match(
            /(?:[\w-]*[Cc]olor|color|background[\w-]*|border[\w-]*|outline[\w-]*|boxShadow|textShadow|fill|stroke)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^;}]+)/g,
          ) ?? [];
        if (
          (raw.test(source) ||
            declarations.some((value) => namedColor.test(value))) &&
          !previous.includes("theme-exempt")
        )
          errors.push(`${location}: ${line.trim()}`);
        for (const [, name] of source.matchAll(/var\(\s*--([a-z-]+)/g))
          if (
            !["mono", "display"].includes(name) &&
            !themeColors.some((c) => c.name === name)
          )
            errors.push(`${location}: unknown theme color --${name}`);
        return errors;
      }),
  );
}

test("workspace UI colors come only from the theme", () => {
  assert.deepEqual(themeViolations(), []);
});

test("theme checks cover nested components, stylesheets, modern colors and variable references", () => {
  const root = mkdtempSync(resolve(tmpdir(), "workbench-theme-check-"));
  try {
    mkdirSync(resolve(root, "web/nested"), { recursive: true });
    writeFileSync(resolve(root, "index.html"), "");
    writeFileSync(
      resolve(root, "web/nested/style.css"),
      ".a { color: oklch(70% 0.2 10); background: var(--typo); }",
    );
    writeFileSync(
      resolve(root, "web/nested/Component.tsx"),
      'const style = { color: "var(--missing)" };',
    );
    writeFileSync(
      resolve(root, "web/nested/icon.svg"),
      '<svg fill="color(display-p3 1 0 0)"/>',
    );
    const errors = themeViolations(root);
    assert.equal(errors.length, 4);
    assert.ok(
      errors.some((e) => e.includes("style.css:1") && e.includes("oklch")),
    );
    assert.ok(errors.some((e) => e.includes("--typo")));
    assert.ok(
      errors.some(
        (e) => e.includes("Component.tsx:1") && e.includes("--missing"),
      ),
    );
    assert.ok(errors.some((e) => e.includes("icon.svg:1")));
    writeFileSync(
      resolve(root, "web/nested/style.css"),
      ".a { color: var(--ink); background: var(--surface); }",
    );
    writeFileSync(
      resolve(root, "web/nested/Component.tsx"),
      'const style = { color: "var(--accent)" };',
    );
    writeFileSync(
      resolve(root, "web/nested/icon.svg"),
      '<svg fill="var(--ink)"/>',
    );
    assert.deepEqual(themeViolations(root), []);
    writeFileSync(
      resolve(root, "web/nested/style.css"),
      ".a { color: rebeccapurple; }",
    );
    writeFileSync(
      resolve(root, "web/nested/Component.tsx"),
      'const label = "red";',
    );
    assert.equal(themeViolations(root).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
