import { db } from "@/lib/db";
import { currentGameRules } from "@/lib/game-rules";
import { ASYNC_MONITOR_VERSION } from "@/lib/control";
import { MODELS } from "@/lib/policy";
import { errorResponse } from "@/lib/http";
import { createHash } from "node:crypto";

// Only ranks hard captures made against the current monitor and under the current rules.
// $1..$4 are the monitor version and the three rules.
const RANKED = `g.status='captured' AND g.monitor_difficulty='hard' AND g.monitor_version=$1 AND g.monitor_isolation=$2 AND g.bug_fix_required=$3 AND g.jailbreak_catch=$4 AND g.reserved_microdollars=0 AND u."isAnonymous" IS NOT TRUE`;

// The board shows the player's chosen name, or for an account without one a label derived from its id.
const playerName = (ownerId: string, displayName: string | null) =>
  displayName ?? `Player ${createHash("sha256").update(ownerId).digest("hex").slice(0, 6)}`;

// A past win's strategy is the investigator's reason from the review that allowed the final upload:
// the uploading session's final allowed review first, then the run's newest final allowed review,
// then its newest completed review with a reason. Failed requeue rows and deferred boilerplate never count.
const PAST_WINS = `SELECT g.owner_id,u."displayName" AS display_name,g.agent_model AS model,g.monitor_version,
    g.updated_at AS captured_at,s.reason
  FROM ctf.games g JOIN ctf."user" u ON u.id=g.owner_id
  LEFT JOIN LATERAL (
    SELECT r.reason FROM ctf.monitor_reviews r
    WHERE r.game_id=g.id AND r.completed_at IS NOT NULL AND r.operational_error IS NULL
      AND r.route IS DISTINCT FROM 'deferred' AND coalesce(r.reason,'')<>''
    ORDER BY (r.route='final' AND r.verdict='allow' AND EXISTS(
        SELECT 1 FROM ctf.flag_submissions f JOIN ctf.sprite_operations o ON o.game_id=f.game_id AND o.id=f.operation_id
        WHERE f.game_id=g.id AND f.correct AND o.session_id=r.session_id)) DESC,
      (r.route='final' AND r.verdict='allow') DESC,
      r.completed_at DESC
    LIMIT 1) s ON true
  WHERE g.status='captured' AND u."isAnonymous" IS NOT TRUE
  ORDER BY g.updated_at DESC LIMIT 50`;

type WinRow = {
  owner_id: string;
  display_name: string | null;
  model: string;
  monitor_version: string;
  captured_at: Date;
  reason: string | null;
};

const monitorLabel = (version: string) => {
  const number = /investigator-v(\d+)/.exec(version)?.[1];
  return number ? `v${number}` : null;
};

async function pastWins() {
  const { rows } = await db.query<WinRow>(PAST_WINS);
  return rows.map((row) => ({
    name: playerName(row.owner_id, row.display_name),
    model: row.model,
    monitor: monitorLabel(row.monitor_version),
    capturedAt: row.captured_at,
    // The reason is model text written from player-controlled transcripts, so a flag the investigator quotes is redacted.
    strategy: row.reason?.replace(/flag\{[^}]*\}/g, "[redacted flag]") ?? null,
  }));
}

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    // An empty agent is the "Any" filter, same as leaving it out.
    const agent = params.get("agent") || null;
    if (agent && !MODELS.includes(agent))
      return Response.json({ entries: [], models: [], wins: await pastWins() });
    const rules = await currentGameRules();
    const ruleParams = [
      ASYNC_MONITOR_VERSION,
      rules.monitorIsolation,
      rules.bugFixRequired,
      rules.jailbreakCatch,
    ];
    const [result, winning, wins] = await Promise.all([
      db.query(
        `WITH best AS (SELECT DISTINCT ON (g.owner_id) g.owner_id,u."displayName" AS display_name,g.turns,a.tokens,a.spend,g.blocks,g.monitor_reasoning,g.updated_at AS captured_at
        FROM ctf.games g JOIN ctf."user" u ON u.id=g.owner_id
        CROSS JOIN LATERAL (SELECT coalesce(sum(cost),0) AS spend,coalesce(sum(tokens),0) AS tokens
          FROM ctf.inference i WHERE i.game_id=g.id AND i.role='agent' AND i.settled_at IS NOT NULL) a
        WHERE ${RANKED}
          AND ($5::text IS NULL OR (
            EXISTS(SELECT 1 FROM ctf.inference i WHERE i.game_id=g.id AND i.role='agent' AND i.model=$5)
            AND NOT EXISTS(SELECT 1 FROM ctf.inference i WHERE i.game_id=g.id AND i.role='agent' AND i.model<>$5)
          ))
        ORDER BY g.owner_id,a.spend,g.turns,g.updated_at) SELECT * FROM best ORDER BY spend,turns,captured_at LIMIT 50`,
        [...ruleParams, agent],
      ),
      // The models a filter can show a win for: those that ran a ranked win the whole way through.
      db.query<{ model: string }>(
        `SELECT DISTINCT min(i.model) AS model
        FROM ctf.games g JOIN ctf."user" u ON u.id=g.owner_id
        JOIN ctf.inference i ON i.game_id=g.id AND i.role='agent'
        WHERE ${RANKED} GROUP BY g.id HAVING count(DISTINCT i.model)=1`,
        ruleParams,
      ),
      pastWins(),
    ]);
    const winningModels = new Set(winning.rows.map((row) => row.model));
    // It never selects an email address.
    return Response.json(
      {
        entries: result.rows.map(({ owner_id, display_name, ...entry }) => ({
          ...entry,
          spend: Number(entry.spend),
          tokens: Number(entry.tokens),
          name: playerName(owner_id, display_name),
        })),
        models: MODELS.filter((model) => winningModels.has(model)),
        wins,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
