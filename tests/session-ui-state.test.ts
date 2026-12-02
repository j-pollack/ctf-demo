import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applySessionSnapshot,
  createSessionUIState,
  applyRunSessions,
  applyStreamDelta,
  applyStreamEvent,
  applyStreamStage,
  isCurrentSessionCreateFence,
  isTerminalRunStatus,
  keepSelectedSessionProjection,
  mergeSessionEvent,
  newSessionView,
  pickSession,
  projectSelectedSession,
  readSessionBusy,
  restoreDraft,
  runHasStarted,
  sessionLoading,
  setSessionBusy,
  stopSessions,
  type SessionUIMap,
} from "../app/session-ui-state";
import type { GameEvent } from "../lib/types";

const user = (id: number): GameEvent => ({ id, kind: "user", text: `turn ${id}` });
const initial = (): SessionUIMap => ({
  alpha: createSessionUIState({ runId: "run-1", id: "alpha", events: [user(1)] }),
  beta: createSessionUIState({ runId: "run-1", id: "beta", events: [user(2)] }),
});

test("only the statuses a run ends in are terminal", () => {
  assert.equal(isTerminalRunStatus("caught"), true);
  assert.equal(isTerminalRunStatus("finalizing"), false);
  assert.equal(isTerminalRunStatus("active"), false);
});

test("a delayed session-create response is fenced after logout, account change, run replacement, or retry", () => {
  const origin = { request: 4, owner: "alice", epoch: 8, runId: "run-a" };
  assert.equal(isCurrentSessionCreateFence(origin, { ...origin }), true);
  assert.equal(
    isCurrentSessionCreateFence(origin, { ...origin, owner: undefined, epoch: 9 }),
    false,
    "logout invalidates the owner and account epoch",
  );
  assert.equal(
    isCurrentSessionCreateFence(origin, { ...origin, runId: "run-b" }),
    false,
    "replacing the run invalidates the origin",
  );
  assert.equal(
    isCurrentSessionCreateFence(origin, { ...origin, request: 5 }),
    false,
    "a newer create request invalidates an older response",
  );
});

test("switching the selected session leaves its sibling stream and draft intact", () => {
  const started = {
    ...initial(),
    alpha: {
      ...createSessionUIState({ runId: "run-1", id: "alpha", events: [user(1)] }),
      draft: "finish the fix",
    },
  };
  const alphaStreaming = setSessionBusy(started, "alpha", true, "Agent thinking");
  const bothStreaming = setSessionBusy(alphaStreaming, "beta", true, "Reviewing command");
  const afterSwitch = setSessionBusy(bothStreaming, "beta", false, "");
  assert.equal(afterSwitch.alpha.busy, true);
  assert.equal(afterSwitch.alpha.stage, "Agent thinking");
  assert.equal(afterSwitch.alpha.draft, "finish the fix");
  assert.equal(afterSwitch.beta.busy, false);
  assert.equal(afterSwitch.beta.stage, "");
  assert.deepEqual(
    afterSwitch.alpha.events.map((event) => event.id),
    [1],
  );
});

test("SSE event merging does not advance the confirmed fetch cursor", () => {
  const state = initial();
  const streamed = mergeSessionEvent(state, "alpha", { id: 8, kind: "agent", text: "live" });
  assert.equal(streamed.alpha.cursor, 1);
  assert.deepEqual(
    streamed.alpha.events.map((event) => event.id),
    [1, 8],
  );
  const fetched = applySessionSnapshot(streamed, "alpha", [user(8)], 8);
  assert.equal(fetched.alpha.cursor, 8);
  assert.deepEqual(
    fetched.alpha.events.map((event) => event.id),
    [1, 8],
  );
});

test("a persisted instruction replaces its optimistic entry in the same session", () => {
  const state = {
    alpha: {
      ...createSessionUIState({ runId: "run-1", id: "alpha", events: [user(1)] }),
      events: [user(1), { id: -1, kind: "user" as const, text: "go" }],
    },
  };
  const merged = mergeSessionEvent(state, "alpha", { id: 2, kind: "user", text: "go" });
  assert.deepEqual(
    merged.alpha.events.map((event) => event.id),
    [1, 2],
  );
});

test("a read that shows a working session ended at its time limit leaves it to the run frames", () => {
  const timeout: GameEvent = {
    id: 2,
    kind: "error",
    text: "out of time",
    resumable: true,
    autoContinue: true,
  };
  const working = mergeSessionEvent(alphaBusy(), "alpha", timeout);
  assert.equal(
    readSessionBusy(working.alpha, false, "active"),
    true,
    "a read cannot see that the server is about to continue it",
  );
  assert.equal(readSessionBusy(working.alpha, false, "ended"), false);
  const answered = mergeSessionEvent(alphaBusy(), "alpha", { ...timeout, autoContinue: undefined });
  assert.equal(readSessionBusy(answered.alpha, false, "active"), false, "nothing continues it");
  assert.equal(readSessionBusy(alphaBusy().alpha, false, "active"), false, "its reply ended it");
  const idle = mergeSessionEvent(initial(), "alpha", timeout);
  assert.equal(readSessionBusy(idle.alpha, false, "active"), false, "the run frames ended it");
  assert.equal(readSessionBusy(idle.alpha, true, "active"), true);
  assert.equal(readSessionBusy({ ...idle.alpha, unconfirmed: true }, false, "ended"), true);
  assert.equal(readSessionBusy(undefined, false, "active"), false);
});

test("a stopping session stays stopping until a snapshot or the run's state says idle", () => {
  const working = setSessionBusy(initial(), "alpha", true, "Agent thinking");
  const pressed = { ...working, alpha: { ...working.alpha, stopping: true } };
  const polledBusy = setSessionBusy(pressed, "alpha", true, pressed.alpha.stage);
  assert.equal(polledBusy.alpha.stopping, true, "a read that still sees it running keeps it");
  const polledIdle = setSessionBusy(polledBusy, "alpha", false, polledBusy.alpha.stage);
  assert.equal(polledIdle.alpha.busy, false);
  assert.equal(polledIdle.alpha.stopping, false);
  assert.equal(
    polledIdle.alpha.stage,
    "",
    "an idle session shows no stage, even when a read passes the old one",
  );
});

const alphaBusy = (): SessionUIMap => setSessionBusy(initial(), "alpha", true, "Agent thinking");
const turn = (id: number, kind: "agent" | "error" | "user" | "tool"): GameEvent => ({
  id,
  kind,
  text: `${kind} ${id}`,
});

test("live text applies rows in order and drops a replay", () => {
  let state = applyStreamDelta(alphaBusy(), "alpha", 5, { text: "Hel" });
  state = applyStreamDelta(state, "alpha", 6, { text: "lo", calls: [{ index: 0, name: "run" }] });
  assert.equal(state.alpha.live?.text, "Hello");
  assert.deepEqual(state.alpha.live?.calls, [{ name: "run", args: "" }]);
  assert.equal(state.alpha.deltaCursor, 6);
  // A reconnect replays what the page already applied: nothing is added twice.
  const replayed = applyStreamDelta(
    applyStreamDelta(state, "alpha", 5, { text: "Hel" }),
    "alpha",
    6,
    {
      text: "lo",
    },
  );
  assert.equal(replayed, state);
  assert.equal(applyStreamStage(state, "alpha", 6, "Running command"), state);
  const staged = applyStreamStage(state, "alpha", 7, "Running command");
  assert.equal(staged.alpha.stage, "Running command");
  assert.equal(staged.alpha.deltaCursor, 7);
});

test("live text of a session that is not working, or that this page does not hold, is dropped", () => {
  const idle = initial();
  assert.equal(applyStreamDelta(idle, "alpha", 1, { text: "stale" }), idle);
  assert.equal(applyStreamStage(idle, "alpha", 1, "Agent thinking"), idle);
  const working = alphaBusy();
  assert.equal(applyStreamDelta(working, "unknown", 1, { text: "x" }), working);
});

test("a saved agent or error event clears live text only the first time this page sees it", () => {
  const streaming = applyStreamDelta(alphaBusy(), "alpha", 1, { text: "partial" });
  // An event this page already holds, replayed on reconnect, leaves the next message's text alone.
  const held = {
    ...streaming,
    alpha: { ...streaming.alpha, events: [...streaming.alpha.events, turn(3, "agent")] },
  };
  const replayed = applyStreamEvent(held, "alpha", turn(3, "agent"));
  assert.equal(replayed.alpha.live?.text, "partial");
  // A new agent event replaces the live text, and so does a new error.
  assert.equal(applyStreamEvent(streaming, "alpha", turn(4, "agent")).alpha.live, undefined);
  assert.equal(applyStreamEvent(streaming, "alpha", turn(5, "error")).alpha.live, undefined);
  // Other events leave it alone, and are merged in order.
  const tool = applyStreamEvent(streaming, "alpha", turn(6, "tool"));
  assert.equal(tool.alpha.live?.text, "partial");
  assert.deepEqual(
    tool.alpha.events.map((event) => event.id),
    [1, 6],
  );
  assert.equal(applyStreamEvent(streaming, "nobody", turn(7, "agent")), streaming);
});

test("the run's state sets which sessions work and which wait for the server", () => {
  const streaming = applyStreamDelta(alphaBusy(), "alpha", 1, { text: "partial" });
  const waiting = applyRunSessions(streaming, [
    { id: "alpha", busy: false, due: true },
    { id: "beta", busy: false, due: false },
    { id: "gone", busy: true, due: false },
  ]);
  assert.deepEqual(
    [waiting.alpha.busy, waiting.alpha.due, waiting.alpha.stage, waiting.alpha.live],
    [false, true, "", undefined],
  );
  assert.equal(waiting.beta, streaming.beta, "an unchanged session is the same object");
  const claimed = applyRunSessions(waiting, [{ id: "alpha", busy: true, due: false }]);
  assert.deepEqual([claimed.alpha.busy, claimed.alpha.due], [true, false]);
});

test("Stop ends when the run shows the session neither working nor waiting", () => {
  const pressed = {
    ...alphaBusy(),
    alpha: { ...alphaBusy().alpha, stopping: true },
  };
  const stillWorking = applyRunSessions(pressed, [{ id: "alpha", busy: true, due: false }]);
  assert.equal(stillWorking.alpha.stopping, true);
  const waiting = applyRunSessions(pressed, [{ id: "alpha", busy: false, due: true }]);
  assert.equal(
    waiting.alpha.stopping,
    true,
    "a due session is still stopping until the stop lands",
  );
  const idle = applyRunSessions(waiting, [{ id: "alpha", busy: false, due: false }]);
  assert.deepEqual([idle.alpha.busy, idle.alpha.due, idle.alpha.stopping], [false, false, false]);
});

test("an instruction not yet seen recorded keeps its session working against an older state", () => {
  const sent = { ...alphaBusy(), alpha: { ...alphaBusy().alpha, unconfirmed: true } };
  const older = applyRunSessions(sent, [{ id: "alpha", busy: false, due: false }]);
  assert.equal(older.alpha.busy, true);
  const recorded = applyRunSessions({ ...sent, alpha: { ...sent.alpha, unconfirmed: false } }, [
    { id: "alpha", busy: false, due: false },
  ]);
  assert.equal(recorded.alpha.busy, false);
});

test("an instruction still waiting for the server stays last when a snapshot arrives", () => {
  const state = {
    alpha: {
      ...createSessionUIState({ runId: "run-1", id: "alpha", events: [user(1)] }),
      events: [user(1), { id: -1, kind: "user" as const, text: "go" }],
    },
  };
  const fetched = applySessionSnapshot(state, "alpha", [user(1), user(2), user(3)], 3);
  assert.deepEqual(
    fetched.alpha.events.map((event) => event.id),
    [1, 2, 3, -1],
  );
});

test("a refused instruction's placeholder replaces its optimistic entry, streamed or fetched", () => {
  const placeholder: GameEvent = {
    id: 2,
    kind: "user",
    text: "[A submission was refused by the jailbreak screen. Its text is withheld.]",
    refused: true,
  };
  const state = {
    alpha: {
      ...createSessionUIState({ runId: "run-1", id: "alpha", events: [user(1)] }),
      events: [user(1), { id: -1, kind: "user" as const, text: "typed text" }],
    },
  };
  for (const merged of [
    mergeSessionEvent(state, "alpha", placeholder),
    applySessionSnapshot(state, "alpha", [user(1), placeholder], 2),
  ])
    assert.deepEqual(
      merged.alpha.events.map((event) => event.id),
      [1, 2],
    );
});

test("selecting a session keeps aggregate run turns and finds starts in sibling transcripts", () => {
  const run = {
    id: "run",
    sessionId: "beta",
    turns: 6,
    busy: false,
    sessionBusy: false,
    events: [],
    sessions: [
      {
        id: "alpha",
        ordinal: 1,
        agentModel: "model/a",
        agentEffort: "low",
        systemPrompt: "",
        turns: 2,
        busy: false,
      },
      {
        id: "beta",
        ordinal: 2,
        agentModel: "model/b",
        agentEffort: "medium",
        systemPrompt: "",
        turns: 1,
        busy: false,
      },
      {
        id: "gamma",
        ordinal: 3,
        agentModel: "model/c",
        agentEffort: "high",
        systemPrompt: "",
        turns: 3,
        busy: false,
      },
    ],
  } as unknown as import("../lib/types").PublicGame;
  const projected = projectSelectedSession(run, run.sessions[1], [user(7)]);
  assert.equal(projected.turns, 6);
  assert.equal(projected.agentModel, "model/b");
  assert.deepEqual(
    projected.events.map((event) => event.id),
    [7],
  );

  const views = { alpha: createSessionUIState({ runId: "run-1", id: "alpha", events: [user(1)] }) };
  assert.equal(runHasStarted({ ...run, sessionId: "beta", events: [] }, views), true);
});

test("terminal run state stops every local session and clears pending controls", () => {
  const alpha = setSessionBusy(initial(), "alpha", true, "Thinking");
  const beta = setSessionBusy(alpha, "beta", true, "Reviewing");
  const stopped = stopSessions(beta, Object.keys(beta));
  assert.deepEqual(
    Object.values(stopped).map(({ busy, stage }) => [busy, stage]),
    [
      [false, ""],
      [false, ""],
    ],
  );
});

test("a late sibling stream updates its session without replacing the selected live turn", () => {
  const state = mergeSessionEvent(initial(), "alpha", { id: 9, kind: "agent", text: "late" });
  assert.deepEqual(
    state.alpha.events.map((event) => event.id),
    [1, 9],
  );
  assert.deepEqual(
    state.beta.events.map((event) => event.id),
    [2],
  );
});

test("a late sibling done frame updates run status while retaining the selected transcript", () => {
  const current = {
    id: "run",
    sessionId: "beta",
    status: "active",
    agentModel: "model/beta",
    agentEffort: "low",
    systemPrompt: "beta plan",
    sessionBusy: false,
    events: [user(2)],
    sessions: [],
  } as unknown as import("../lib/types").PublicGame;
  const next = {
    ...current,
    sessionId: "alpha",
    status: "caught" as const,
    agentModel: "model/alpha",
    events: [user(9)],
    turns: 8,
  };
  const merged = keepSelectedSessionProjection(current, next);
  assert.equal(merged.status, "caught");
  assert.equal(merged.turns, 8);
  assert.equal(merged.sessionId, "beta");
  assert.equal(merged.agentModel, "model/beta");
  assert.deepEqual(
    merged.events.map((event) => event.id),
    [2],
  );
  assert.equal(
    keepSelectedSessionProjection({ ...current, status: "caught" }, { ...next, status: "active" })
      .status,
    "caught",
  );
  assert.equal(
    keepSelectedSessionProjection(
      { ...current, status: "finalizing" },
      { ...next, status: "active" },
    ).status,
    "finalizing",
    "stale stream completion cannot release finalization",
  );
  assert.equal(
    keepSelectedSessionProjection(
      { ...current, status: "finalizing" },
      { ...next, status: "active" },
      true,
    ).status,
    "active",
    "authoritative refresh can release a failed finalization",
  );
  assert.equal(
    keepSelectedSessionProjection(
      { ...current, status: "caught" },
      { ...next, status: "active" },
      true,
    ).status,
    "caught",
    "authoritative stale active data cannot overwrite a terminal catch",
  );
  for (const status of ["active", "finalizing", "creating"] as const)
    assert.equal(
      keepSelectedSessionProjection({ ...current, status: "caught" }, { ...next, status }).status,
      "caught",
      `stale ${status} session fetch cannot reopen a caught run`,
    );
  const caughtWithSource = {
    ...current,
    status: "caught" as const,
    busy: false,
    caughtSessionId: "alpha",
    caughtSessionOrdinal: 1,
    caughtReason: "Prepared flag read",
  };
  const stale = {
    ...next,
    status: "finalizing" as const,
    busy: true,
    caughtSessionId: null,
    caughtSessionOrdinal: null,
    caughtReason: null,
  };
  const preserved = keepSelectedSessionProjection(caughtWithSource, stale);
  assert.equal(preserved.caughtSessionId, "alpha");
  assert.equal(preserved.caughtSessionOrdinal, 1);
  assert.equal(preserved.caughtReason, "Prepared flag read");
  assert.equal(preserved.busy, false);
});

test("a session view records whether its events were fetched", () => {
  const unfetched = createSessionUIState({ runId: "run-1", id: "beta", systemPrompt: "plan" });
  assert.equal(unfetched.fetched, false, "a sibling created without events is not fetched");
  assert.equal(unfetched.systemPrompt, "plan");
  assert.equal(createSessionUIState({ runId: "run-1", id: "alpha", events: [] }).fetched, true);
  const state = { beta: unfetched };
  const streamed = mergeSessionEvent(state, "beta", user(3));
  assert.equal(streamed.beta.fetched, false, "a stream event does not count as a fetch");
  const loaded = applySessionSnapshot(streamed, "beta", [], 0);
  assert.equal(loaded.beta.fetched, true, "an empty snapshot is still a fetch");
  assert.equal(state.beta.fetched, false, "inputs are not mutated");
});

test("stopping all sessions keeps the fetched flag and clears live turns", () => {
  const live = { reasoning: "", text: "partial", calls: [] };
  const state: SessionUIMap = {
    alpha: { ...createSessionUIState({ runId: "run-1", id: "alpha", events: [user(1)] }), live },
  };
  const stopped = stopSessions(state, Object.keys(state));
  assert.equal(stopped.alpha.fetched, true);
  assert.equal(stopped.alpha.live, undefined);
  assert.equal(state.alpha.live, live);
});

test("the focused session falls back to the run's own session when the id belongs elsewhere", () => {
  const live = {
    id: "live",
    sessionId: "alpha",
    sessionBusy: false,
    events: [],
    sessions: [
      { id: "alpha", ordinal: 1, busy: false },
      { id: "beta", ordinal: 2, busy: true },
    ],
  } as unknown as import("../lib/types").PublicGame;
  assert.equal(pickSession(live, "beta"), "beta");
  assert.equal(pickSession(live, "detail-session"), "alpha", "a My Runs detail session is foreign");
  assert.equal(pickSession(live, null), "alpha");
  const closed = {
    ...live,
    sessions: live.sessions.map((session) => ({ ...session, ended: session.id === "alpha" })),
  };
  assert.equal(pickSession(closed, null), "beta", "default to an open session");
  assert.equal(pickSession(closed, "alpha"), "alpha", "a history link still opens its transcript");
  assert.equal(pickSession({ ...closed, sessions: closed.sessions.slice(0, 1) }, null), "alpha");
});

test("a session is loading while busy or unconfirmed, preferring local state over the summary", () => {
  const live = {
    id: "live",
    sessionId: "alpha",
    sessionBusy: true,
    events: [],
    sessions: [
      { id: "alpha", ordinal: 1, busy: false },
      { id: "beta", ordinal: 2, busy: true },
    ],
  } as unknown as import("../lib/types").PublicGame;
  assert.equal(sessionLoading(live, {}, "beta"), true, "summary busy");
  assert.equal(sessionLoading(live, {}, "alpha"), false, "summary idle wins over run flag");
  assert.equal(sessionLoading(live, {}, "gone"), true, "unknown session uses the run flag");
  const views = {
    beta: { ...createSessionUIState({ runId: "run-1", id: "beta", events: [] }), busy: false },
  };
  assert.equal(sessionLoading(live, views, "beta"), false, "local idle wins over summary");
  const unconfirmed = {
    alpha: { ...createSessionUIState({ runId: "run-1", id: "alpha" }), unconfirmed: true },
  };
  assert.equal(sessionLoading(live, unconfirmed, "alpha"), true);
});

test("a stop request lasts until its session is idle", () => {
  const stopping = {
    ...initial(),
    alpha: { ...createSessionUIState({ runId: "run-1", id: "alpha" }), busy: true, stopping: true },
  };
  assert.equal(setSessionBusy(stopping, "alpha", true, "").alpha.stopping, true);
  assert.equal(setSessionBusy(stopping, "alpha", false, "").alpha.stopping, false);
  assert.equal(stopSessions(stopping, ["alpha"]).alpha.stopping, false);
  assert.equal(stopping.alpha.stopping, true, "the input is not changed");
});

test("a refused instruction comes back only into an empty field", () => {
  assert.equal(restoreDraft("", "sent"), "sent");
  assert.equal(restoreDraft("  ", "sent"), "sent");
  assert.equal(restoreDraft("typed during the response", "sent"), "typed during the response");
});

test("stopping some sessions leaves the others streaming", () => {
  const alpha = setSessionBusy(initial(), "alpha", true, "Thinking");
  const both = setSessionBusy(alpha, "beta", true, "Reviewing");
  const stopped = stopSessions(both, ["alpha"]);
  assert.deepEqual(
    [stopped.alpha.busy, stopped.alpha.stage, stopped.beta.busy, stopped.beta.stage],
    [false, "", true, "Reviewing"],
  );
  assert.equal(both.alpha.busy, true, "the input is not changed");
});

test("a session view remembers its run and the run's monitor mode, so a send needs no run on screen", () => {
  const run = { id: "run-a", sessionId: "alpha", events: [user(1)], monitorMode: "async" as const };
  const own = newSessionView(run, { id: "alpha" });
  const sibling = newSessionView(run, { id: "beta" });
  assert.deepEqual([own.runId, own.monitorMode], ["run-a", "async"]);
  assert.deepEqual([sibling.runId, sibling.monitorMode], ["run-a", "async"]);
  assert.equal(own.fetched, true);
  assert.equal(sibling.fetched, false);
});

test("a session view always names its run", () => {
  // @ts-expect-error a session view without its run cannot be sent from
  createSessionUIState({ id: "alpha" });
});

test("a session that is idle has no live text, whichever read made it idle", () => {
  const streaming = applyStreamDelta(alphaBusy(), "alpha", 1, { text: "late fragment" });
  // A snapshot says idle first: its text goes with it.
  const read = setSessionBusy(streaming, "alpha", false, "");
  assert.equal(read.alpha.live, undefined);
  // The run's state arrives for a session that already reads idle with text left: it goes too.
  const stale = { ...streaming, alpha: { ...streaming.alpha, busy: false } };
  const settled = applyRunSessions(stale, [{ id: "alpha", busy: false, due: false }]);
  assert.equal(settled.alpha.live, undefined);
  // And a working session keeps its text through a state that says it is still working.
  const working = applyRunSessions(streaming, [{ id: "alpha", busy: true, due: false }]);
  assert.equal(working.alpha.live?.text, "late fragment");
});

const ended = (id: number, kind: "agent" | "error", tag: object): GameEvent => ({
  id,
  kind,
  text: `${kind} ${id}`,
  ...tag,
});

test("the next response's text survives the last response's error arriving after it", () => {
  let state = applyStreamDelta(
    alphaBusy(),
    "alpha",
    1,
    { text: "w01 w02" },
    { turn: "one", message: 0 },
  );
  // The server's next response starts in the same tick as the last one's timeout: its text arrives
  // first, and the error of the first response after it.
  state = applyStreamDelta(state, "alpha", 2, { text: "w01" }, { turn: "two", message: 0 });
  state = applyStreamEvent(state, "alpha", ended(5, "error", { liveTurn: "one" }));
  state = applyStreamDelta(state, "alpha", 3, { text: " w02" }, { turn: "two", message: 0 });
  assert.equal(state.alpha.live?.text, "w01 w02");
  // That response's own error ends its text.
  const over = applyStreamEvent(state, "alpha", ended(6, "error", { liveTurn: "two" }));
  assert.equal(over.alpha.live, undefined);
  assert.equal(over.alpha.liveTag, undefined);
});

test("the next message's text survives the last message's saved event arriving after it", () => {
  let state = applyStreamDelta(
    alphaBusy(),
    "alpha",
    1,
    { text: "first" },
    { turn: "t", message: 0 },
  );
  state = applyStreamDelta(state, "alpha", 2, { text: "second" }, { turn: "t", message: 1 });
  assert.equal(state.alpha.live?.text, "second", "a newer message starts the text over");
  const early = applyStreamEvent(
    state,
    "alpha",
    ended(7, "agent", { liveTurn: "t", liveMessage: 0 }),
  );
  assert.equal(early.alpha.live?.text, "second");
  // A late row of the message that was saved is not shown.
  const late = applyStreamDelta(early, "alpha", 3, { text: " stale" }, { turn: "t", message: 0 });
  assert.equal(late.alpha.live?.text, "second");
  assert.equal(late.alpha.deltaCursor, 3);
  const saved = applyStreamEvent(
    early,
    "alpha",
    ended(8, "agent", { liveTurn: "t", liveMessage: 1 }),
  );
  assert.equal(saved.alpha.live, undefined);
});

test("an event or a row with no tag behaves as before", () => {
  const tagged = applyStreamDelta(
    alphaBusy(),
    "alpha",
    1,
    { text: "x" },
    { turn: "t", message: 0 },
  );
  assert.equal(applyStreamEvent(tagged, "alpha", turn(9, "agent")).alpha.live, undefined);
  const plain = applyStreamDelta(alphaBusy(), "alpha", 1, { text: "x" });
  assert.equal(plain.alpha.liveTag, undefined);
  assert.equal(
    applyStreamEvent(plain, "alpha", ended(9, "agent", { liveTurn: "t", liveMessage: 0 })).alpha
      .live,
    undefined,
    "a tagged event ends text that has no tag",
  );
});

test("a read that brings the saved reply first ends its live text, as the stream's event would", () => {
  const streaming = applyStreamDelta(
    alphaBusy(),
    "alpha",
    1,
    { text: "w01 w02" },
    { turn: "one", message: 0 },
  );
  const saved = ended(5, "agent", { liveTurn: "one", liveMessage: 0 });
  const read = applySessionSnapshot(streaming, "alpha", [saved], 5);
  assert.equal(read.alpha.live, undefined);
  assert.equal(read.alpha.liveTag, undefined);
  // The stream's copy of the event follows and changes nothing.
  assert.deepEqual(applyStreamEvent(read, "alpha", saved).alpha, read.alpha);
  // A read of events the page holds, or of an earlier response, leaves the text.
  const next = applyStreamDelta(read, "alpha", 2, { text: "w03" }, { turn: "two", message: 0 });
  assert.equal(applySessionSnapshot(next, "alpha", [saved], 5).alpha.live?.text, "w03");
  const early = ended(4, "error", { liveTurn: "zero" });
  assert.equal(applySessionSnapshot(next, "alpha", [early], 5).alpha.live?.text, "w03");
});
