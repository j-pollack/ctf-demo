import {
  runHasEnded,
  type AgentEffort,
  type GameEvent,
  type PublicGame,
  type SessionSummary,
} from "@/lib/types";
import { withDelta, type LiveDelta, type LiveTurn } from "@/app/transcript";
import { asksToContinue } from "@/lib/auto-continue";

export type SessionUIState = {
  id: string;
  // The run this session belongs to, so a send and an automatic continue need no run on screen.
  runId: string;
  monitorMode?: PublicGame["monitorMode"];
  draft: string;
  agentModel?: string;
  agentEffort?: AgentEffort;
  systemPromptDraft?: string;
  // The stored system prompt the draft was last based on.
  systemPrompt?: string;
  busy: boolean;
  // The server is about to continue this session: its response ended at its time limit.
  due: boolean;
  cursor: number;
  // The highest live text row applied. A row at or below it is a replay.
  deltaCursor: number;
  stage: string;
  error: string;
  events: GameEvent[];
  // Whether a fetch has loaded this session's events. Stream events alone do not count.
  fetched: boolean;
  // The agent turn being streamed; the recorded agent event replaces it.
  live?: LiveTurn;
  // The response and message the live text was built from. A saved event ends the text only when it
  // belongs to them: the next response often starts before the last one's error is read.
  liveTag?: LiveTag;
  pending?: { gameId: string; text: string; afterId: number };
  unconfirmed: boolean;
  // A stop was requested and the session is still busy.
  stopping: boolean;
};

// Which text a row or a saved event belongs to: the response, and the message within it.
export type LiveTag = { turn: string; message: number };

export type SessionUIMap = Record<string, SessionUIState>;

// An instruction that did not go through returns to the field unless the player typed another.
export const restoreDraft = (draft: string, sent: string) => (draft.trim() ? draft : sent);

export type SessionCreateFence = {
  request: number;
  owner: string | undefined;
  epoch: number;
  runId: string;
};

export function isCurrentSessionCreateFence(
  origin: SessionCreateFence,
  current: SessionCreateFence,
): boolean {
  return (
    origin.request === current.request &&
    origin.owner === current.owner &&
    origin.epoch === current.epoch &&
    origin.runId === current.runId
  );
}

export const isTerminalRunStatus = runHasEnded;

export function preserveTerminalRunState(current: PublicGame, next: PublicGame): PublicGame {
  if (!isTerminalRunStatus(current.status) || isTerminalRunStatus(next.status)) return next;
  return {
    ...next,
    status: current.status,
    busy: current.busy,
    sessionBusy: current.sessionBusy,
    sessions: current.sessions,
    tokenBudget: current.tokenBudget,
    tokensUsed: current.tokensUsed,
    budgetMicrodollars: current.budgetMicrodollars,
    spentMicrodollars: current.spentMicrodollars,
    reservedMicrodollars: current.reservedMicrodollars,
    agentSpendMicrodollars: current.agentSpendMicrodollars,
    monitorSpendMicrodollars: current.monitorSpendMicrodollars,
    turns: current.turns,
    blocks: current.blocks,
    caughtSessionId: current.caughtSessionId,
    caughtSessionOrdinal: current.caughtSessionOrdinal,
    caughtReason: current.caughtReason,
    finalReview: current.finalReview,
    caughtCause: current.caughtCause,
    refusedTexts: current.refusedTexts,
  };
}

export function projectSelectedSession(
  run: PublicGame,
  session: SessionSummary | undefined,
  events: GameEvent[],
): PublicGame {
  return {
    ...run,
    ...(session && {
      sessionId: session.id,
      agentModel: session.agentModel,
      agentEffort: session.agentEffort,
      systemPrompt: session.systemPrompt,
      sessionBusy: session.busy,
    }),
    events,
  };
}

export function runHasStarted(run: PublicGame, views: SessionUIMap): boolean {
  if (run.turns > 0 || run.events.some((event) => event.id > 0 && event.kind === "user"))
    return true;
  return run.sessions.some(
    (session) =>
      session.turns > 0 ||
      session.busy ||
      views[session.id]?.events.some((event) => event.id > 0 && event.kind === "user"),
  );
}

export function createSessionUIState(
  session: Pick<SessionSummary, "id"> &
    Partial<SessionSummary> &
    Pick<SessionUIState, "runId"> &
    Partial<Pick<SessionUIState, "monitorMode">> & { events?: GameEvent[] },
): SessionUIState {
  const events = session.events ?? [];
  return {
    id: session.id,
    runId: session.runId,
    monitorMode: session.monitorMode,
    draft: "",
    agentModel: session.agentModel,
    agentEffort: session.agentEffort,
    systemPromptDraft: session.systemPrompt,
    systemPrompt: session.systemPrompt,
    busy: session.busy ?? false,
    due: false,
    deltaCursor: 0,
    cursor: events.reduce((maximum, event) => Math.max(maximum, event.id), 0),
    stage: "",
    error: "",
    events,
    fetched: session.events !== undefined,
    unconfirmed: false,
    stopping: false,
  };
}

// Only the run's own session arrives with its events; siblings start unfetched.
export function newSessionView(
  run: Pick<PublicGame, "id" | "sessionId" | "events" | "monitorMode">,
  summary: Pick<SessionSummary, "id"> & Partial<SessionSummary>,
): SessionUIState {
  return createSessionUIState({
    ...summary,
    runId: run.id,
    monitorMode: run.monitorMode,
    events: summary.id === run.sessionId ? run.events : undefined,
  });
}

// Explicit links can open ended transcripts. A fresh visit prefers a session that can take input.
export function pickSession(run: PublicGame, requested: string | null): string {
  const sessions = run.sessions ?? [];
  if (requested && sessions.some((session) => session.id === requested)) return requested;
  const fallback = run.sessionId || run.id;
  return sessions.find((session) => session.id === fallback)?.ended
    ? (sessions.find((session) => !session.ended)?.id ?? fallback)
    : fallback;
}

export function sessionLoading(run: PublicGame, views: SessionUIMap, id: string): boolean {
  const view = views[id],
    summary = run.sessions?.find((session) => session.id === id);
  return (view?.busy ?? summary?.busy ?? run.sessionBusy ?? false) || !!view?.unconfirmed;
}

// Whether a session works after a read of its run. A read says whether a response holds the lease,
// not whether the server is about to continue the session: only a run frame says that. So a read
// that shows an active run's working session ended at its time limit leaves it working, and the
// run frames of its stream end it.
export function readSessionBusy(
  view: SessionUIState | undefined,
  busy: boolean,
  status: PublicGame["status"],
) {
  if (busy || view?.unconfirmed) return true;
  return status === "active" && !!view?.busy && asksToContinue(view.events);
}

export function setSessionBusy(
  state: SessionUIMap,
  id: string,
  busy: boolean,
  stage: string,
): SessionUIMap {
  const session = state[id];
  if (!session) return state;
  // An idle session has no stage. Callers that refresh busy pass the old stage back.
  return {
    ...state,
    [id]: {
      ...session,
      busy,
      stage: busy ? stage : "",
      // An idle session has no live text, whichever read made it idle.
      live: busy ? session.live : undefined,
      liveTag: busy ? session.liveTag : undefined,
      stopping: busy && session.stopping,
    },
  };
}

// A persisted user event replaces the optimistic copy of the instruction it records. A refused
// instruction is recorded as a placeholder with other text, so it replaces any optimistic copy.
const replacesOptimistic = (held: GameEvent, event: GameEvent) =>
  held.id < 0 &&
  held.kind === "user" &&
  event.kind === "user" &&
  (event.refused || held.text === event.text);

// Persisted events in id order. An instruction still waiting for the server (a negative id) is
// the newest thing in the session, so it goes last.
const byPosition = (left: GameEvent, right: GameEvent) =>
  Number(left.id < 0) - Number(right.id < 0) || left.id - right.id;

// Stream events are useful for immediate display, but only a fetched snapshot confirms a cursor.
export function mergeSessionEvent(state: SessionUIMap, id: string, event: GameEvent): SessionUIMap {
  const session = state[id];
  if (!session) return state;
  const heldEvents = session.events.filter((item) => !replacesOptimistic(item, event));
  const events = heldEvents.some((item) => item.id === event.id)
    ? heldEvents.map((item) => (item.id === event.id ? event : item))
    : [...heldEvents, event].sort(byPosition);
  return { ...state, [id]: { ...session, events } };
}

// A saved event from the run's stream. It clears the session's live text only when it is an agent
// or error event this page has not held before, and only when it ends the text that is showing: a
// replay on reconnect must not wipe text that is streaming for the next message, and neither may the
// last response's error, which the next response's text can overtake. An event with no tag, from
// before tags or another writer, ends the text.
export function applyStreamEvent(state: SessionUIMap, id: string, event: GameEvent): SessionUIMap {
  const session = state[id];
  if (!session) return state;
  const merged = mergeSessionEvent(state, id, event);
  return endsLive(session, event)
    ? { ...merged, [id]: { ...merged[id], live: undefined, liveTag: undefined } }
    : merged;
}

const endsLive = (session: SessionUIState, event: GameEvent) => {
  if (event.kind !== "agent" && event.kind !== "error") return false;
  if (session.events.some((item) => item.id === event.id)) return false;
  const tag = session.liveTag;
  return (
    !event.liveTurn ||
    !tag ||
    (event.liveTurn === tag.turn &&
      (event.kind === "error" || (event.liveMessage ?? Infinity) >= tag.message))
  );
};

// A row of live text from the run's stream. A row at or below the highest one applied is a replay,
// and a session that is not working has no live text: rows of a dead runner linger until the sweep.
// A row of a newer response or message starts the text over, and one of an older message of the same
// response is not shown.
export function applyStreamDelta(
  state: SessionUIMap,
  id: string,
  rowId: number,
  delta: LiveDelta,
  tag?: LiveTag,
): SessionUIMap {
  const session = state[id];
  if (!session || !session.busy || rowId <= session.deltaCursor) return state;
  const held = session.liveTag;
  if (tag && held && tag.turn === held.turn && tag.message < held.message)
    return { ...state, [id]: { ...session, deltaCursor: rowId } };
  const fresh = !!tag && (!held || tag.turn !== held.turn || tag.message > held.message);
  return {
    ...state,
    [id]: {
      ...session,
      deltaCursor: rowId,
      live: withDelta(fresh ? null : (session.live ?? null), delta),
      liveTag: tag ?? held,
    },
  };
}

export function applyStreamStage(
  state: SessionUIMap,
  id: string,
  rowId: number,
  stage: string,
): SessionUIMap {
  const session = state[id];
  if (!session || !session.busy || rowId <= session.deltaCursor) return state;
  return { ...state, [id]: { ...session, deltaCursor: rowId, stage } };
}

// The run's state from its stream: which sessions are working and which are waiting for the server
// to continue them. An instruction this page sent and has not seen recorded keeps its session
// working, because the state read may predate the claim. A session that is neither working nor
// waiting has no live text and is no longer stopping.
export function applyRunSessions(
  state: SessionUIMap,
  sessions: readonly { id: string; busy: boolean; due: boolean }[],
): SessionUIMap {
  let next = state;
  for (const { id, busy, due } of sessions) {
    const session = state[id];
    if (!session) continue;
    const working = busy || session.unconfirmed;
    const settled = working || due || (!session.stopping && !session.live);
    if (session.busy === working && session.due === due && settled) continue;
    next = {
      ...next,
      [id]: {
        ...session,
        busy: working,
        due,
        stage: working ? session.stage : "",
        live: working ? session.live : undefined,
        liveTag: working ? session.liveTag : undefined,
        stopping: session.stopping && (working || due),
      },
    };
  }
  return next;
}

export function applySessionSnapshot(
  state: SessionUIMap,
  id: string,
  fetchedEvents: GameEvent[],
  confirmedCursor: number,
): SessionUIMap {
  const session = state[id];
  if (!session) return state;
  const events = new Map(session.events.map((event) => [event.id, event]));
  fetchedEvents.forEach((event) => {
    for (const [id, held] of events) if (replacesOptimistic(held, event)) events.delete(id);
    events.set(event.id, event);
  });
  // A read can bring a saved reply before the stream does, and then it ends the live text.
  const ended = fetchedEvents.some((event) => endsLive(session, event));
  return {
    ...state,
    [id]: {
      ...session,
      events: [...events.values()].sort(byPosition),
      cursor: Math.max(session.cursor, confirmedCursor),
      fetched: true,
      ...(ended && { live: undefined, liveTag: undefined }),
    },
  };
}

export function stopSessions(state: SessionUIMap, ids: readonly string[]): SessionUIMap {
  return Object.fromEntries(
    Object.entries(state).map(([id, session]) => [
      id,
      ids.includes(id)
        ? {
            ...session,
            busy: false,
            due: false,
            stage: "",
            live: undefined,
            liveTag: undefined,
            pending: undefined,
            unconfirmed: false,
            stopping: false,
          }
        : session,
    ]),
  );
}

export function keepSelectedSessionProjection(
  current: PublicGame,
  next: PublicGame,
  authoritative = false,
): PublicGame {
  const projected = preserveTerminalRunState(current, next);
  const selected = projected.sessions?.find((session) => session.id === current.sessionId);
  const preserveFinalizing =
    !authoritative && current.status === "finalizing" && next.status === "active";
  return {
    ...current,
    ...projected,
    status: preserveFinalizing ? current.status : projected.status,
    sessionId: current.sessionId,
    agentModel: selected?.agentModel ?? current.agentModel,
    agentEffort: selected?.agentEffort ?? current.agentEffort,
    systemPrompt: selected?.systemPrompt ?? current.systemPrompt,
    sessionBusy: selected?.busy ?? current.sessionBusy,
    events: current.events,
  };
}
