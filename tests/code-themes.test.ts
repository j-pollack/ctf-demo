import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildThemeCss, scopeSelectors } from "../scripts/code-themes";
import {
  CODE_THEME_KEY,
  chooseCodeTheme,
  codeTheme,
  parseSavedTheme,
  savedCodeTheme,
} from "../app/use-code-theme";
import { CodeThemeToggle } from "../app/code-theme-toggle";

const THEMES = ["light", "dark"] as const;
const committed = readFileSync("app/code-themes.css", "utf8");
const globals = readFileSync("app/globals.css", "utf8");

test("T1: the committed theme CSS is what the installed a11y themes generate", () => {
  assert.equal(committed, buildThemeCss());
});

test("T1: licence comments are kept, and no custom code colour or rule is left", () => {
  assert.match(committed, /Theme: a11y-light/);
  assert.match(committed, /Theme: a11y-dark/);
  assert.match(committed, /Author: @ericwbailey/);
  assert.doesNotMatch(globals, /--code-/);
  assert.doesNotMatch(globals, /\.hljs-/);
  assert.doesNotMatch(committed, /^\.hljs|^pre code|^code\.hljs/m, "every selector is scoped");
});

test("selectors, including lists, element rules and @media blocks, are all scoped", () => {
  assert.equal(
    scopeSelectors(".a,\n.b { x: 1 }\npre code.hljs { y: 2 }", "dark"),
    '[data-code-theme="dark"] .a,\n[data-code-theme="dark"] .b { x: 1 }\n[data-code-theme="dark"] pre code.hljs { y: 2 }',
  );
  assert.equal(
    scopeSelectors("@media screen and (a) {\n  .a,\n  .b { c: d }\n}", "light"),
    '@media screen and (a) {\n  [data-code-theme="light"] .a,\n  [data-code-theme="light"] .b { c: d }\n}',
  );
  assert.equal(
    scopeSelectors("/* .a { } */ .b { c: d }", "dark"),
    '/* .a { } */ [data-code-theme="dark"] .b { c: d }',
  );
});

test("the theme is the saved choice, else the system setting", () => {
  assert.equal(codeTheme(null, false), "light");
  assert.equal(codeTheme(null, true), "dark");
  assert.equal(codeTheme("light", true), "light");
  assert.equal(codeTheme("dark", false), "dark");
});

test("only light and dark are read back from storage", () => {
  assert.equal(parseSavedTheme("light"), "light");
  assert.equal(parseSavedTheme("dark"), "dark");
  for (const bad of [null, "", "Dark", "blue", "{}"]) assert.equal(parseSavedTheme(bad), null);
});

// WCAG relative luminance and contrast ratio of two #rrggbb colours.
const luminance = (hex: string) => {
  const [red, green, blue] = [1, 3, 5]
    .map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
const contrast = (first: string, second: string) => {
  const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
};

// The declarations of every rule outside an @media block, as [selectors, body] pairs.
const rulesOf = (css: string) =>
  [
    ...css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/@media[^{]*\{[\s\S]*?\}\s*\}/g, "")
      .matchAll(/([^{}]+)\{([^}]*)\}/g),
  ].map(([, selectors, body]) => ({ selectors: selectors.split(",").map((s) => s.trim()), body }));
// A hex colour a declaration sets, following a var(--name) to the colour globals.css gives it.
const property = (body: string, name: string): string | undefined => {
  const value = body.match(
    new RegExp(`(?:^|[;\\s])${name}:\\s*(#[0-9a-f]{6}|var\\(--[a-z-]+\\))`, "i"),
  )?.[1];
  const variable = value?.match(/^var\((--[a-z-]+)\)$/)?.[1];
  return variable ? globals.match(new RegExp(`${variable}:\\s*(#[0-9a-f]{6})`))?.[1] : value;
};

function themeColours(theme: (typeof THEMES)[number]) {
  const scope = `[data-code-theme="${theme}"]`;
  const rules = rulesOf(committed).filter((rule) =>
    rule.selectors.every((selector) => selector.startsWith(scope)),
  );
  const base = rules.find((rule) => rule.selectors.includes(`${scope} .hljs`));
  assert.ok(base, `${theme} has a base rule`);
  const background = property(base.body, "background");
  const text = property(base.body, "color");
  assert.ok(background && text, `${theme} base colours`);
  const tokens = rules
    .filter((rule) => rule !== base && property(rule.body, "color"))
    .flatMap((rule) => rule.selectors.map((selector) => [selector, property(rule.body, "color")!]));
  return { background, text, tokens };
}

// The colour globals.css gives under this theme's content: its own rule for the theme, else the
// rule every theme shares.
function appColour(theme: string, selector: string, name: string) {
  const scoped = `.file-content[data-code-theme="${theme}"] ${selector}`;
  const rules = rulesOf(globals);
  const found = [scoped, selector]
    .map((wanted) => rules.find((item) => item.selectors.includes(wanted)))
    .map((rule) => rule && property(rule.body, name))
    .find(Boolean);
  assert.ok(found, `${selector} has a ${name} for ${theme}`);
  return found;
}

for (const theme of THEMES) {
  test(`T3: every colour on ${theme} reaches 4.5 to 1 on its background`, () => {
    const { background, text, tokens } = themeColours(theme);
    assert.ok(tokens.length >= 10, "the theme has token colours");
    assert.ok(contrast(text, background) >= 4.5, `base text ${text} on ${background}`);
    for (const [selector, colour] of tokens)
      assert.ok(contrast(colour, background) >= 4.5, `${selector} ${colour} on ${background}`);
    const gutter = appColour(theme, ".file-line::before", "color");
    assert.ok(contrast(gutter, background) >= 4.5, `gutter ${gutter} on ${background}`);
    const flagText = appColour(theme, ".hidden-flag", "color");
    const flagBackground = appColour(theme, ".hidden-flag", "background");
    assert.ok(contrast(flagText, background) >= 4.5, `flag ${flagText} on ${background}`);
    assert.ok(
      contrast(flagText, flagBackground) >= 4.5,
      `flag ${flagText} on its own ${flagBackground}`,
    );
  });
}

test("the toggle is a pressed-state button named Dark code", () => {
  const dark = renderToStaticMarkup(
    createElement(CodeThemeToggle, { theme: "dark", onChange() {} }),
  );
  assert.match(dark, /<button[^>]*data-testid="file-theme-toggle"/);
  assert.match(dark, /aria-pressed="true"/);
  assert.match(dark, /type="button"/);
  // An icon toggle: its name is "Dark code", and it shows a moon or a sun rather than words.
  assert.match(dark, /aria-label="Dark code"/);
  assert.match(dark, /<svg[^>]*aria-hidden="true"/);
  assert.doesNotMatch(dark, />Dark code</);
  const light = renderToStaticMarkup(
    createElement(CodeThemeToggle, { theme: "light", onChange() {} }),
  );
  assert.match(light, /aria-pressed="false"/);
});

test("a choice survives a browser that can read storage but refuses to save to it", () => {
  const stored = new Map<string, string>([[CODE_THEME_KEY, "dark"]]);
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    },
  };
  try {
    chooseCodeTheme("light");
    assert.equal(savedCodeTheme(), "light");
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
});
