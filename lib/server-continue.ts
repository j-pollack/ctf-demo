import { setTimeout as delay } from "node:timers/promises";
import {
  AUTO_CONTINUE_TEXT,
  CONTINUE_GRACE_MS,
  shouldAutoContinue,
  trailingAutoContinues,
} from "./auto-continue";
import { db } from "./db";
import { claimGameSession, OVER_TIME } from "./games";
import { currentLimits } from "./limits";
import { GameError } from "./policy";
import { runGame } from "./runner";
import type { GameEvent, GameStatus } from "./types";
import { wakeContinue } from "./worker-wake";

export { CONTINUE_GRACE_MS };

let graceMs = CONTINUE_GRACE_MS;
// Test seam: the integration tests shorten the wait. Called with no argument, it restores it.
export function setContinueGrace(ms = CONTINUE_GRACE_MS) {
  graceMs = ms;
}

// Passes every send through and remembers the last event, so the caller can tell after the
// response whether it ended at its time limit and the session should be continued.
export function watchForContinuation(forward: (type: string, data: unknown) => void) {
  let last: GameEvent | undefined;
  return {
    send(type: string, data: unknown) {
      if (type === "event") last = data as GameEvent;
      forward(type, data);
    },
    continues: () =>
      last?.kind === "error" && last.resumable === true && last.autoContinue === true,
  };
}

type Due = { ownerId: string; deadlineMs: number };

// Whether the session is still waiting for a continuation. Read before the claim, because a claim
// clears a stop request.
async function due(gameId: string, sessionId: string): Promise<Due | undefined> {
  const { rows } = await db.query<{
    owner_id: string;
    status: GameStatus;
    over_time: boolean;
    leased: boolean;
    stopped: boolean;
  }>(
    `SELECT g.owner_id,g.status,${OVER_TIME} AS over_time,coalesce(s.lease_until>now(),false) AS leased,
       s.stop_requested_at IS NOT NULL AS stopped
     FROM ctf.games g JOIN ctf.agent_sessions s ON s.game_id=g.id AND s.id=$2
     WHERE g.id=$1`,
    [gameId, sessionId],
  );
  const run = rows[0];
  if (!run || run.over_time || run.leased || run.stopped) return undefined;
  const { rows: stored } = await db.query<{ id: string; data: Omit<GameEvent, "id"> }>(
    `SELECT id,data FROM ctf.events
     WHERE game_id=$1 AND session_id=$2 AND data->>'kind' IN ('user','error') ORDER BY id`,
    [gameId, sessionId],
  );
  const events = stored.map(({ id, data }) => ({ ...data, id: Number(id) }));
  const limits = await currentLimits();
  return shouldAutoContinue(
    { status: run.status, events },
    trailingAutoContinues(events),
    limits.autoContinueTurns,
  )
    ? { ownerId: run.owner_id, deadlineMs: limits.responseSeconds * 1000 }
    : undefined;
}

// Sends the session's next `Continue.` turn unless a page did, or the run, the lease or the limit
// says there is nothing to do. Those are quiet: another sender won, or the chain is over.
export async function continueSession(gameId: string, sessionId: string) {
  await delay(graceMs);
  const turn = await due(gameId, sessionId);
  if (!turn) return;
  let game;
  try {
    game = await claimGameSession(
      gameId,
      sessionId,
      turn.ownerId,
      undefined,
      undefined,
      {},
      undefined,
      true,
    );
  } catch (error) {
    if (error instanceof GameError && (error.status === 404 || error.status === 409)) return;
    throw error;
  }
  const deadline = AbortSignal.timeout(turn.deadlineMs);
  const watch = watchForContinuation(() => {});
  await runGame(game, AUTO_CONTINUE_TEXT, deadline, watch.send, {
    auto: true,
    deadlineSignal: deadline,
  });
  if (watch.continues()) await wakeContinue(gameId, sessionId);
}
