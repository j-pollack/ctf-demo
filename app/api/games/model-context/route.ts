import { errorResponse, player } from "@/lib/http";
import { modelContextWindows } from "@/lib/inference";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    await player(request);
    return Response.json(
      { windows: await modelContextWindows() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
