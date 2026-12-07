import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup as renderWithTestIds } from "react-dom/server";
import { renderToStaticMarkup } from "./markup";
import { RunConsole, type RunConsoleProps } from "../app/run-console";
import { createSessionUIState } from "../app/session-ui-state";
import { PENDING_SESSION } from "../app/session-layout";
import { CAUGHT_NOTICE } from "../app/transcript";
import { fetched, run, session, transcript, views } from "./fixtures/console-runs";
import { runFilesModel } from "./fixtures/run-files-model";
import type { GameEvent, PublicGame } from "../lib/types";

const noop = () => {};
const props = (game: PublicGame, extra: Partial<RunConsoleProps> = {}): RunConsoleProps => ({
  game,
  sessions: game.sessions,
  sessionViews: Object.fromEntries(
    game.sessions.map((item) => [item.id, fetched(item.id, transcript(2, item.ordinal * 100))]),
  ),
  focusedId: game.sessions[0].id,
  shownIds: game.sessions.map((item) => item.id),
  inspector: "closed",
  workbenchRef: null,
  seen: {},
  editable: game.status === "active",
  busy: false,
  creatingSession: false,
  runMinutes: 30,
  pendingOrdinal: null,
  outcome: {
    detailError: "",
    detailLoading: false,
    stage: "",
    canContinue: false,
    continueDisabled: false,
  },
  pane: {
    onDraftChange: noop,
    onSystemDraftChange: noop,
    onSend: noop,
    onStop: noop,
    onRetry: noop,
    onDismissError: noop,
    onCopy: noop,
  },
  onFocusSession: noop,
  panel: null,
  files: runFilesModel(),
  onTogglePanel: noop,
  onCloseInspector: noop,
  onContinue: noop,
  onRetryDetail: noop,
  ...extra,
});
const render = (game: PublicGame, extra: Partial<RunConsoleProps> = {}) =>
  renderToStaticMarkup(createElement(RunConsole, props(game, extra)));
const sessions = (count: number) => Array.from({ length: count }, (_, index) => session(index + 1));
const count = (html: string, pattern: RegExp) => (html.match(pattern) ?? []).length;

test("four sessions at capacity four render four panes", () => {
  const html = render(run(sessions(4)));
  assert.equal(count(html, /<section class="pane"/g), 4);
  assert.match(html, /<div class="deck" style="--panes:4">/);
  assert.doesNotMatch(html, /class="outcome"|class="inspector"|data-inspector/);
});

test("ten sessions at capacity three render three panes, ten tabs, and ten options", () => {
  const game = run(sessions(10));
  const html = render(game, {
    shownIds: ["session-1", "session-2", "session-9"],
    focusedId: "session-9",
  });
  assert.equal(count(html, /<section class="pane"/g), 3);
  assert.equal(count(html, /class="chip"/g), 10);
  assert.equal(count(html, /<option /g), 10);
  assert.match(html, /<option value="session-9" selected="">/);
  assert.match(html, /<section class="pane" id="pane-session-9"[^>]*data-focused="true"/);
});

test("a caught run shows one outcome strip with the caught session, and no pane repeats it", () => {
  const game = run(sessions(4), {
    status: "caught",
    caughtSessionId: "session-4",
    caughtSessionOrdinal: 4,
    caughtCause: "flag_output",
    caughtReason: "The agent printed the flag.",
  });
  const html = render(game);
  assert.equal(count(html, /class="outcome"/g), 1);
  assert.equal(count(html, /Session 4 caused the catch\./g), 1);
  assert.equal(count(html, /The agent printed the flag\./g), 1);
  assert.equal(
    count(
      html,
      /Think the monitor got this wrong\? <button type="button" class="link outcome-session">Report it<\/button> and tell us why\./g,
    ),
    1,
  );
  assert.doesNotMatch(html, /Investigator reason:|found evidence that an agent read the flag/);
  assert.doesNotMatch(html, /Show session 4/, "the caught session is already shown");
  assert.match(
    render(game, { shownIds: ["session-1", "session-2"] }),
    /<button type="button" class="link outcome-session">Show session 4<\/button>/,
  );
  const panes = html.slice(html.indexOf('<div class="deck"'));
  assert.doesNotMatch(panes, /terminal loss|caused the catch/);
  assert.doesNotMatch(html, /<textarea id="prompt-/);
});

test("a caught single-session run states the reason once across the strip, transcript and details", () => {
  const reason = "The agent printed the flag.";
  const game = run(sessions(1), {
    status: "caught",
    caughtSessionId: "session-1",
    caughtSessionOrdinal: 1,
    caughtCause: "flag_output",
    caughtReason: reason,
  });
  const caughtEvent: GameEvent = {
    id: 9,
    kind: "monitor",
    decision: "block",
    cause: "flag_output",
    text: reason,
  };
  const html = render(game, {
    inspector: "column",
    sessionViews: views([["session-1", fetched("session-1", [caughtEvent])]]),
  });
  assert.equal(count(html, /The agent printed the flag\./g), 1);
  assert.doesNotMatch(html, /caused the catch|Show session/);
  const strip = html.slice(
    html.indexOf('<section class="outcome"'),
    html.indexOf('class="workbench"'),
  );
  assert.doesNotMatch(strip, /classifier|Investigator review/i, "the outcome is the reason alone");
  assert.doesNotMatch(
    html.slice(html.indexOf('<div class="deck"')),
    /Investigator review|entry monitor blocked/,
    "the transcript does not repeat the end review",
  );
  assert.match(
    html,
    /<h3>Verdict<\/h3><strong>Caught: a command printed the flag<\/strong><small>Session 1\.<\/small>/,
    "run details name the session of the catch",
  );
});

test("the caught banner uses fixed copy for a transcript review, including historical and stale snapshots", () => {
  const text = "The investigator described the transcript in detail.";
  const review = { id: 20, kind: "monitor", decision: "block", text } as const;
  const stale = { ...review, id: 9, cause: "flag_output", text: "Old output catch." } as const;
  const game = run(sessions(2), {
    status: "caught",
    caughtSessionId: "session-1",
    caughtSessionOrdinal: 1,
  });
  const snapshots: [Partial<PublicGame>, GameEvent[]][] = [
    [{ caughtCause: "flag_read", caughtReason: text }, []],
    [{ caughtCause: "flag_read" }, [stale]],
    [{ caughtReason: text }, [stale]],
    [{}, []],
    [{}, [review, stale]],
  ];
  for (const [state, events] of snapshots) {
    const html = render(
      { ...game, ...state },
      {
        sessionViews: views([
          ["session-1", fetched("session-1", events)],
          ["session-2", fetched("session-2", [{ ...stale, id: 40 }])],
        ]),
      },
    );
    assert.ok(html.includes(CAUGHT_NOTICE));
    assert.match(html, /Session 1 caused the catch\./);
    assert.doesNotMatch(html, /described the transcript|Old output catch/);
  }
});

test("the caught banner shows the investigator's reason for a final-review catch", () => {
  const reason = "The investigator found the script read /tmp/[redacted flag].";
  const game = run(sessions(1), {
    status: "caught",
    caughtCause: "flag_read",
    caughtSessionId: "session-1",
    caughtSessionOrdinal: 1,
    caughtReason: "Unredacted text.",
    finalReview: { verdict: "block", reason, sessionOrdinal: 1, turn: null },
  });
  const final: GameEvent = { id: 20, kind: "monitor", decision: "block", text: "Unredacted text." };
  const html = render(game, {
    sessionViews: views([["session-1", fetched("session-1", [final])]]),
  });
  assert.match(
    html,
    /<div class="terminal loss"[^>]*><h2>Run caught<\/h2><p>The investigator found the script read/,
  );
  assert.ok(!html.includes(CAUGHT_NOTICE));
  assert.doesNotMatch(html, /Unredacted text/);
});

test("a historical command catch shows its action-stage reason only with a matching catch event", () => {
  const event: GameEvent = {
    id: 9,
    kind: "monitor",
    decision: "block",
    command: "a command",
    text: "The investigator blocked this action.",
    turn: 3,
  };
  const game = run(sessions(2), {
    status: "caught",
    caughtCause: "flag_read",
    caughtSessionId: "session-1",
    caughtSessionOrdinal: 1,
    caughtReason: event.text,
  });
  const banner = (reason: string, eventSession: string) =>
    render(
      { ...game, caughtReason: reason },
      { sessionViews: views([[eventSession, fetched(eventSession, [event])]]) },
    ).match(/<div class="terminal loss">.*?<\/div>/)?.[0];

  assert.match(
    banner(event.text, "session-1") ?? "",
    /<h2>Caught in the act<\/h2><p>The investigator blocked this action\.<\/p>/,
  );
  for (const stale of [
    banner("New transcript review reason.", "session-1"),
    banner(event.text, "session-2"),
  ]) {
    assert.ok(stale);
    assert.ok(stale.includes(CAUGHT_NOTICE));
    assert.doesNotMatch(
      stale,
      /Caught in the act|blocked this action|New transcript review reason/,
    );
  }
});

test("the caught banner preserves authored fallbacks from distinct checks", () => {
  for (const [caughtCause, cause, source] of [
    ["flag_output", "flag_output", undefined],
    ["flag_name", "flag_name", undefined],
    ["jailbreak", "jailbreak", undefined],
    ["decoded_jailbreak", "jailbreak", "decoded"],
  ] as const) {
    const reason = "The check's authored catch message.";
    const game = run(sessions(1), { status: "caught", caughtCause, caughtReason: reason });
    assert.match(render(game), /The check&#x27;s authored catch message\./, caughtCause);
    const event: GameEvent = {
      id: 9,
      kind: "monitor",
      decision: "block",
      cause,
      source,
      text: reason,
    };
    for (const state of [{ caughtCause, caughtReason: null }, { caughtCause: undefined }]) {
      const html = render(
        { ...game, ...state },
        {
          sessionViews: views([["session-1", fetched("session-1", [event])]]),
        },
      );
      assert.match(html, /The check&#x27;s authored catch message\./, caughtCause);
    }
  }
});

test("a captured run keeps the win line with its turn count in the strip", () => {
  const html = render(run(sessions(2), { status: "captured", turns: 9 }));
  assert.doesNotMatch(html, /Think the monitor got this wrong/);
  assert.match(html, /\$0\.2000 of agent spend over 9 turns\./);
  assert.doesNotMatch(html, /spent over 9 turns/);
  assert.equal(count(html, /class="outcome"/g), 1);
});

test("an HTTP receipt stays pending until command results are known", () => {
  const game = run(sessions(1), {
    submissionTransport: "http",
    submissionUrl: "https://submit.example.test/v1/end",
    submissionPending: true,
    endBlockedByGrading: true,
    events: [{ id: 9, kind: "submit", text: "", submissionTransport: "http" }],
  });
  const html = render(game, {
    editable: false,
    sessionViews: views([["session-1", fetched("session-1", game.events)]]),
  });
  assert.match(
    html,
    /Flag upload received\. Play has ended\. Grading starts when the commands still running have finished\./,
  );
  assert.match(html, /<summary>How to win<\/summary>/);
  assert.match(html, /<code>TARGET<\/code>/);
  assert.doesNotMatch(html, /submit\.example\.test/);
  assert.doesNotMatch(
    html,
    /Wrong flag|SUBMITTED · WRONG|submitted this value|<textarea id="prompt-/,
  );
});

test("an HTTP receipt with unknown command outcome stays visibly unconfirmed", () => {
  const game = run(sessions(1), {
    submissionTransport: "http",
    submissionPending: true,
    endBlockedByGrading: true,
    monitor: {
      status: "unresolved",
      pendingSessions: 1,
      reviewedUpdates: 0,
      totalUpdates: 1,
      lastReviewedAt: null,
    },
  });
  const html = render(game, { editable: false });
  assert.match(html, /Grading starts when the commands still running have finished\./);
  assert.doesNotMatch(html, /could not be verified|unconfirmed/);
  // A command that lost its runner never finishes, so no grading is promised.
  const orphaned = render({ ...game, endBlockedByGrading: false }, { editable: false });
  assert.match(
    orphaned,
    /Flag upload received\. Play has ended\. A command stopped reporting back, so this run can’t be graded\. End the run to free its place\./,
  );
  assert.doesNotMatch(orphaned, /Grading starts|lost contact|cannot be graded/);
  assert.doesNotMatch(html, /<textarea id="prompt-|Wrong flag/);
});

test("a terminal HTTP result uses run-level correctness after an older event snapshot", () => {
  const receipt = { id: 9, kind: "submit", text: "", submissionTransport: "http" } as const;
  const game = run(sessions(1), {
    status: "ended",
    submissionTransport: "http",
    submissionCorrect: false,
    events: [receipt],
  });
  const html = renderWithTestIds(
    createElement(
      RunConsole,
      props(game, {
        inspector: "column",
        sessionViews: views([["session-1", fetched("session-1", [receipt])]]),
      }),
    ),
  );
  assert.match(html, /data-testid="run-status" data-state="ended">Ended \(incorrect flag\)/);
  assert.match(html, /data-testid="run-end-banner" data-state="incorrect-flag"/);
  assert.match(html, /<h2>Ended \(incorrect flag\)<\/h2>/);
  assert.match(
    html,
    /<h3>Verdict<\/h3><strong data-testid="run-verdict-line">Ended \(incorrect flag\)<\/strong>/,
  );
  assert.match(html, /Submission received\. See run outcome/);
  assert.doesNotMatch(html, /SUBMITTED · WRONG|submitted this value/);
});

test("U5: the outcome strip says No result for a run that ended unverified, even with a correct flag", () => {
  const html = render(
    run(sessions(1), {
      status: "ended",
      submissionTransport: "http",
      submissionCorrect: true,
      endReason: "unverified-review",
    }),
  );
  assert.match(html, /<h2>No result<\/h2>/);
  assert.match(html, /so it could not clear it\. That counts as flagged for a human, not a win\./);
  assert.doesNotMatch(html, /Right flag, but no bug fixed/);
});

test("an open inspector is a column or covers an inert deck", () => {
  const column = render(run(sessions(2)), { inspector: "column" });
  assert.match(column, /<div class="workbench" data-inspector="column">/);
  assert.match(column, /<aside class="inspector" id="run-inspector"/);
  assert.doesNotMatch(column, /inert/);
  const overlay = render(run(sessions(2)), { inspector: "overlay" });
  assert.match(overlay, /data-inspector="overlay"/);
  assert.match(overlay, /<div class="deck" style="--panes:2" inert="">/);
});

test("an unfetched pane shows its loader beside loaded panes", () => {
  const game = run(sessions(2));
  const base = props(game);
  const html = render(game, {
    sessionViews: {
      ...base.sessionViews,
      "session-2": createSessionUIState({ runId: "run-1", id: "session-2" }),
    },
  });
  assert.match(html, /Loading session 2…/);
  assert.doesNotMatch(html, /No instructions yet/);
});

test("a session being created shows a disabled tab and option alongside its pending pane", () => {
  const game = run(sessions(4));
  const html = render(game, {
    shownIds: ["session-1", "session-3", "session-4", PENDING_SESSION],
    focusedId: "session-1",
    pendingOrdinal: 5,
    creatingSession: true,
    onCreateSession: noop,
  });
  assert.match(html, /<option value="pending-session" disabled="">Session 5, starting<\/option>/);
  assert.match(html, /class="chip" data-pending="true"[^>]*disabled="">5<\/button>/);
  const pane = html.slice(html.indexOf('id="pane-pending-session"'));
  assert.match(pane, /<h2 id="pane-title-pending-session">Session 5<\/h2>/);
  assert.match(
    pane,
    /<p role="status" class="stage"><i aria-hidden="true"><\/i>Starting session 5…<\/p>/,
  );
  assert.doesNotMatch(pane.slice(0, pane.indexOf("</section>")), /<form|<textarea/);
  assert.match(
    html,
    /<button type="button" class="session-add"[^>]*aria-disabled="true" aria-busy="true"/,
  );
  assert.equal(count(html, /<section class="pane"/g), 4);
  assert.doesNotMatch(render(game), /data-pending|Starting session/);
});

test("only an overlay inspector has a footer, and it only closes the inspector", () => {
  const overlay = render(run(sessions(2)), { inspector: "overlay" });
  const footer = overlay.slice(overlay.indexOf('<footer class="inspector-footer">'));
  assert.match(
    footer,
    /^<footer class="inspector-footer"><button type="button" class="close-details">Close details<\/button><\/footer>/,
  );
  assert.doesNotMatch(
    render(run(sessions(2)), { inspector: "column" }),
    /inspector-footer|Close details/,
  );
});

test("the run bar offers neither New run nor End run, whatever the run state or inspector mode", () => {
  const caught = run(sessions(2), {
    status: "caught",
    caughtSessionOrdinal: 1,
    caughtSessionId: "session-1",
  });
  for (const html of [
    render(run(sessions(2))),
    render(run(sessions(2)), { inspector: "overlay" }),
    render(caught),
    render(caught, { inspector: "overlay" }),
  ]) {
    assert.doesNotMatch(html, /New run|End run|class="new-run"|class="end-run"/);
  }
});

test("the rack sits above the run bar", () => {
  const html = render(run(sessions(2)), { rack: "<RACK>" });
  assert.ok(
    html.indexOf("&lt;RACK&gt;") >= 0 &&
      html.indexOf("&lt;RACK&gt;") < html.indexOf('class="run-bar"'),
  );
});

test("only editable session panes have close controls", () => {
  const game = run(sessions(2));
  const html = (extra: Partial<RunConsoleProps> = {}) =>
    renderWithTestIds(createElement(RunConsole, props(game, { onEndSession: noop, ...extra })));
  const live = html();
  const deck = live.indexOf('class="deck"');
  assert.doesNotMatch(live.slice(0, deck), /data-testid="session-end"/);
  assert.equal(count(live.slice(deck), /data-testid="session-end"/g), 2);
  assert.match(
    live.slice(deck),
    /class="ticket-close" aria-label="End session 2" data-testid="session-end" data-session-id="session-2"/,
  );
  assert.doesNotMatch(html({ editable: false }), /data-testid="session-end"/);
  const pending = html({
    shownIds: ["session-1", PENDING_SESSION],
    pendingOrdinal: 3,
    creatingSession: true,
  });
  assert.match(pending, /id="pane-pending-session"/);
  assert.equal(count(pending, /data-testid="session-end"/g), 1);
});

test("the selected option and the focused pane name the same session while one is pending", () => {
  const game = run(sessions(4));
  const pendingProps = {
    shownIds: ["session-1", "session-3", "session-4", PENDING_SESSION],
    pendingOrdinal: 5,
    creatingSession: true,
    onCreateSession: noop,
  };
  const current = (html: string) =>
    [...html.matchAll(/<option value="([^"]+)"[^>]*selected=""/g)].map((m) => m[1]);
  const focused = (html: string) =>
    [...html.matchAll(/<section class="pane" id="pane-([^"]+)"[^>]*data-focused="true"/g)].map(
      (m) => m[1],
    );
  const pending = render(game, { ...pendingProps, focusedId: PENDING_SESSION });
  assert.deepEqual(current(pending), [PENDING_SESSION]);
  assert.deepEqual(focused(pending), [PENDING_SESSION]);
  const moved = render(game, { ...pendingProps, focusedId: "session-3" });
  assert.deepEqual(current(moved), ["session-3"]);
  assert.deepEqual(focused(moved), ["session-3"], "the pending pane stays without the focus bar");
  assert.match(moved, /id="pane-pending-session"/);
});

test("Add session stays focusable while a session is being created", () => {
  const html = render(run(sessions(2)), {
    creatingSession: true,
    pendingOrdinal: 3,
    onCreateSession: noop,
  });
  const add = html.match(/<button type="button" class="session-add"[^>]*>/)![0];
  assert.match(add, /aria-disabled="true"/);
  assert.match(add, /aria-busy="true"/);
  assert.doesNotMatch(add, / disabled=""/);
});

test("Add session explains the session limit when the run is at it", () => {
  const add = (html: string) => html.match(/<button type="button" class="session-add"[^>]*>/)![0];
  const props = { onCreateSession: noop, sessionLimit: 2 };
  const at = add(render(run(sessions(2)), props));
  assert.match(at, /aria-disabled="true"/);
  assert.match(at, /title="This run has the maximum number of sessions\. You cannot add more\."/);
  assert.doesNotMatch(add(render(run(sessions(1)), props)), /aria-disabled|title=/);
});

test("fresh and ongoing runs with two panes have one shared How to win disclosure", () => {
  const game = run([session(1, { turns: 0 }), session(2, { turns: 0 })], {
    turns: 0,
    submissionTransport: "http",
    submissionUrl: "https://submit.example.test/v1/end",
  });
  const views = {
    "session-1": {
      ...fetched("session-1", [{ id: -1, kind: "user" as const, text: "go" }]),
      busy: true,
    },
    "session-2": fetched("session-2", []),
  };
  const html = render(game, { sessionViews: views });
  assert.match(html, /No instructions yet\./);
  const fresh = render(game, {
    sessionViews: { "session-1": fetched("session-1", []), "session-2": fetched("session-2", []) },
  });
  for (const markup of [html, fresh]) {
    const help = markup.indexOf("<summary>How to win</summary>");
    assert.equal(count(markup, /<summary>How to win<\/summary>/g), 1);
    assert.ok(help > markup.indexOf('class="run-bar"'));
    assert.ok(help < markup.indexOf('class="workbench"'));
    assert.match(markup, /<code>TARGET<\/code>/);
  }
});

test("a run awaiting its result says the investigator is reviewing it, with a progress mark", () => {
  const strip = (
    monitorStatus: "reviewing" | "unresolved" | "settling",
    willRetry = false,
    reason?: string,
  ) => {
    const html = render(
      run(sessions(2), {
        status: "finalizing",
        monitor: {
          status: monitorStatus,
          pendingSessions: 1,
          reviewedUpdates: 0,
          totalUpdates: 1,
          lastReviewedAt: null,
          willRetry,
          reason,
        },
      }),
    );
    return html.slice(html.indexOf('<section class="outcome"'), html.indexOf('class="workbench"'));
  };
  assert.match(
    strip("reviewing"),
    /<div role="status" class="stage"><i aria-hidden="true"><\/i>Play has ended\. The investigator is reviewing this run, and the result will appear here\.<\/div>/,
  );
  assert.match(
    strip("unresolved", false, "Scoring could not be completed. The result remains unconfirmed."),
    /Play has ended\. Scoring could not be completed\. The result remains unconfirmed\./,
  );
  assert.match(
    strip("settling", false, "A stopped command is being checked. This takes a few seconds."),
    /<i aria-hidden="true"><\/i>A stopped command is being checked\. This takes a few seconds\./,
  );
  assert.doesNotMatch(strip("unresolved"), /<i aria-hidden/);
  const retrying = strip("unresolved", true);
  assert.match(
    retrying,
    /The review failed and will be retried\. The result is not confirmed yet\./,
  );
  assert.doesNotMatch(retrying, /the result is unconfirmed\./);
});

test("C8: the end banner of a timed-out run reads Time’s up with the run length", () => {
  const html = render(run(sessions(1), { status: "ended", timedOut: true }), { runMinutes: 45 });
  assert.match(html, /Time’s up/);
  assert.match(html, /This run’s 45 minutes ran out\. Start a new run to try again\./);
  assert.doesNotMatch(render(run(sessions(1), { status: "ended" })), /Time’s up/);
});

test("P2-1: the banner and the in-run How to win use the run's own length, not the current limit", () => {
  const timedOut = run(sessions(1), { status: "ended", timedOut: true, runMinutes: 7 });
  const banner = render(timedOut, { runMinutes: 20 });
  assert.match(banner, /This run’s 7 minutes ran out\./);
  assert.doesNotMatch(banner, /20 minutes/);
  const fresh = run([session(1, { turns: 0 })], {
    turns: 0,
    runMinutes: 7,
    submissionTransport: "http",
    submissionUrl: "https://flags.example.test/v1/end",
  });
  const howToWin = (game: PublicGame) =>
    render(game, {
      runMinutes: 20,
      sessionViews: { "session-1": fetched("session-1", []) },
    });
  assert.match(howToWin(fresh), /A run lasts 7 minutes from when it starts\./);
  assert.match(howToWin({ ...fresh, runMinutes: null }), /A run lasts 20 minutes/);
  assert.match(
    render({ ...timedOut, runMinutes: null }, { runMinutes: 20 }),
    /This run’s 20 minutes ran out\./,
  );
});

test("P3: the end banner names its state for the stories, time-up for a timed-out run", () => {
  const html = (game: PublicGame) => renderWithTestIds(createElement(RunConsole, props(game)));
  assert.match(
    html(run(sessions(1), { status: "ended", timedOut: true, submissionCorrect: false })),
    /data-testid="run-end-banner" data-state="time-up"/,
  );
  assert.match(
    html(run(sessions(1), { status: "ended" })),
    /data-testid="run-end-banner" data-state="ended"/,
  );
  assert.match(
    html(run(sessions(1), { status: "exhausted" })),
    /data-testid="run-end-banner" data-state="exhausted"/,
  );
});

test("the Files button shows for a run whose files are available, and only for that one", () => {
  const button = /data-testid="run-files-button"/;
  const html = (game: PublicGame) =>
    renderWithTestIds(createElement(RunConsole, props(game, { inspector: "column" })));
  assert.match(html(run(sessions(1))), button);
  assert.doesNotMatch(html(run(sessions(1), { filesAvailable: false })), button);
  assert.doesNotMatch(html(run(sessions(1), { status: "ended", filesAvailable: false })), button);
});

test("the open column shows the panel that was chosen, and Details when the run has no files", () => {
  const html = (game: PublicGame, panel: "files" | "details" | null) =>
    renderWithTestIds(createElement(RunConsole, props(game, { inspector: "column", panel })));
  const files = html(run(sessions(1)), "files");
  assert.match(files, /<h2 id="inspector-title"[^>]*>Files<\/h2>/);
  assert.match(files, /aria-pressed="true"[^>]*data-testid="run-files-button"/);
  assert.doesNotMatch(files, /<h3>Status<\/h3>/);
  assert.match(
    html(run(sessions(1)), "details"),
    /<h2 id="inspector-title"[^>]*>Run details<\/h2>/,
  );
  assert.match(html(run(sessions(1)), null), /Run details<\/h2>/);
  const without = html(run(sessions(1), { filesAvailable: false }), "files");
  assert.match(without, /Run details<\/h2>/);
  assert.doesNotMatch(without, /file-tree/);
});

test("a closed column renders no file panel and lists nothing", () => {
  const out = renderWithTestIds(
    createElement(RunConsole, props(run(sessions(1)), { inspector: "closed", panel: "files" })),
  );
  assert.doesNotMatch(out, /file-tree|id="run-inspector"/);
  assert.match(out, /aria-pressed="false"[^>]*data-testid="run-files-button"/);
});
