import { afterResponse } from "@/lib/auth";
import { AUTO_CONTINUE_TEXT, isContinueMarker } from "@/lib/auto-continue";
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
    // A page continuing a timed-out response names no text: only the server writes the marker.
    const auto = data.auto === true;
    if (
      !auto &&
      (typeof data.prompt !== "string" || !data.prompt.trim() || data.prompt.length > 8192)
    )
      throw new GameError("Enter an instruction of up to 8,192 characters.");
    if (!auto && isContinueMarker(data.prompt as string))
      throw new GameError("Enter an instruction of your own.");
    const prompt = auto ? AUTO_CONTINUE_TEXT : (data.prompt as string);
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
      auto,
    );
    // The response outlives its request: only its own deadline aborts the runner. A closed stream
    // stops the forwarding of events and nothing else.
    const responseDeadline = AbortSignal.timeout(limits.responseSeconds * 1000);
    const encoder = new TextEncoder();
    let closed = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(started) {
        controller = started;
      },
      cancel() {
        closed = true;
      },
    });
    const watch = watchForContinuation((type, data) => {
      if (closed) return;
      try {
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
      } catch {
        closed = true;
      }
    });
    const send = watch.send;
    const sessionId = (data.sessionId as string | undefined) ?? gameId;
    let ended = false;
    const run = (async () => {
      const heartbeat = setInterval(() => send("heartbeat", null), 15000);
      try {
        await runGame(game, prompt, responseDeadline, send, {
          auto,
          deadlineSignal: responseDeadline,
          receivedAt,
        });
        ended = true;
      } catch (error) {
        // The deadline aborts the signal: that is not a failure.
        if (!responseDeadline.aborted) logUnexpected(error);
        send("error", "This response was interrupted. Reload to recover your run.");
      } finally {
        clearInterval(heartbeat);
        try {
          controller.close();
        } catch {}
      }
      // The lease is released and `done` is sent: if no page continues the session, the server does.
      if (ended && watch.continues()) await wakeContinue(gameId, sessionId);
    })();
    // Keeps the function alive for the response after the stream is closed, up to maxDuration.
    afterResponse(run.catch(logUnexpected));
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
