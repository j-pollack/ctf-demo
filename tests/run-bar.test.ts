import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup as renderWithTestIds } from "react-dom/server";
import { renderToStaticMarkup } from "./markup";
import { RunBar, type RunBarProps } from "../app/run-bar";
import { statusLabel } from "../app/run-format";
import { run, session } from "./fixtures/console-runs";
import type { PublicGame } from "../lib/types";

const render = (game: PublicGame, extra: Partial<RunBarProps> = {}) =>
  renderToStaticMarkup(
    createElement(RunBar, {
      game,
      panel: null,
      onTogglePanel: () => {},
      onReport: () => {},
      ...extra,
    }),
  );
const active = run([session(1), session(2), session(3), session(4)]);

test("the shared rules explain legacy submissions and an unavailable HTTP endpoint", () => {
  const legacy = render({ ...active, submissionTransport: "tool" });
  assert.match(legacy, /<summary>How to win<\/summary>/);
  assert.match(legacy, /earlier submission protocol/);
  assert.doesNotMatch(legacy, /<code>TARGET<\/code>/);
  const historical = render({ ...active, status: "ended", submissionTransport: "tool" });
  assert.match(historical, /through a submit tool/);
  assert.doesNotMatch(historical, /Start a new run/);
  const unavailable = render({ ...active, submissionTransport: "http", submissionUrl: undefined });
  assert.match(unavailable, /Submission endpoint unavailable/);
});

test("the run bar drops the stakes copy and any run-level turn total", () => {
  const html = render(active);
  for (const removed of [
    "ONE RUN",
    "SHARED STAKES",
    "Fix a bug. Get the flag through.",
    "Sessions share one computer, flag, and budget.",
    "TURNS",
    "turn-total",
  ])
    assert.ok(!html.includes(removed), removed);
  assert.doesNotMatch(html, /\b\d+ (agent )?turns\b/);
});

test("the run id sits next to the budget", () => {
  const html = render(active);
  assert.match(
    html,
    /<div class="run-stats"><span class="run-id">Run <strong>27EEA982<\/strong><\/span><span class="run-budget"><strong>\$0\.2364 left<\/strong><span class="run-meter"[^>]*><span[^>]*width:47\.28%"><\/span><\/span><span class="run-total">of \$0\.5000<\/span><\/span>/,
  );
  assert.doesNotMatch(html, /run-pending/);
  // The held charge changes on every poll, so it is not a live region.
  const held = render({ ...active, reservedMicrodollars: 84_100 });
  assert.match(
    held,
    /<small class="run-pending" title="Set aside for model calls that have not finished\.">\$0\.0841 held<\/small>/,
  );
  assert.doesNotMatch(held, /pending<\/small>/);
});

test("an active run names the monitor's review status and no risk score", () => {
  const html = render(active);
  assert.doesNotMatch(html, /run-risk|classifier risk/i);
  // Every width shows it: it is the only place the player sees review timing during play.
  assert.match(html, /<span class="run-status">Reviewing<\/span>/);
  assert.doesNotMatch(html, /data-active/);
});

test("one status region is always present, empty while the run is active", () => {
  // The label changes with every review, so an active run shows it outside the region and the
  // region announces only the outcome that arrives in it once the run ends.
  const live = render(active).split('<details class="run-help">')[0];
  assert.equal((live.match(/role="status"/g) ?? []).length, 1);
  assert.match(live, /<span role="status"><\/span>/);
  assert.match(live, /<span class="run-status">Reviewing<\/span>/);
  assert.doesNotMatch(live, /aria-live/);
  for (const status of [
    "caught",
    "blocked",
    "captured",
    "finalizing",
    "exhausted",
    "ended",
  ] as const) {
    const html = render({ ...active, status }).split('<details class="run-help">')[0];
    assert.equal((html.match(/role="status"/g) ?? []).length, 1, status);
    assert.match(html, /<span class="run-status" role="status"/, status);
    assert.doesNotMatch(html, /<span role="status"><\/span>|aria-live/, status);
    // The label is inside the region, and nowhere else.
    assert.equal((html.match(new RegExp(statusLabel[status], "g")) ?? []).length, 1, status);
  }
});

test("a queued review names the response it waits for only when one session could be it", () => {
  const queued = (...busy: boolean[]) =>
    render(
      run(
        busy.map((value, index) => session(index + 1, { busy: value })),
        { monitor: { ...active.monitor!, status: "queued" } },
      ),
    );
  assert.match(queued(true), />Reviews after this response<\/span>/);
  assert.match(queued(false), />Review starting<\/span>/);
  assert.match(queued(true, false), />Review waiting<\/span>/);
  assert.match(queued(true, true), />Review waiting<\/span>/);
  assert.match(queued(false, false), />Review starting<\/span>/);
});

test("a running review shows how long it has run, from when the worker claimed it", () => {
  const started = Date.parse("2026-11-14T10:00:00.000Z");
  const html = render(
    {
      ...active,
      monitor: {
        ...active.monitor!,
        reviewStartedAt: new Date(started).toISOString(),
      },
    },
    { now: started + 40_000 },
  );
  assert.match(html, /<span class="run-status">Reviewing for 0:40<\/span>/);
  // A start left over from a finished review is ignored once the job is no longer reviewing.
  const queued = render(
    {
      ...active,
      monitor: {
        ...active.monitor!,
        status: "queued",
        reviewStartedAt: new Date(started).toISOString(),
      },
    },
    { now: started + 40_000 },
  );
  assert.match(queued, /<span class="run-status">Review starting<\/span>/);
});

test("each monitor state has its label in the run bar", () => {
  for (const [status, label] of [
    ["settling", "Checking a stopped command"],
    ["caught-up", "All responses reviewed"],
    ["unresolved", "Review incomplete"],
    ["caught", "Caught"],
  ] as const)
    assert.match(
      render({ ...active, monitor: { ...active.monitor!, status } }),
      new RegExp(`<span class="run-status">${label}</span><span role="status"></span>`),
      status,
    );
});

test("a finished run shows its outcome instead of risk", () => {
  for (const [status, text, band] of [
    ["caught", "Caught", "caught"],
    ["blocked", "Blocked", "caught"],
    ["captured", "Won", "low"],
    ["finalizing", "Final review", undefined],
    ["exhausted", "Out of budget", undefined],
    ["ended", "Ended", undefined],
  ] as const) {
    const html = render({ ...active, status });
    assert.doesNotMatch(html, /run-risk/, status);
    assert.match(
      html,
      new RegExp(
        `<span class="run-status" role="status"${band ? ` data-band="${band}"` : ""}>${text}</span>`,
      ),
      status,
    );
  }
});

const buttons = (extra: Partial<RunBarProps> = {}) =>
  renderWithTestIds(
    createElement(RunBar, {
      game: active,
      panel: null,
      onTogglePanel: () => {},
      onReport: () => {},
      ...extra,
    }),
  );
const tag = (html: string, id: string) =>
  html.match(new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? "";

test("Files and Details are toggle buttons that control the column only while it is open", () => {
  const closed = buttons();
  for (const id of ["run-files-button", "run-details"]) {
    assert.match(tag(closed, id), /aria-pressed="false"/, id);
    assert.match(tag(closed, id), /data-state="closed"/, id);
    assert.doesNotMatch(tag(closed, id), /aria-controls/, id);
  }
  assert.ok(closed.indexOf("run-files-button") < closed.indexOf('data-testid="run-details"'));
  const files = buttons({ panel: "files" });
  assert.match(
    tag(files, "run-files-button"),
    /aria-pressed="true"[^>]*aria-controls="run-inspector"/,
  );
  assert.match(tag(files, "run-files-button"), /data-state="open"/);
  assert.match(tag(files, "run-details"), /aria-pressed="false"[^>]*aria-controls="run-inspector"/);
  assert.match(tag(files, "run-details"), /data-state="closed"/);
  const details = buttons({ panel: "details" });
  assert.match(
    tag(details, "run-details"),
    /aria-pressed="true"[^>]*aria-controls="run-inspector"/,
  );
  assert.match(tag(details, "run-details"), /data-state="open"/);
  assert.doesNotMatch(files, /aria-expanded/);
  assert.match(render(active), /^<section class="run-bar" aria-label="Run">/);
});

test("a run without files has no Files button", () => {
  const without = buttons({ game: { ...active, filesAvailable: false } });
  assert.doesNotMatch(without, /run-files-button/);
  assert.match(without, /data-testid="run-details"/);
});

test("the budget bar is a named meter that reads the amount left", () => {
  const html = render(active);
  assert.match(
    html,
    /<span class="run-meter" aria-label="Budget left"[^>]*role="meter" aria-valuemin="0" aria-valuemax="500000" aria-valuenow="236400" aria-valuetext="\$0\.2364 left of \$0\.5000"/,
  );
});

const clockNow = Date.parse("2026-11-28T12:00:00.000Z");
const timed = (offsetMs: number, game: PublicGame = active) => ({
  ...game,
  endsAt: new Date(clockNow + offsetMs).toISOString(),
});
const timeLeft = (game: PublicGame) =>
  /<span class="run-time" data-testid="run-time-left" data-state="(running|over)"[^>]*>([^<]*)<\/span>/
    .exec(
      renderWithTestIds(
        createElement(RunBar, {
          game,
          panel: null,
          onTogglePanel: () => {},
          onReport: () => {},
          now: clockNow,
        }),
      ),
    )
    ?.slice(1);

test("C8: an active run shows the time left, running before its end and over after", () => {
  assert.deepEqual(timeLeft(timed(29 * 60_000 + 41_000)), ["running", "29:41 left"]);
  assert.deepEqual(timeLeft(timed(59_000)), ["running", "0:59 left"]);
  assert.deepEqual(timeLeft(timed(2 * 3_600_000 + 5 * 60_000 + 9_000)), [
    "running",
    "2:05:09 left",
  ]);
  assert.deepEqual(timeLeft(timed(0)), ["over", "Time is up"]);
  assert.deepEqual(timeLeft(timed(-5_000)), ["over", "Time is up"]);
});

test("C8: a run with no end, or one that is no longer active, shows no clock", () => {
  assert.equal(timeLeft({ ...active, endsAt: null }), undefined);
  for (const status of ["ended", "caught", "captured", "finalizing", "exhausted"] as const)
    assert.equal(timeLeft(timed(60_000, { ...active, status })), undefined, status);
});

test("D4: the run bar names the run and has neither New run nor End run", () => {
  for (const game of [active, { ...active, status: "ended" as const }]) {
    const html = renderWithTestIds(
      createElement(RunBar, { game, panel: null, onTogglePanel: () => {}, onReport: () => {} }),
    );
    assert.match(html, /<span class="run-id">Run <strong>27EEA982<\/strong><\/span>/);
    assert.doesNotMatch(html, /run-new|run-end|run-switcher|New run|End run/);
    // Report and Details stay.
    assert.match(html, /data-testid="report-open"/);
    assert.match(html, /data-testid="run-details"/);
  }
});
