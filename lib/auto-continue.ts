import type { GameEvent, PublicGame } from "./types";

// The instruction a response that reached its time limit is continued with. Only the server writes
// it: the prompt route refuses a typed prompt that equals it.
export const AUTO_CONTINUE_TEXT = "<machine_cont>continue</machine_cont>";
export const isContinueMarker = (text: string) => text.trim() === AUTO_CONTINUE_TEXT;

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
  return asksToContinue(run.events);
}

// Whether the newest user or error event is a timeout that asks to be continued.
export function asksToContinue(events: readonly GameEvent[]) {
  const newest = newestTurnEvent(events);
  return newest?.kind === "error" && !!newest.resumable && !!newest.autoContinue;
}

// The newest user or error event: the turn a continuation answers. Tool and monitor events land
// after it and are not turns.
const newestTurnEvent = (events: readonly GameEvent[]) =>
  events.findLast((event) => event.kind === "user" || event.kind === "error");

// The events the player's transcript shows. A continued response reads as one long turn: the marker
// and every timeout it answered are hidden, and so is the newest timeout while the server is
// about to continue the session (`waiting`: it is due, or its continuation has just started). The
// chain's last timeout shows once the chain has stopped.
export function visibleEvents(events: readonly GameEvent[], waiting: boolean): GameEvent[] {
  const newest = newestTurnEvent(events);
  return events.filter((event, index) => {
    if (event.kind === "user") return !isContinueMarker(event.text);
    if (event.kind !== "error" || !event.autoContinue) return true;
    if (waiting && event === newest) return false;
    const next = events.slice(index + 1).find((later) => later.kind === "user");
    return !(next && isContinueMarker(next.text));
  });
}
