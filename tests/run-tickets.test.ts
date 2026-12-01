import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeTicket,
  loadTickets,
  mergeOutcomes,
  mergeTickets,
  parseTickets,
  rackState,
  saveTickets,
  shownOutcome,
  ticketsKey,
  ticketRuns,
  ticketsUrl,
  ticketState,
  TICKET_LIMIT,
} from "../app/run-tickets";
import { ticketOutcome, type OpenRun, type TicketOutcome } from "../lib/types";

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
const BUDGET = { budgetMicrodollars: 500_000, spentMicrodollars: 0, reservedMicrodollars: 0 };
const memory = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
};

test("D11: the order of the page's first sight holds, and open runs missing from it come last, oldest first", () => {
  // The open runs come newest first, as /api/games returns them.
  assert.deepEqual(mergeTickets([], [open("c"), open("b"), open("a")]), ["a", "b", "c"]);
  assert.deepEqual(mergeTickets(["b", "a"], [open("c"), open("a"), open("b")]), ["b", "a", "c"]);
  // A status change, an end or a refresh leaves every other id in place.
  assert.deepEqual(mergeTickets(["b", "a", "c"], [open("c"), open("a")]), ["b", "a", "c"]);
  assert.deepEqual(mergeTickets(["b", "a", "c"], []), ["b", "a", "c"]);
});

test("D12: a stored id that no open run holds is kept, and shows as ended", () => {
  const ids = mergeTickets(["gone", "a"], [open("a")]);
  assert.deepEqual(ids, ["gone", "a"]);
  assert.equal(ticketState(undefined, false), "ended");
});

test("the list holds at most 20 ids and drops the oldest ended ones first", () => {
  const stored = Array.from({ length: 25 }, (_, i) => `run-${i}`);
  const merged = mergeTickets(stored, [open("run-2"), open("run-30")]);
  assert.equal(merged.length, TICKET_LIMIT);
  assert.ok(merged.includes("run-2"), "an open run is never dropped");
  assert.ok(merged.includes("run-30"));
  assert.deepEqual(
    merged.filter((id) => id !== "run-30"),
    stored.filter((id) => id === "run-2" || Number(id.slice(4)) >= 7),
  );
  assert.deepEqual(mergeTickets(["x"], [open("x")]), ["x"]);
});

test("closing a ticket removes only that id and keeps the rest in order", () => {
  assert.deepEqual(closeTicket(["a", "b", "c"], "b"), ["a", "c"]);
  assert.deepEqual(closeTicket(["a"], "z"), ["a"]);
});

const UUID_A = "aaaaaaaa-0000-4000-8000-000000000000";
const UUID_B = "bbbbbbbb-0000-4000-8000-000000000000";

test("invalid or unparsable stored data is ignored, and only UUID-shaped ids are kept", () => {
  for (const raw of [null, "", "{", "null", "42", '"a"', '{"a":1}'])
    assert.deepEqual(parseTickets(raw), [], String(raw));
  assert.deepEqual(
    parseTickets(
      JSON.stringify([UUID_A, 3, null, "", "b", UUID_A, { id: "c" }, "x".repeat(36), UUID_B]),
    ),
    [UUID_A, UUID_B],
  );
  const many = Array.from(
    { length: 30 },
    (_, i) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );
  assert.equal(parseTickets(JSON.stringify(many)).length, TICKET_LIMIT);
});

test("D12: each account has its own key, so another account never reads these tickets", () => {
  const storage = memory();
  saveTickets(storage, "user-1", [UUID_A, UUID_B]);
  assert.deepEqual(loadTickets(storage, "user-1"), [UUID_A, UUID_B]);
  assert.deepEqual(loadTickets(storage, "user-2"), []);
  assert.notEqual(ticketsKey("user-1"), ticketsKey("user-2"));
  assert.deepEqual([...storage.data.keys()], [ticketsKey("user-1")]);
});

test("storage that throws, or holds bad data, gives an empty list and does not stop a save", () => {
  const broken = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("full");
    },
  };
  assert.deepEqual(loadTickets(broken, "u"), []);
  assert.doesNotThrow(() => saveTickets(broken, "u", ["a"]));
  const bad = memory({ [ticketsKey("u")]: "{" });
  assert.deepEqual(loadTickets(bad, "u"), []);
});

test("D2: a ticket is starting, new, working, waiting or ended", () => {
  assert.equal(ticketState(open("a", { status: "creating" }), false), "starting");
  assert.equal(ticketState(open("a", { used: false }), false), "new");
  assert.equal(ticketState(open("a"), true), "working");
  assert.equal(ticketState(open("a", { responding: true }), false), "working");
  assert.equal(ticketState(open("a"), false), "waiting");
  assert.equal(ticketState(undefined, true), "ended");
});

test("D8: the run on screen decides its own ticket, the open runs the rest", () => {
  const live = (status: string) => ({
    id: "a",
    status,
    endsAt: "2026-11-29T10:30:00.000Z",
    runMinutes: 30,
    ...BUDGET,
  });
  // A run over is not believed open, whatever a late read says.
  assert.deepEqual(ticketRuns([open("b"), open("a")], live("ended"), true), [open("b")]);
  assert.deepEqual(ticketRuns([open("b"), open("a")], live("active"), true), [
    open("b"),
    open("a"),
  ]);
  // A run just started is open before any read lists it, and is the newest.
  const [added, ...rest] = ticketRuns([open("b")], live("active"), false);
  assert.deepEqual(rest, [open("b")]);
  assert.deepEqual(
    { id: added.id, used: added.used, createdAt: added.createdAt, status: added.status },
    { id: "a", used: false, createdAt: "2026-11-29T10:00:00.000Z", status: "active" },
  );
  assert.deepEqual(ticketRuns([open("b")], null, false), [open("b")]);
});

test("the start control and the count read the same runs: an ended run on screen frees its place at once", () => {
  const ended = {
    id: "a",
    status: "ended",
    endsAt: "2026-11-29T10:30:00.000Z",
    runMinutes: 30,
    ...BUDGET,
  };
  const listed = [open("c"), open("b"), open("a")];
  // The read still lists the run the player just ended, so the list alone says the cap is reached.
  const state = rackState(listed, ended, true, 3);
  assert.deepEqual(
    state.runs.map((run) => run.id),
    ["c", "b"],
  );
  assert.equal(state.block, null);
  const full = rackState(listed, { ...ended, status: "active" }, true, 3);
  assert.equal(full.block?.kind, "cap");
  assert.equal(rackState([open("a", { used: false })], null, false, 3).block?.kind, "unused");
});

test("a ticket's state follows the order starting, grading, working, new, waiting", () => {
  const both = { gradingSoon: true };
  assert.equal(ticketState(open("a", { ...both, status: "creating" }), true), "starting");
  assert.equal(ticketState(open("a", both), true), "grading");
  assert.equal(ticketState(open("a"), true), "working");
  assert.equal(ticketState(open("a", { responding: true }), false), "working");
  // A run this page works on is working even before a read says it was used.
  assert.equal(ticketState(open("a", { used: false }), true), "working");
  assert.equal(ticketState(open("a", { used: false, responding: true }), false), "working");
  assert.equal(ticketState(open("a", { used: false }), false), "new");
  assert.equal(ticketState(open("a"), false), "waiting");
});

test("a run no open run lists shows the outcome the server gave it, else ended", () => {
  for (const outcome of ["review", "won", "caught", "timeup", "ended"] as const)
    assert.equal(ticketState(undefined, false, outcome), outcome);
  assert.equal(ticketState(undefined, true, undefined), "ended");
  // An open run ignores any outcome kept for the id.
  assert.equal(ticketState(open("a"), false, "won"), "waiting");
});

test("the outcome of a run maps from its status, and a timed-out end is time up", () => {
  assert.equal(ticketOutcome("finalizing", false), "review");
  assert.equal(ticketOutcome("captured", false), "won");
  assert.equal(ticketOutcome("caught", false), "caught");
  assert.equal(ticketOutcome("ended", true), "timeup");
  for (const status of ["ended", "exhausted", "blocked"] as const)
    assert.equal(ticketOutcome(status, false), "ended");
  assert.equal(ticketOutcome("exhausted", true), "ended");
});

test("the run on screen gives its own outcome once it is no longer open", () => {
  const shown = (status: string, timedOut = false) =>
    shownOutcome({ id: "a", status, timedOut } as Parameters<typeof shownOutcome>[0]);
  assert.equal(shownOutcome(null), null);
  assert.equal(shown("active"), null);
  assert.equal(shown("creating"), null);
  assert.deepEqual(shown("finalizing"), { id: "a", state: "review" });
  assert.deepEqual(shown("ended", true), { id: "a", state: "timeup" });
  assert.deepEqual(shown("captured"), { id: "a", state: "won" });
});

test("the tickets read asks for every kept id, and answers replace only the ids asked", () => {
  assert.equal(ticketsUrl([]), "/api/games");
  assert.equal(ticketsUrl(["a", "b"]), "/api/games?tickets=a,b");
  const current = new Map<string, TicketOutcome>([
    ["a", "review"],
    ["b", "won"],
    ["z", "caught"],
  ]);
  const next = mergeOutcomes(
    current,
    ["a", "b", "c"],
    [
      { id: "a", state: "won" },
      { id: "c", state: "timeup" },
    ],
  );
  // a is updated, b is no longer answered so it is ended, c is new, and z was not asked about.
  assert.deepEqual([...next].sort(), [
    ["a", "won"],
    ["c", "timeup"],
    ["z", "caught"],
  ]);
  assert.equal(current.get("a"), "review", "the earlier map is not changed");
  assert.equal(mergeOutcomes(current, ["a"], undefined), current, "no answer keeps what is known");
});

test("a run on screen that is not yet listed takes its grading state from the page's copy", () => {
  const live = {
    id: "a",
    status: "active",
    endsAt: "2026-11-29T10:30:00.000Z",
    runMinutes: 30,
    endBlockedByGrading: true,
    ...BUDGET,
  };
  const [added] = ticketRuns([], live, true);
  assert.equal(ticketState(added, false), "grading");
});

test("the run on screen shows the budget left in the page's copy, which a read lags behind", () => {
  const live = {
    id: "a",
    status: "active",
    endsAt: "2026-11-29T10:30:00.000Z",
    runMinutes: 30,
    budgetMicrodollars: 500_000,
    spentMicrodollars: 120_000,
    reservedMicrodollars: 30_000,
  };
  const listed = ticketRuns([open("b"), open("a")], live, true);
  assert.deepEqual(
    listed.map((run) => run.budgetLeftMicrodollars),
    [500_000, 350_000],
  );
  const [added] = ticketRuns([], live, true);
  assert.equal(added.budgetLeftMicrodollars, 350_000);
  // Spend reserved past the budget leaves nothing, not a negative amount.
  const [over] = ticketRuns([], { ...live, reservedMicrodollars: 600_000 }, true);
  assert.equal(over.budgetLeftMicrodollars, 0);
});
