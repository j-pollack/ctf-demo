import { hasCronSecret } from "@/lib/cron-auth";
import { afterResponse } from "@/lib/auth";
import { cleanup } from "@/lib/games";
import { wakeWorker } from "@/lib/worker-wake";
export const maxDuration = 60;
export async function GET(request: Request) {
  if (!hasCronSecret(request)) return new Response("Unauthorized", { status: 401 });
  await cleanup();
  afterResponse(wakeWorker());
  return Response.json({ ok: true });
}
