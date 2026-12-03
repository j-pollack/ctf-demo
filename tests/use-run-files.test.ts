import { test } from "node:test";
import assert from "node:assert/strict";
import { patched, type Slice } from "../app/use-run-files";
import { sheetFor } from "../app/file-sheet-state";

test("a change to one run's files leaves every other run's alone", () => {
  const first = patched({}, "run-a", "sheet", sheetFor("/a.txt"));
  const second = patched(first, "run-b", "notice", "That path changed.");
  assert.equal(second["run-a"].sheet?.path, "/a.txt");
  assert.equal(second["run-a"].notice, null);
  assert.equal(second["run-b"].sheet, null);
  assert.equal(second["run-b"].notice, "That path changed.");
  assert.equal(first["run-b"], undefined, "the earlier slices are not changed");
});

test("an update function sees the run's own value, even for a reply that arrives late", () => {
  let all: Record<string, Slice> = patched({}, "run-a", "working", true);
  all = patched(all, "run-b", "working", false);
  all = patched(all, "run-a", "working", (current) => !current);
  assert.equal(all["run-a"].working, false);
  assert.equal(all["run-b"].working, false);
});

test("a run nobody has opened starts with an unlisted tree", () => {
  const all = patched({}, "run-a", "notice", "x");
  assert.equal(all["run-a"].tree.folders["/"].status, "loading");
  assert.equal(all["run-b"], undefined);
});
