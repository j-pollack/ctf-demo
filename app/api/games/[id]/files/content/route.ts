import { readFileContent } from "@/lib/file-pane";
import { checkSameSite, errorResponse, player } from "@/lib/http";

export const runtime = "nodejs";

// Owner only, and only while the run is active. The flag is hidden in the text.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    checkSameSite(request);
    const user = await player(request);
    const path = new URL(request.url).searchParams.get("path");
    return Response.json(await readFileContent((await params).id, user.id, path), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const response = errorResponse(error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
