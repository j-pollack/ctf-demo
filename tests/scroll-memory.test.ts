import { test } from "node:test";
import assert from "node:assert/strict";
import { rememberScroll, type ScrollMemory } from "../app/scroll-memory";

test("a reader who scrolled up is remembered, and one at the end is not", () => {
  const memory: ScrollMemory = new Map();
  rememberScroll(memory, "a", { top: 150, max: 1138 });
  assert.equal(memory.get("a"), 150);
  // Within two pixels of the end counts as the end, and clears what was kept.
  rememberScroll(memory, "a", { top: 1137, max: 1138 });
  assert.equal(memory.has("a"), false);
  rememberScroll(memory, "b", { top: 0, max: 0 });
  assert.equal(memory.has("b"), false);
});
