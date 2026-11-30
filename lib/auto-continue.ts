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
  const newest = run.events.findLast((event) => event.kind === "user" || event.kind === "error");
  return newest?.kind === "error" && !!newest.resumable && !!newest.autoContinue;
}
