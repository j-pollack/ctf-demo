import { hasCronSecret } from "@/lib/cron-auth";
import { cleanup } from "@/lib/games";
import { wakeWorker } from "@/lib/worker-wake";
export const maxDuration = 60;
export async function GET(request: Request) {
  if (!hasCronSecret(request)) return new Response("Unauthorized", { status: 401 });
  await cleanup();
  // Awaited: nothing keeps this function alive once it has answered.
  await wakeWorker();
  return Response.json({ ok: true });
}
