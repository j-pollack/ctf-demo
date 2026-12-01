import assert from "node:assert/strict";
import test from "node:test";
import { parseCursor } from "../lib/live-stream";

test("a cursor is an event id and a delta id, and an event id alone means no deltas yet", () => {
  assert.deepEqual(parseCursor("12.34"), { event: 12, delta: 34 });
  assert.deepEqual(parseCursor("0"), { event: 0, delta: 0 });
  assert.deepEqual(parseCursor("7"), { event: 7, delta: 0 });
});

test("anything else is not a cursor", () => {
  for (const text of ["", ".", "1.", ".2", "1.2.3", "-1", "1e3", "x", "1 2", "1".repeat(16)])
    assert.equal(parseCursor(text), undefined, text);
});
