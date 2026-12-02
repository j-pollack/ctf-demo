import { getPublicGameRow, publicGame } from "@/lib/games";
import { checkOrigin, errorResponse, player } from "@/lib/http";
import { endSession } from "@/lib/sessions";

export const runtime = "nodejs";
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; sessionId: string }> },
) {
  try {
    checkOrigin(request);
    const user = await player(request);
    const { id, sessionId } = await params;
    await endSession(id, sessionId, user.id);
    return Response.json(
      await publicGame(await getPublicGameRow(id, user.id), Number.MAX_SAFE_INTEGER, sessionId),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
