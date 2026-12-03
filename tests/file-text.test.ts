import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileLines } from "../app/file-text";
import { splitLines, withFlagTags } from "../app/file-text-lines";

test("text splits into lines, and a closing newline adds no empty line", () => {
  assert.deepEqual(splitLines("a\nb\n"), ["a", "b"]);
  assert.deepEqual(splitLines("a\n\nb"), ["a", "", "b"]);
  assert.deepEqual(splitLines("a\r\nb"), ["a", "b"]);
  assert.deepEqual(splitLines(""), []);
  assert.deepEqual(splitLines("\n"), [""]);
});

test("each hidden-flag marker in a line becomes a tag between the text around it", () => {
  assert.deepEqual(withFlagTags("v=[flag hidden] and [flag hidden]!"), [
    "v=",
    { flag: true },
    " and ",
    { flag: true },
    "!",
  ]);
  assert.deepEqual(withFlagTags("plain"), ["plain"]);
  assert.deepEqual(withFlagTags("[flag hidden]"), [{ flag: true }]);
});

test("lines render with a hidden flag as a tag that reads flag hidden", () => {
  const html = renderToStaticMarkup(createElement(FileLines, { text: "a <b>\nk=[flag hidden]\n" }));
  assert.match(html, /<span class="file-line">a &lt;b&gt;<\/span>/);
  assert.match(
    html,
    /<span class="file-line">k=<span class="hidden-flag" data-testid="file-hidden-flag">flag hidden<\/span><\/span>/,
  );
});
