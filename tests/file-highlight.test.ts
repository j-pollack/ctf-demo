import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileLines } from "../app/file-text";
import { cutFlags, type Piece, type Segment } from "../app/file-text-lines";
import {
  flatten,
  HIGHLIGHT_LIMIT,
  highlightedLines,
  highlightLanguage,
  languageFor,
  linesOfSegments,
  plainLines,
} from "../app/file-highlight";
import { loadHighlighter } from "../app/file-highlighter";

const seg = (text: string, ...classes: string[]): Segment => ({ text, classes });
// The text of a row, with each flag tag as one NUL.
const textOf = (line: Piece[]) =>
  line.map((piece) => ("flag" in piece ? "\0" : piece.text)).join("");

test("the language comes from the file name, and an unknown name has none", () => {
  const cases: [string, string | null][] = [
    ["/workspace/app.py", "python"],
    ["/a/b.mjs", "javascript"],
    ["/a/b.tsx", "typescript"],
    ["/a/data.json", "json"],
    ["/README.md", "markdown"],
    ["/bin/run.sh", "bash"],
    ["/home/.bashrc", "bash"],
    ["/ci.yml", "yaml"],
    ["/pyproject.toml", "ini"],
    ["/setup.cfg", "ini"],
    ["/index.html", "xml"],
    ["/style.css", "css"],
    ["/Makefile", "makefile"],
    ["/src/rules.mk", "makefile"],
    ["/Dockerfile", "dockerfile"],
    ["/Dockerfile.dev", "dockerfile"],
    ["/db/schema.sql", "sql"],
    ["/fix.patch", "diff"],
    ["/UPPER.PY", "python"],
    ["/notes.txt", null],
    ["/LICENSE", null],
    ["/a/.hidden", null],
  ];
  for (const [path, language] of cases) assert.equal(languageFor(path), language, path);
});

test("the tree flattens into text with the classes around each piece", () => {
  const segments = flatten({
    type: "root",
    children: [
      { type: "text", value: "a " },
      {
        type: "element",
        tagName: "span",
        properties: { className: ["hljs-string"] },
        children: [
          { type: "text", value: "'x " },
          {
            type: "element",
            tagName: "span",
            properties: { className: ["hljs-subst", "language_"] },
            children: [{ type: "text", value: "y" }],
          },
        ],
      },
    ],
  });
  assert.deepEqual(segments, [
    seg("a "),
    seg("'x ", "hljs-string"),
    seg("y", "hljs-string", "hljs-subst"),
  ]);
});

test("segments are cut at every line end, so a multi-line token gives one row per line", () => {
  const lines = linesOfSegments([seg("a"), seg("b\nc\r\nd", "k"), seg("e\n")]);
  assert.deepEqual(lines, [[seg("a"), seg("b", "k")], [seg("c", "k")], [seg("d", "k"), seg("e")]]);
  assert.deepEqual(linesOfSegments([seg("\n")]), [[]]);
  assert.deepEqual(linesOfSegments([]), []);
});

test("a hidden flag is cut out of the segments it spans and shown as a tag", () => {
  const pieces = cutFlags([
    seg("x = ["),
    seg("flag", "k"),
    seg(" "),
    seg("hidden", "k"),
    seg("];"),
  ]);
  assert.deepEqual(pieces, [seg("x = "), { flag: true }, seg(";")]);
  assert.deepEqual(cutFlags([seg("[flag hidden]")]), [{ flag: true }]);
  assert.deepEqual(cutFlags([seg("a [flag hidden] b [flag hidden]", "s")]), [
    seg("a ", "s"),
    { flag: true },
    seg(" b ", "s"),
    { flag: true },
  ]);
  assert.deepEqual(cutFlags([seg("plain", "k")]), [seg("plain", "k")]);
  assert.deepEqual(cutFlags([]), []);
});

test("plain text is one row per line with the flag tag", () => {
  assert.deepEqual(plainLines("a\n\n[flag hidden]\n"), [[seg("a")], [], [{ flag: true }]]);
  assert.deepEqual(plainLines(""), []);
});

const TEXT_OUTSIDE_STRINGS: [string, string][] = [
  ["/a.js", "const secret = [flag hidden];\nexport default secret;\n"],
  ["/README.md", "# Notes\n\nThe flag is [flag hidden](http://x).\n"],
  ["/a.py", 'x = [flag hidden]  # keep\ny = """one\n[flag hidden]\ntwo"""\n'],
];

test("with real grammars a flag literal that spans tokens becomes one tag and nothing else is lost", async () => {
  const highlight = await loadHighlighter();
  for (const [path, text] of TEXT_OUTSIDE_STRINGS) {
    const language = languageFor(path);
    assert.ok(language, path);
    const lines = highlightedLines(text, highlight(language, text));
    const shown = lines.map((line) => textOf(line)).join("\n");
    assert.equal(shown.includes("[flag hidden]"), false, path);
    const tags = lines.flat().filter((piece) => "flag" in piece).length;
    assert.equal(tags, text.split("[flag hidden]").length - 1, path);
    assert.equal(lines.length, text.split("\n").length - 1, path);
    assert.equal(
      shown.replaceAll("\0", "[flag hidden]"),
      text.replace(/\n$/, ""),
      `${path}: only the tag replaced text`,
    );
  }
});

test("the markdown link has the flag literal split over several tokens in the real grammar", async () => {
  const highlight = await loadHighlighter();
  const text = "The flag is [flag hidden](http://x).\n";
  const literal = text.indexOf("[flag hidden]");
  let at = 0;
  const boundaries = flatten(highlight("markdown", text)).map((part) => (at += part.text.length));
  assert.ok(
    boundaries.some((edge) => edge > literal && edge < literal + "[flag hidden]".length),
    "a token edge falls inside the literal",
  );
});

test("a multi-line comment and string keep their class on every row", async () => {
  const highlight = await loadHighlighter();
  const js = "/* one\n two */\nlet x = 1;\n";
  const comment = highlightedLines(js, highlight("javascript", js));
  assert.equal(comment.length, 3);
  assert.ok(
    comment[0].every((piece) => "classes" in piece && piece.classes.includes("hljs-comment")),
  );
  assert.ok(
    comment[1].every((piece) => "classes" in piece && piece.classes.includes("hljs-comment")),
  );
  const py = 'x = """a\nb"""\n';
  const string = highlightedLines(py, highlight("python", py));
  assert.equal(string.length, 2);
  assert.ok(string[1].some((piece) => "classes" in piece && piece.classes.includes("hljs-string")));
});

test("every registered language loads and highlights a line", async () => {
  const highlight = await loadHighlighter();
  const languages = new Set(
    [
      "a.py",
      "a.js",
      "a.ts",
      "a.json",
      "a.md",
      "a.sh",
      "a.yml",
      "a.toml",
      "a.xml",
      "a.css",
      "Makefile",
      "Dockerfile",
      "a.sql",
      "a.diff",
    ].map((name) => languageFor(`/${name}`)),
  );
  assert.equal(languages.size, 14);
  for (const language of languages) {
    assert.ok(language);
    assert.doesNotThrow(() => highlight(language, "x"), language);
  }
});

test("rows render as React elements with classes, and the flag as the tag", () => {
  const html = renderToStaticMarkup(
    createElement(FileLines, {
      language: "python",
      lines: [[seg("def", "hljs-keyword"), seg(" f")], [{ flag: true }], []],
    }),
  );
  assert.match(html, /<pre class="file-lines" data-language="python">/);
  assert.match(html, /<span class="file-line"><span class="hljs-keyword">def<\/span> f<\/span>/);
  assert.match(
    html,
    /<span class="hidden-flag" data-testid="file-hidden-flag">flag hidden<\/span>/,
  );
  assert.equal((html.match(/class="file-line"/g) ?? []).length, 3);
  assert.match(
    renderToStaticMarkup(createElement(FileLines, { lines: [] })),
    /data-language="plain"/,
  );
});

test("a file over 100 KB, or with an unknown name, is not highlighted", () => {
  assert.equal(HIGHLIGHT_LIMIT, 100_000);
  assert.equal(highlightLanguage("/a.py", "x".repeat(HIGHLIGHT_LIMIT)), "python");
  assert.equal(highlightLanguage("/a.py", "x".repeat(HIGHLIGHT_LIMIT + 1)), null);
  assert.equal(highlightLanguage("/a.txt", "x"), null);
});

test("nothing in the file viewer sets HTML", () => {
  const files = readdirSync("app").filter((name) => name.startsWith("file-"));
  assert.ok(files.length >= 8);
  for (const name of files)
    assert.doesNotMatch(
      readFileSync(`app/${name}`, "utf8"),
      /dangerouslySetInnerHTML|toHtml|innerHTML/,
      name,
    );
});

const SHEET = /\.file-sheet\s*\{[^}]*?background:\s*(#[0-9a-f]{6})/s;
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

test("every token colour reaches 4.5 to 1 on the sheet", () => {
  const css = readFileSync("app/globals.css", "utf8");
  const sheet = css.match(SHEET)?.[1];
  assert.ok(sheet, "the sheet has a background");
  const tokens = [...css.matchAll(/--code-([a-z]+):\s*(#[0-9a-f]{6})/g)];
  assert.ok(tokens.length >= 6, "the code colours are tokens");
  for (const [, name, colour] of tokens)
    assert.ok(contrast(colour, sheet) >= 4.5, `${name} ${colour} on ${sheet}`);
});
