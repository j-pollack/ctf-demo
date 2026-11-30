import { test } from "node:test";
import assert from "node:assert/strict";
import { withoutAllowed } from "./e2e/failures";

const aborted = { event: "inference.failed", errorName: "AbortError", status: 200 };
const refused = { event: "inference.failed", errorName: "Error", status: 422 };
const other = { event: "game.response.failed", error: "boom" };

test("an allowed abort of a model call is left out, and any other inference failure is not", () => {
  assert.deepEqual(withoutAllowed([aborted, refused, other], true), [refused, other]);
  assert.deepEqual(withoutAllowed([aborted, aborted], true), []);
});

test("without the allowance every failure counts", () => {
  assert.deepEqual(withoutAllowed([aborted, refused], false), [aborted, refused]);
});
