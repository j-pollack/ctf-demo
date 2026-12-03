import { afterResponse } from "@/lib/auth";
import { listFolder, WITHHELD_TEXT } from "@/lib/file-pane";
import { checkSameSite, errorResponse, player } from "@/lib/http";
import { deleteSpriteAfterEnd } from "@/lib/monitor-commands";

export const runtime = "nodejs";
const NO_STORE = { "Cache-Control": "no-store" };

// Owner only, and only while the run is active: listFolder answers 404 and 409 otherwise. A name
// that holds the flag ends the run, and the listing is withheld.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    checkSameSite(request);
    const user = await player(request);
    const path = new URL(request.url).searchParams.get("path");
    const listing = await listFolder((await params).id, user.id, path);
    if (listing.status === "listed")
      return Response.json(
        { entries: listing.entries, truncated: listing.truncated },
        { headers: NO_STORE },
      );
    if (listing.endedSprite) afterResponse(deleteSpriteAfterEnd(listing.endedSprite));
    return Response.json({ error: WITHHELD_TEXT }, { status: 409, headers: NO_STORE });
  } catch (error) {
    const response = errorResponse(error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
