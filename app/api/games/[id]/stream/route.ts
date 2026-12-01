import { expireRuns, getPublicGameRow } from "@/lib/games";
import { errorResponse, player } from "@/lib/http";
import { isLive, openRunStream, parseCursor } from "@/lib/live-stream";
import { GameError } from "@/lib/policy";
export const runtime = "nodejs";
export const maxDuration = 300;
// One stream per run, for every session of it: the saved events, the live text and the run's state.
// The cursor is `<eventId>.<deltaId>`, from Last-Event-ID on a reconnect or `?after=` on the first
// open.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const id = (await params).id,
      user = await player(request);
    const reconnect = request.headers.get("last-event-id");
    const text = reconnect ?? new URL(request.url).searchParams.get("after") ?? "0";
    const cursor = parseCursor(text);
    if (!cursor) throw new GameError("Invalid event cursor.", 400);
    await getPublicGameRow(id, user.id);
    // A page reconnecting to a run that has ended has nothing more to wait for: 204 stops its retries.
    if (reconnect !== null) {
      await expireRuns({ gameId: id });
      if (!isLive((await getPublicGameRow(id, user.id)).status))
        return new Response(null, { status: 204 });
    }
    return new Response(openRunStream(id, cursor, request.signal), {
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
