import { randomUUID } from "node:crypto";
import { db } from "./db";
import type { AgentDelta, CallFragment } from "./inference";

// A response's live text goes to ctf.live_deltas for the pages attached to the run. The text is
// merged here and written in batches, so a fast stream costs a few rows a second.
export const LIVE_FLUSH_MS = 200;
export const LIVE_FLUSH_BYTES = 4096;

export type LiveRow = AgentDelta | { stage: string };
// Every row also holds the id of its response, as `turn`. It tags the saved events of that response
// (`liveTurn`, and `liveMessage` on an agent event) so a page can tell which text a saved event
// ends. It is a random id of its own: the lease is a capability, and events are public to the owner.

// Merges `part` into `calls` by index, as the page's withDelta does.
function mergeCalls(calls: CallFragment[], part: CallFragment) {
  const at = calls.findIndex((call) => call.index === part.index);
  if (at < 0) return [...calls, part];
  const call = calls[at];
  return calls.with(at, {
    index: call.index,
    ...((call.name || part.name) && { name: (call.name ?? "") + (part.name ?? "") }),
    ...((call.arguments || part.arguments) && {
      arguments: (call.arguments ?? "") + (part.arguments ?? ""),
    }),
  });
}

const sizeOf = (delta: AgentDelta) =>
  (delta.reasoning?.length ?? 0) +
  (delta.text?.length ?? 0) +
  (delta.calls ?? []).reduce(
    (total, call) => total + (call.name?.length ?? 0) + (call.arguments?.length ?? 0),
    0,
  );

// The writer of one response. Its rows are numbered by message: `cut` ends the message being
// streamed, and `clear(message)` deletes that message's rows and every earlier one's. Every write goes through one promise chain, so each insert commits
// before the next starts and the session's row ids rise in commit order. A failed write is logged
// and dropped: the text is a preview, and the saved events are the record.
export function liveDeltaWriter(gameId: string, sessionId: string) {
  const turn = randomUUID();
  let chain: Promise<unknown> = Promise.resolve();
  let buffer: AgentDelta | undefined;
  let message = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const enqueue = (sql: string, values: unknown[]) => {
    chain = chain
      .then(() => db.query(sql, values))
      .catch((error) =>
        console.error(
          JSON.stringify({
            event: "live_deltas.write_failed",
            gameId,
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
  };
  const append = (row: LiveRow) =>
    enqueue("INSERT INTO ctf.live_deltas(game_id,session_id,message,data) VALUES($1,$2,$3,$4)", [
      gameId,
      sessionId,
      message,
      JSON.stringify({ ...row, turn }),
    ]);
  const drop = () => {
    clearTimeout(timer);
    timer = undefined;
    buffer = undefined;
  };
  const flush = () => {
    const pending = buffer;
    drop();
    if (pending) append(pending);
  };
  return {
    turn,
    delta(delta: AgentDelta) {
      buffer = {
        ...((buffer?.reasoning || delta.reasoning) && {
          reasoning: (buffer?.reasoning ?? "") + (delta.reasoning ?? ""),
        }),
        ...((buffer?.text || delta.text) && { text: (buffer?.text ?? "") + (delta.text ?? "") }),
        ...((buffer?.calls || delta.calls) && {
          calls: (delta.calls ?? []).reduce(mergeCalls, buffer?.calls ?? []),
        }),
      };
      if (sizeOf(buffer) >= LIVE_FLUSH_BYTES) flush();
      else timer ??= setTimeout(flush, LIVE_FLUSH_MS);
    },
    // A stage is its own row, after the text that came before it.
    stage(stage: string) {
      flush();
      append({ stage });
    },
    // The message being streamed has ended: text not yet written is dropped, and what follows
    // belongs to the next message. Synchronous, so a late delta cannot join the ended message.
    // Returns the number of the message that ended.
    cut() {
      drop();
      return message++;
    },
    // The messages up to `through` are saved: their rows go, and a write still in the chain lands
    // before the delete. Without a number the response is over and everything goes. Resolves when the
    // delete has run.
    async clear(through?: number) {
      if (through === undefined) drop();
      enqueue(
        through === undefined
          ? "DELETE FROM ctf.live_deltas WHERE game_id=$1 AND session_id=$2"
          : "DELETE FROM ctf.live_deltas WHERE game_id=$1 AND session_id=$2 AND message<=$3",
        through === undefined ? [gameId, sessionId] : [gameId, sessionId, through],
      );
      await chain;
    },
  };
}
