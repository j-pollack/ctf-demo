import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeTicket,
  loadTickets,
  mergeTickets,
  parseTickets,
  rackState,
  saveTickets,
  ticketsKey,
  ticketRuns,
  ticketState,
  TICKET_LIMIT,
} from "../app/run-tickets";
import type { OpenRun } from "../lib/types";

const open = (id: string, overrides: Partial<OpenRun> = {}): OpenRun => ({
  id,
  status: "active",
  createdAt: "2026-11-29T10:00:00.000Z",
  endsAt: "2026-11-29T10:30:00.000Z",
  used: true,
  responding: false,
  ...overrides,
});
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
  const ended = { id: "a", status: "ended", endsAt: "2026-11-29T10:30:00.000Z", runMinutes: 30 };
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
