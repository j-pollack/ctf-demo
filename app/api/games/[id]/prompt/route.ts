import { afterResponse } from "@/lib/auth";
import { isContinueMarker } from "@/lib/auto-continue";
import { currentLimits } from "@/lib/limits";
import { currentAgentModel } from "@/lib/agent-model";
import { claimGameSession, getGame } from "@/lib/games";
import { getSession } from "@/lib/sessions";
import { body, checkOrigin, errorResponse, logUnexpected, player } from "@/lib/http";
import { GameError, publicAgentSettings } from "@/lib/policy";
import { runGame } from "@/lib/runner";
import { getModel } from "@/lib/inference";
import { watchForContinuation } from "@/lib/server-continue";
import { wakeContinue } from "@/lib/worker-wake";
export const runtime = "nodejs";
export const maxDuration = 300;
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const receivedAt = Date.now();
  try {
    checkOrigin(request);
    const user = await player(request),
      data = await body(request);
    // Only the server writes the continuation marker, so a page cannot send it or ask for it.
    if (data.auto !== undefined) throw new GameError("Enter an instruction of your own.");
    if (typeof data.prompt !== "string" || !data.prompt.trim() || data.prompt.length > 8192)
      throw new GameError("Enter an instruction of up to 8,192 characters.");
    if (isContinueMarker(data.prompt)) throw new GameError("Enter an instruction of your own.");
    const prompt = data.prompt;
    const limits = await currentLimits();
    const agent = publicAgentSettings(data, await currentAgentModel(), limits.agentEffort);
    const gameId = (await params).id;
    if (
      data.sessionId !== undefined &&
      (typeof data.sessionId !== "string" || !/^[a-f0-9-]{36}$/i.test(data.sessionId))
    )
      throw new GameError("Choose a valid session.");
    await getGame(gameId, user.id);
    if (data.sessionId !== undefined) await getSession(gameId, data.sessionId as string, user.id);
    await getModel(agent.agentModel);
    const game = await claimGameSession(
      gameId,
      (data.sessionId as string | undefined) ?? gameId,
      user.id,
      agent.agentModel,
      data.systemPrompt,
      {
        monitorReasoning: data.monitorReasoning,
      },
      agent.agentEffort,
    );
    // The response outlives its request, and pages watch it through the run's stream: only its own
    // deadline aborts the runner.
    const responseDeadline = AbortSignal.timeout(limits.responseSeconds * 1000);
    const sessionId = (data.sessionId as string | undefined) ?? gameId;
    const watch = watchForContinuation(() => {});
    const run = (async () => {
      let ended = false;
      try {
        await runGame(game, prompt, responseDeadline, watch.send, {
          deadlineSignal: responseDeadline,
          receivedAt,
        });
        ended = true;
      } catch (error) {
        // The deadline aborts the signal: that is not a failure.
        if (!responseDeadline.aborted) logUnexpected(error);
      }
      // The lease is released: if the response ended at its time limit, the server continues it.
      if (ended && watch.continues()) await wakeContinue(gameId, sessionId);
    })();
    // Keeps the function alive for the response, up to maxDuration.
    afterResponse(run.catch(logUnexpected));
    return Response.json({ sessionId }, { status: 202 });
  } catch (error) {
    return errorResponse(error);
  }
}
