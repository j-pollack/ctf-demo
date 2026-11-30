import { afterResponse } from "@/lib/auth";
import { hasCronSecret } from "@/lib/cron-auth";
import { logUnexpected } from "@/lib/http";
import { RUN_ID } from "@/lib/types";
import { continueSession } from "@/lib/server-continue";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; sessionId: string }> },
) {
  if (!hasCronSecret(request)) return new Response("Unauthorized", { status: 401 });
  const { id, sessionId } = await params;
  if (!RUN_ID.test(id) || !RUN_ID.test(sessionId))
    return new Response("Bad request", { status: 400 });
  afterResponse(continueSession(id, sessionId).catch(logUnexpected));
  return new Response(null, { status: 202 });
}
