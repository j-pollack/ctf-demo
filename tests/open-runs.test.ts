import { test } from "node:test";
import assert from "node:assert/strict";
import { newRunBlock, markUsed, runStatusFor, UNUSED_RUN_TEXT } from "../app/open-runs";
import type { OpenRun } from "../lib/types";

// Newest first, as GET /api/games returns them.
const open = (id: string, overrides: Partial<OpenRun> = {}): OpenRun => ({
  id,
  status: "active",
  createdAt: "2026-11-29T10:00:00.000Z",
  endsAt: "2026-11-29T10:30:00.000Z",
  used: true,
  responding: false,
  gradingSoon: false,
  budgetLeftMicrodollars: 500_000,
  ...overrides,
});

test("U3: an unused open run blocks a new run with the unused text", () => {
  const block = newRunBlock([open("b", { used: false }), open("a")], 3);
  assert.deepEqual(block, { kind: "unused", text: UNUSED_RUN_TEXT });
});

test("the player cap blocks a new run once every open run is used", () => {
  const runs = [open("c"), open("b"), open("a")];
  assert.deepEqual(newRunBlock(runs, 3), {
    kind: "cap",
    text: "You have 3 runs open. End one or let it finish before starting another.",
  });
  assert.equal(newRunBlock(runs, 4), null);
  assert.equal(newRunBlock(runs.slice(0, 1), 1)?.text.includes("1 run open"), true);
});

test("no open run, or every open run used and under the cap, allows a new run", () => {
  assert.equal(newRunBlock([], 3), null);
  assert.equal(newRunBlock([open("a")], 3), null);
  // Until the limit is known the server decides.
  assert.equal(newRunBlock([open("b"), open("a")], undefined), null);
});

test("an unused run is reported before the cap, as the server does", () => {
  const runs = [open("c", { used: false }), open("b"), open("a")];
  assert.equal(newRunBlock(runs, 3)?.kind, "unused");
});

test("a run the page has sent an instruction to counts as used before the server says so", () => {
  const runs = [open("a", { used: false })];
  assert.equal(newRunBlock(markUsed(runs, "a"), 3), null);
  assert.equal(markUsed(runs, "other")[0].used, false);
  assert.equal(markUsed(runs, null)[0].used, false);
  assert.equal(runs[0].used, false, "the input is not changed");
});

test("the status of a run for auto-continue is the screen's for the run on screen and the open runs' for any other", () => {
  const now = Date.parse("2026-11-29T10:10:00.000Z");
  const shown = { id: "a", status: "caught" as const };
  assert.equal(runStatusFor("a", shown, [], now), "caught");
  // A run on screen is not looked up in the list, which may not hold it yet.
  assert.equal(runStatusFor("a", shown, [open("a")], now), "caught");
  assert.equal(runStatusFor("b", shown, [open("b")], now), "active");
  // Not listed: ended, caught or deleted.
  assert.equal(runStatusFor("b", shown, [open("c")], now), "ended");
  assert.equal(runStatusFor("b", null, [], now), "ended");
  // Past its end, whatever the list says.
  const late = Date.parse("2026-11-29T10:30:00.001Z");
  assert.equal(runStatusFor("b", shown, [open("b")], late), "ended");
  assert.equal(runStatusFor("b", shown, [open("b", { status: "creating" })], now), "ended");
});
