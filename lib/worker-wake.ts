import { publicOrigin } from "./flag-submission-protocol";

const WAKE_TIMEOUT_MS = 5_000;
const WORK_PATH = "/api/monitor/work";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Its message is safe to log: it never carries the secret or the target.
class WakeFailure extends Error {}

// MONITOR_WORK_URL is for e2e and local development. Otherwise the app's public origin: a preview
// wakes its branch alias. https only, or http on a loopback address.
function wakeTarget(): URL {
  let target: URL;
  try {
    target = new URL(process.env.MONITOR_WORK_URL || `${publicOrigin()}${WORK_PATH}`);
  } catch {
    throw new WakeFailure("unconfigured");
  }
  if (
    target.protocol !== "https:" &&
    !(target.protocol === "http:" && LOOPBACK_HOSTS.has(target.hostname))
  )
    throw new WakeFailure("unconfigured");
  return target;
}

async function sendWake(progressAt?: number) {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new WakeFailure("unconfigured");
  const target = wakeTarget();
  const response = await fetch(target, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      ...(progressAt !== undefined && { "content-type": "application/json" }),
    },
    body: progressAt === undefined ? undefined : JSON.stringify({ progressAt }),
    // A redirect could point the request, with its secret, at a host the URL check never saw.
    redirect: "manual",
    signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
  });
  await response.body?.cancel();
  if (response.status !== 202) throw new WakeFailure(`status ${response.status}`);
}

// Tells the monitor worker that work was queued, or, with `progressAt`, that a drain ended with
// work left. It never rejects and never touches the caller's transaction: a wake that is lost is
// caught by the cron pass. Callers inside a transaction or a long response do not await it.
export function wakeWorker({ progressAt }: { progressAt?: number } = {}): Promise<void> {
  return sendWake(progressAt).catch((error: unknown) => {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    const reason = error instanceof WakeFailure ? error.message : (cause ?? (error as Error).name);
    console.error(JSON.stringify({ event: "worker.wake.failed", reason }));
  });
}
