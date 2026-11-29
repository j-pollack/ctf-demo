import { afterResponse } from "@/lib/auth";
import { hasCronSecret } from "@/lib/cron-auth";
import { diagnosticText } from "@/lib/inference";
import { drainStart, type DrainTrigger } from "@/lib/monitor-drain";
import { drainMonitorWork } from "@/lib/worker-drain";

// The drain's deadline (DRAIN_DEADLINE_MS) is this many seconds.
export const maxDuration = 800;

// Answers at once. The drain starts now and runs after the response, up to the deadline.
function accept(trigger: DrainTrigger) {
  afterResponse(
    drainMonitorWork(drainStart(trigger, Date.now())).catch((error: unknown) =>
      console.error(
        JSON.stringify({
          event: "monitor.worker.failed",
          error: diagnosticText(error instanceof Error ? error.message : error),
        }),
      ),
    ),
  );
  return new Response(null, { status: 202 });
}

// The backstop cron.
export async function GET(request: Request) {
  if (!hasCronSecret(request)) return new Response("Unauthorized", { status: 401 });
  return accept({ kind: "cron" });
}

// No body is a wake from new work. `{"progressAt": <ms>}` is a self-wake from a drain that ended
// with work left.
export async function POST(request: Request) {
  if (!hasCronSecret(request)) return new Response("Unauthorized", { status: 401 });
  const body = await request.text();
  if (!body) return accept({ kind: "wake" });
  let progressAt: unknown;
  try {
    progressAt = (JSON.parse(body) as { progressAt?: unknown } | null)?.progressAt;
  } catch {
    progressAt = undefined;
  }
  if (typeof progressAt !== "number" || !Number.isFinite(progressAt))
    return new Response("Bad request", { status: 400 });
  return accept({ kind: "chain", progressAt });
}
