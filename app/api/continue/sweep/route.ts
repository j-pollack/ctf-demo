import { afterResponse } from "@/lib/auth";
import { hasCronSecret } from "@/lib/cron-auth";
import { db } from "@/lib/db";
import { dueSessions } from "@/lib/server-continue";
import { wakeContinue } from "@/lib/worker-wake";
export const runtime = "nodejs";
export const maxDuration = 60;
// A session due this long has lost its wake, and no attached page has sent another.
const STALE_MS = 10_000;
// A runner that died leaves live text rows behind: they are deleted after this long.
const ROW_LIFETIME = "15 minutes";
// The cron backstop of the continuation chain. It answers at once, and each wake runs its turn in
// a function of its own.
export async function GET(request: Request) {
  if (!hasCronSecret(request)) return new Response("Unauthorized", { status: 401 });
  const stale = (await dueSessions()).filter(
    ({ dueSince }) => Date.now() - dueSince.getTime() > STALE_MS,
  );
  const { rowCount: deleted } = await db.query(
    "DELETE FROM ctf.live_deltas WHERE created_at<now()-$1::interval",
    [ROW_LIFETIME],
  );
  if (stale.length) {
    console.info(JSON.stringify({ event: "continue.sweep", woken: stale.length }));
    afterResponse(
      Promise.all(stale.map(({ gameId, sessionId }) => wakeContinue(gameId, sessionId))),
    );
  }
  return Response.json({ woken: stale.length, deleted });
}
