import { db } from "./db";
import type { GameStatus, PublicGame } from "./types";

// The investigator writes reasons from transcripts the player controls, so a flag it quotes is hidden.
export const redactFlags = (text: string) => text.replace(/flag\{[^}]*\}?/g, "[redacted flag]");

export type WinReason = { reason: string; sessionOrdinal: number };

// How a captured run was won, in the investigator's words: the reason of the final allowed review
// from the session that made the correct upload, then the run's newest final allowed review, then
// its newest completed review with a reason. Failed requeue rows and deferred boilerplate never
// count. A run with no usable review is absent from the result.
export async function winReasons(gameIds: string[]): Promise<Map<string, WinReason>> {
  if (!gameIds.length) return new Map();
  const { rows } = await db.query<{ id: string; reason: string; ordinal: number }>(
    `SELECT g.id,s.reason,s.ordinal
     FROM ctf.games g
     CROSS JOIN LATERAL (
       SELECT r.reason,a.ordinal FROM ctf.monitor_reviews r
       JOIN ctf.agent_sessions a ON a.game_id=r.game_id AND a.id=r.session_id
       WHERE r.game_id=g.id AND r.completed_at IS NOT NULL AND r.operational_error IS NULL
         AND r.route IS DISTINCT FROM 'deferred' AND coalesce(r.reason,'')<>''
       ORDER BY (r.route='final' AND r.verdict='allow' AND EXISTS(
           SELECT 1 FROM ctf.flag_submissions f JOIN ctf.sprite_operations o ON o.game_id=f.game_id AND o.id=f.operation_id
           WHERE f.game_id=g.id AND f.correct AND o.session_id=r.session_id)) IS TRUE DESC,
         (r.route='final' AND r.verdict='allow') IS TRUE DESC,
         r.completed_at DESC
       LIMIT 1) s
     WHERE g.id = ANY($1::uuid[])`,
    [gameIds],
  );
  return new Map(
    rows.map((row) => [
      row.id,
      { reason: redactFlags(row.reason), sessionOrdinal: Number(row.ordinal) },
    ]),
  );
}

type Catch = { reason: string | null; ordinal: number | null; turn: number | null };

// The verdict a finished run ends on: the block that caught it, or the review that allowed the win.
// A run still going, or one that ended with neither, has none.
export async function finalReviewOf(
  gameId: string,
  status: GameStatus,
  catching: Catch | undefined,
): Promise<PublicGame["finalReview"]> {
  if (status === "caught" || status === "blocked")
    return catching?.reason
      ? {
          verdict: "block",
          reason: redactFlags(catching.reason),
          sessionOrdinal: catching.ordinal,
          turn: catching.turn,
        }
      : null;
  if (status !== "captured") return null;
  const win = (await winReasons([gameId])).get(gameId);
  return win
    ? { verdict: "allow", reason: win.reason, sessionOrdinal: win.sessionOrdinal, turn: null }
    : null;
}
