import type { GameEvent, PublicGame } from "./types";

// The instruction a response that reached its time limit is continued with, by the page or by the
// server. Only the server writes it: the prompt route refuses a typed prompt that equals it.
export const AUTO_CONTINUE_TEXT = "<machine_cont>continue</machine_cont>";
export const isContinueMarker = (text: string) => text.trim() === AUTO_CONTINUE_TEXT;

// The wait after a response ends at its time limit, so a page that is still open can send the
// next turn itself and stream it live.
export const CONTINUE_GRACE_MS = 5000;
// How long the page shows a session as working while it waits for the next turn to start: the
// grace, and 15 seconds for the server's turn to claim the lease and for the page to read it.
export const HANDOFF_MS = CONTINUE_GRACE_MS + 15_000;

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

// Whether a session is in the handoff between a timed-out response and the next turn: the chain
// holds, and the page has waited less than HANDOFF_MS since it first saw the error. A Stop leaves it.
export const inHandoff = (input: {
  holds: boolean;
  stopped: boolean;
  seenAt?: number;
  now: number;
}) =>
  input.holds &&
  !input.stopped &&
  (input.seenAt === undefined || input.now - input.seenAt < HANDOFF_MS);

// The events the player's transcript shows. A continued response reads as one long turn: the marker
// and every timeout it answered are hidden, and so is the newest timeout while the handoff lasts.
// The chain's last timeout shows once the chain has stopped.
export function visibleEvents(events: readonly GameEvent[], handoff: boolean): GameEvent[] {
  const newest = newestTurnEvent(events);
  return events.filter((event, index) => {
    if (event.kind === "user") return !isContinueMarker(event.text);
    if (event.kind !== "error" || !event.autoContinue) return true;
    if (handoff && event === newest) return false;
    const next = events.slice(index + 1).find((later) => later.kind === "user");
    return !(next && isContinueMarker(next.text));
  });
}
