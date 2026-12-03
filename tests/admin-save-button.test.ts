import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SaveButton } from "../app/admin/save-button";

test("an idle Save button submits its form and is not busy", () => {
  const html = renderToStaticMarkup(createElement(SaveButton));
  assert.match(html, /<button[^>]*type="submit"[^>]*>Save<\/button>/);
  assert.doesNotMatch(html, /disabled=""/);
  assert.doesNotMatch(html, /aria-busy="true"/);
});
