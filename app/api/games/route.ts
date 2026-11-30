import { currentLimits } from "@/lib/limits";
import { currentAgentModel } from "@/lib/agent-model";
import { db } from "@/lib/db";
import {
  expireRuns,
  newRunsLeft,
  openRuns,
  parseTicketIds,
  PUBLIC_GAME_COLUMNS,
  publicGame,
  startGame,
  ticketOutcomes,
  type PublicGameRow,
} from "@/lib/games";
import { body, checkOrigin, errorResponse, player } from "@/lib/http";
import { NAME_REQUIRED } from "@/lib/display-name-rule";
import { GameError, publicAgentSettings } from "@/lib/policy";
export const runtime = "nodejs";
export const maxDuration = 60;
export async function GET(request: Request) {
  try {
    const user = await player(request);
    const ticketIds = parseTicketIds(new URL(request.url).searchParams);
    await expireRuns({ ownerId: user.id });
    const result = await db.query<PublicGameRow>(
      `SELECT ${PUBLIC_GAME_COLUMNS} FROM ctf.games WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [user.id],
    );
    return Response.json(
      {
        game: result.rows[0] ? await publicGame(result.rows[0]) : null,
        openRuns: await openRuns(user.id),
        runsLeft: await newRunsLeft(user.id),
        ...(ticketIds && { tickets: await ticketOutcomes(user.id, ticketIds) }),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
export async function POST(request: Request) {
  try {
    checkOrigin(request);
    const user = await player(request);
    // Every capture can reach the leaderboard, so a run needs a name to show there.
    if (!user.displayName) throw new GameError(NAME_REQUIRED, 403);
    const data = await body(request);
    const agent = publicAgentSettings(
      data,
      await currentAgentModel(),
      (await currentLimits()).agentEffort,
    );
    return Response.json(
      await startGame(user.id, agent.agentModel, {
        monitorReasoning: data.monitorReasoning,
        agentEffort: agent.agentEffort,
      }),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
