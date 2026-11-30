import type { GameEvent, PublicGame } from "./types";

// The text sent by itself when a response reaches its time limit, by the page or by the server.
export const AUTO_CONTINUE_TEXT = "Continue.";

// How many automatic continues the session's transcript shows since the last instruction that was
// something else. The transcript is the one count every browser, every reload and the server agree on.
export function trailingAutoContinues(events: readonly GameEvent[]): number {
  let count = 0;
  for (const event of events.toReversed()) {
    if (event.kind !== "user") continue;
    if (event.text !== AUTO_CONTINUE_TEXT) break;
    count++;
  }
  return count;
}

// Whether a session should be continued: an active run, a count under the limit, and the newest
// user or error event is a timeout error. Tool and monitor events land after it and do not count.
export function shouldAutoContinue(
  run: Pick<PublicGame, "status" | "events"> | null,
  autoUsed: number,
  max: number,
) {
  if (!run || run.status !== "active" || autoUsed >= max) return false;
  const newest = newestTurnEvent(run.events);
  return newest?.kind === "error" && !!newest.resumable && !!newest.autoContinue;
}

// The newest user or error event: the turn a continuation answers. Tool and monitor events land
// after it and are not turns.
const newestTurnEvent = (events: readonly GameEvent[]) =>
  events.findLast((event) => event.kind === "user" || event.kind === "error");

// Whether an automatic send already lost its race for the turn these events end. The page records
// the id of that turn when the server refuses its send, because the server is already continuing.
// The server's own next turn has a new id, so the page drives the chain again from there.
export const isDeferred = (deferredId: number | undefined, events: readonly GameEvent[]) =>
  deferredId !== undefined && newestTurnEvent(events)?.id === deferredId;

// The id the page defers on when it sends automatically from these events.
export const turnEventId = (events: readonly GameEvent[]) => newestTurnEvent(events)?.id;
