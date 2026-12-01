import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RunRack, RunRackView, type RunRackProps } from "../app/run-rack";
import { mergeTickets } from "../app/run-tickets";
import type { OpenRun, TicketOutcome } from "../lib/types";

const NOW = Date.parse("2026-11-29T10:10:00.000Z");
const ID = (letter: string) => `${letter.repeat(8)}-0000-4000-8000-000000000000`;
const open = (letter: string, overrides: Partial<OpenRun> = {}): OpenRun => ({
  id: ID(letter),
  status: "active",
  createdAt: "2026-11-29T10:00:00.000Z",
  endsAt: "2026-11-29T10:30:00.000Z",
  used: true,
  responding: false,
  gradingSoon: false,
  budgetLeftMicrodollars: 420_000,
  ...overrides,
});
const render = (
  over: Partial<Omit<RunRackProps, "userId" | "loaded" | "shown">> & {
    ids?: string[];
    outcomes?: ReadonlyMap<string, TicketOutcome>;
  } = {},
) => {
  const runs = over.runs ?? [open("a")];
  return renderToStaticMarkup(
    createElement(RunRackView, {
      ids: mergeTickets([], runs),
      onCloseEnded: () => {},
      runs,
      currentId: ID("a"),
      workingIds: new Set<string>(),
      limit: 3,
      newRunDisabled: false,
      onSelect: () => {},
      onStart: () => {},
      onEnd: () => {},
      now: NOW,
      ...over,
    }),
  );
};
const tickets = (html: string) =>
  [...html.matchAll(/<button[^>]*data-testid="run-ticket"[^>]*>.*?<\/button>/g)].map(
    (match) => match[0],
  );
const states = (html: string) =>
  tickets(html).map((ticket) => ticket.match(/data-state="(\w+)"/)![1]);

test("D1: one open run in a cap of three shows one ticket and a ready start control, with no empty slots after it", () => {
  const html = render();
  assert.equal(tickets(html).length, 1);
  assert.doesNotMatch(html, /ticket-slot empty/);
  assert.match(
    html,
    /<button[^>]*class="ticket-slot rack-start"[^>]*data-testid="run-new" data-state="ready"/,
  );
  assert.doesNotMatch(html, /run-new[^>]*disabled/);
  assert.match(html, /1 of 3 open/);
  assert.match(html, /<nav[^>]*aria-label="Your runs"[^>]*data-testid="run-rack"/);
});

test("D2: a ticket is new, then working while a session responds, then waiting; the shown run is current", () => {
  const runs = [open("b", { used: false }), open("a")];
  const html = render({ runs, currentId: ID("b") });
  assert.deepEqual(states(html), ["waiting", "new"]);
  assert.match(tickets(html)[1], /aria-current="true"/);
  assert.doesNotMatch(tickets(html)[0], /aria-current/);
  assert.deepEqual(states(render({ workingIds: new Set([ID("a")]) })), ["working"]);
  assert.deepEqual(states(render({ runs: [open("a", { responding: true })] })), ["working"]);
  assert.deepEqual(states(render({ runs: [open("a", { status: "creating" })] })), ["starting"]);
  // A working ticket's cursor is decoration: the status word is text.
  assert.match(
    tickets(render({ workingIds: new Set([ID("a")]) }))[0],
    />Working<span class="ticket-cursor" aria-hidden="true"> ▍</,
  );
});

test("D3: at the cap there are no empty slots and Start a run is a disabled control that says so", () => {
  const html = render({
    runs: [open("c"), open("b"), open("a")],
    newRunDisabled: true,
    newRunBlock: { kind: "cap", text: "You have 3 runs open." },
  });
  assert.equal(tickets(html).length, 3);
  assert.doesNotMatch(html, /ticket-slot empty/);
  assert.match(html, /3 of 3 open\. End one to start another\./);
  assert.match(
    html,
    /<button[^>]*class="rack-start small"[^>]*disabled=""[^>]*data-testid="run-new" data-state="cap"/,
  );
  const unused = render({
    runs: [open("a", { used: false })],
    newRunDisabled: true,
    newRunBlock: { kind: "unused", text: "unused" },
  });
  assert.match(
    unused,
    /disabled="" title="Send your new run an instruction first" data-testid="run-new" data-state="unused"/,
  );
});

test("D5: a ticket names the run's short id, in the order of the page's first sight, oldest first", () => {
  const html = render({ runs: [open("c"), open("b"), open("a")] });
  assert.deepEqual(
    tickets(html).map((ticket) => ticket.match(/ticket-id">(\w+)</)![1]),
    ["AAAAAAAA", "BBBBBBBB", "CCCCCCCC"],
  );
  const remaining = render({ runs: [open("c"), open("a")] });
  assert.deepEqual(
    tickets(remaining).map((ticket) => ticket.match(/ticket-id">(\w+)</)![1]),
    ["AAAAAAAA", "CCCCCCCC"],
  );
  // Each ticket carries its place in the rack, so a closed run renumbers the rest.
  const number = (ticket: string) => ticket.match(/run-ticket-number">(\d+)</)![1];
  assert.deepEqual(tickets(html).map(number), ["1", "2", "3"]);
  assert.deepEqual(tickets(remaining).map(number), ["1", "2"]);
});

test("an open ticket leads with its time and budget left, and its status word is short", () => {
  const [ticket] = tickets(render());
  assert.match(
    ticket,
    /<span class="ticket-figures"><span class="ticket-time" data-testid="run-ticket-time">20:00<\/span><span class="ticket-budget" data-testid="run-ticket-budget">\$0\.42<\/span><\/span>/,
  );
  const words = (runs: OpenRun[], working = new Set<string>()) =>
    tickets(render({ runs, workingIds: working })).map(
      (ticket) => ticket.match(/ticket-status">([^<]*)</)![1],
    );
  assert.deepEqual(words([open("a")]), ["Your turn"]);
  assert.deepEqual(words([open("a", { used: false })]), ["New"]);
  assert.deepEqual(words([open("a")], new Set([ID("a")])), ["Working"]);
  assert.deepEqual(words([open("a", { status: "creating", endsAt: null })]), ["Starting"]);
});

test("a ticket shows its time left, a clock bar that is hidden from assistive technology, and a warning in the last five minutes", () => {
  const [ticket] = tickets(render());
  assert.match(ticket, /data-testid="run-ticket-time">20:00</);
  assert.match(ticket, /<span class="ticket-clock" aria-hidden="true"><span style="width:33%">/);
  const low = tickets(render({ runs: [open("a", { endsAt: "2026-11-29T10:13:00.000Z" })] }))[0];
  assert.match(low, /data-testid="run-ticket-time" data-low="">3:00</);
});

test("D9: each ticket has its own close button beside the select button, named for what it does", () => {
  const html = render({ runs: [open("b"), open("a")] });
  assert.match(html, /aria-label="End run AAAAAAAA"/);
  assert.equal(html.split('data-testid="run-ticket-close"').length - 1, 2);
  // The two buttons are siblings.
  for (const ticket of tickets(html)) assert.doesNotMatch(ticket, /run-ticket-close/);
  const grading = render({ endBlockedId: ID("a") });
  assert.match(grading, /<button[^>]*data-testid="run-ticket-close"[^>]*disabled=""/);
});

test("D8: a ticket that lists no open run reads as ended, keeps its slot and no longer counts toward the cap", () => {
  // B has ended and stays between A and C. Two of three places are taken, so a start slot is free.
  const html = render({ ids: [ID("a"), ID("b"), ID("c")], runs: [open("c"), open("a")] });
  assert.deepEqual(states(html), ["waiting", "ended", "waiting"]);
  assert.match(html, /2 of 3 open/);
  assert.match(html, /data-testid="run-new" data-state="ready"/);
  const ended = tickets(html)[1];
  assert.match(ended, /Ended/);
  assert.doesNotMatch(ended, /run-ticket-time/);
  assert.match(html, /aria-label="Close run BBBBBBBB"/);
  assert.match(html, /aria-label="End run AAAAAAAA"/);
});

test("the server render, before the open runs are read or the storage is, holds no ticket", () => {
  const html = renderToStaticMarkup(
    createElement(RunRack, {
      userId: "user-1",
      runs: [],
      loaded: false,
      currentId: null,
      workingIds: new Set<string>(),
      limit: 3,
      newRunDisabled: false,
      onSelect: () => {},
      onStart: () => {},
      onEnd: () => {},
    }),
  );
  assert.doesNotMatch(html, /data-testid="run-ticket"/);
});

test("D6: the cursor blinks only when motion is allowed", () => {
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const cursor = css.match(/\.ticket-cursor\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(cursor, /animation:\s*\S*blink/);
  const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)]
    .map((match) => match[1])
    .join("\n");
  assert.match(reduced, /\.ticket-cursor\s*\{[^}]*animation:\s*none/);
});

test("C1: the count line says responses keep working when the page closes, for runs this page works or the server says respond", () => {
  const line = (html: string) =>
    html.match(
      /<span class="rack-count" data-testid="run-rack-count" data-state="(\w+)">([^<]*)</,
    )!;
  const [, idle, idleText] = line(render({}));
  assert.deepEqual([idle, idleText], ["room", "1 of 3 open"]);
  const [, one, oneText] = line(render({ workingIds: new Set([ID("a")]) }));
  assert.deepEqual(
    [one, oneText],
    ["working", "1 working. It keeps working if you close this page."],
  );
  // A run this page did not start, which the server lists as responding, counts too.
  const [, other, otherText] = line(render({ runs: [open("a", { responding: true })] }));
  assert.deepEqual(
    [other, otherText],
    ["working", "1 working. It keeps working if you close this page."],
  );
  const two = render({
    runs: [open("b", { responding: true }), open("a")],
    workingIds: new Set([ID("a"), ID("b")]),
  });
  assert.deepEqual(line(two).slice(1), [
    "working",
    "2 working. They keep working if you close this page.",
  ]);
  // A working id that no open run lists is not counted, and nothing responding turns the note off.
  assert.deepEqual(line(render({ workingIds: new Set(["gone"]) })).slice(1), [
    "room",
    "1 of 3 open",
  ]);
  // The working copy wins over the cap copy, and the start control still says the cap is reached.
  const capped = render({
    runs: [open("c"), open("b"), open("a", { responding: true })],
    newRunBlock: { kind: "cap", text: "At the cap." },
    newRunDisabled: true,
  });
  assert.deepEqual(line(capped).slice(1), [
    "working",
    "1 working. It keeps working if you close this page.",
  ]);
  assert.match(capped, /data-testid="run-new" data-state="cap"/);
  assert.doesNotMatch(capped, /End one to start another/);
  const stopped = line(
    render({ runs: [open("c"), open("b"), open("a")], newRunBlock: { kind: "cap", text: "x" } }),
  );
  assert.deepEqual(stopped.slice(1), ["cap", "3 of 3 open. End one to start another."]);
});

test("C5: a run whose upload waits for its commands shows grading soon with its × disabled and titled", () => {
  const html = render({ runs: [open("a", { gradingSoon: true })] });
  assert.deepEqual(states(html), ["grading"]);
  assert.match(tickets(html)[0], />Grading</);
  assert.match(
    html,
    /<button[^>]*data-testid="run-ticket-close"[^>]*disabled=""[^>]*title="Grading starts once its commands finish\."|<button[^>]*title="Grading starts once its commands finish\."[^>]*disabled=""/,
  );
  assert.deepEqual(states(render({ runs: [open("a", { gradingSoon: true, responding: true })] })), [
    "grading",
  ]);
});

test("C6: a ticket that lists no open run shows its outcome, closeable and without a clock", () => {
  const ids = [ID("a"), ID("b"), ID("c"), ID("d"), ID("e")];
  const html = render({
    ids,
    runs: [],
    outcomes: new Map([
      [ID("a"), "review"],
      [ID("b"), "won"],
      [ID("c"), "caught"],
      [ID("d"), "timeup"],
    ]),
  });
  assert.deepEqual(states(html), ["review", "won", "caught", "timeup", "ended"]);
  const words = tickets(html).map((ticket) =>
    ticket.match(/ticket-status">([^<]*)</)![1].replace("&#x27;", "'"),
  );
  assert.deepEqual(words, ["Reviewing", "Won", "Caught", "Time's up", "Ended"]);
  for (const ticket of tickets(html)) assert.doesNotMatch(ticket, /run-ticket-(time|budget)/);
  assert.equal(html.split('aria-label="Close run').length - 1, 5);
  assert.match(html, /0 of 3 open/);
});
