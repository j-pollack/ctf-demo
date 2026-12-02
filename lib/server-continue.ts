import { AUTO_CONTINUE_TEXT, shouldAutoContinue, trailingAutoContinues } from "./auto-continue";
import { db } from "./db";
import { claimGameSession, OVER_TIME } from "./games";
import { currentLimits } from "./limits";
import { GameError } from "./policy";
import { runGame } from "./runner";
import type { GameEvent } from "./types";
import { wakeContinue } from "./worker-wake";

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

const EXTRA_TURN_EVENTS = 4;

export type DueSession = { gameId: string; sessionId: string; ownerId: string; dueSince: Date };
export type SessionState = DueSession & { busy: boolean; due: boolean };

// The sessions waiting for the server to continue them, computed from what is stored so nothing
// has to be kept in step with a Stop, End run, expiry, a claim or the end of a chain. A session is
// due when its run is active and not over time, it holds no lease and has no stop mark, its newest
// user or error event is a timeout the rule continues, and its chain is under the limit. `dueSince`
// is that timeout's time. With no ids, every active run is read.
export async function dueSessions(gameIds?: readonly string[]): Promise<DueSession[]> {
  return (await sessionStates(gameIds)).filter((state) => state.due);
}

// Each session of the active runs that has a user or error event: busy while it holds a lease, and
// due by the rule above. One statement reads both, so a continuation claimed between two reads
// never shows a session neither busy nor due.
export async function sessionStates(gameIds?: readonly string[]): Promise<SessionState[]> {
  const { autoContinueTurns } = await currentLimits();
  // The newest turn events decide it: a chain of N continues is the player's instruction and N
  // markers, each followed by a timeout, which is 2N+2 events. A few more are read in case another
  // error was recorded between two of them.
  const { rows } = await db.query<{
    game_id: string;
    session_id: string;
    owner_id: string;
    busy: boolean;
    id: string;
    data: Omit<GameEvent, "id">;
    created_at: Date;
  }>(
    `SELECT s.game_id,s.id AS session_id,g.owner_id,coalesce(s.lease_until>now(),false) AS busy,
       e.id,e.data,e.created_at
     FROM ctf.games g JOIN ctf.agent_sessions s ON s.game_id=g.id
     CROSS JOIN LATERAL (
       SELECT id,data,created_at FROM ctf.events e
       WHERE e.game_id=s.game_id AND e.session_id=s.id AND e.data->>'kind' IN ('user','error')
       ORDER BY e.id DESC LIMIT $2) e
     WHERE g.status='active' AND NOT ${OVER_TIME} AND s.ended_at IS NULL AND s.stop_requested_at IS NULL
       AND ($1::uuid[] IS NULL OR g.id=ANY($1))
     ORDER BY s.game_id,s.id,e.id`,
    [gameIds ? [...gameIds] : null, 2 * autoContinueTurns + EXTRA_TURN_EVENTS],
  );
  const sessions = Map.groupBy(rows, (row) => `${row.game_id}/${row.session_id}`);
  return [...sessions.values()].map((turns) => {
    const events = turns.map(({ id, data }) => ({ ...data, id: Number(id) }));
    const { game_id, session_id, owner_id, busy, created_at } = turns[turns.length - 1];
    const due =
      !busy &&
      shouldAutoContinue(
        { status: "active", events },
        trailingAutoContinues(events),
        autoContinueTurns,
      );
    return {
      gameId: game_id,
      sessionId: session_id,
      ownerId: owner_id,
      dueSince: created_at,
      busy,
      due,
    };
  });
}

// Sends the session's next marker turn unless the run, the lease, a stop or the limit says there is
// nothing to do. Those are quiet: another sender won, or the chain is over.
export async function continueSession(gameId: string, sessionId: string) {
  // Read before the claim, because a claim clears a stop request.
  const turn = (await dueSessions([gameId])).find((due) => due.sessionId === sessionId);
  if (!turn) return;
  const { responseSeconds } = await currentLimits();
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
  const deadline = AbortSignal.timeout(responseSeconds * 1000);
  const watch = watchForContinuation(() => {});
  await runGame(game, AUTO_CONTINUE_TEXT, deadline, watch.send, {
    auto: true,
    deadlineSignal: deadline,
  });
  if (watch.continues()) await wakeContinue(gameId, sessionId);
}
