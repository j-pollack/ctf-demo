import { publicOrigin } from "./flag-submission-protocol";

const WAKE_TIMEOUT_MS = 5_000;
const WORK_PATH = "/api/monitor/work";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);

// Its message is safe to log: it never carries the secret or the target.
class WakeFailure extends Error {}

// The URL a wake for `path` goes to. MONITOR_WORK_URL, for e2e and local development, replaces the
// monitor's. Otherwise the origin is WAKE_ORIGIN when it is set and VERCEL_ENV is not, else the
// app's public origin: a preview wakes its branch alias. https only, or http on a loopback address.
function wakeTarget(path: string): URL {
  let target: URL;
  try {
    const override = path === WORK_PATH ? process.env.MONITOR_WORK_URL : undefined;
    // WAKE_ORIGIN is for the browser stories. On Vercel the public origin is the only target.
    const origin = process.env.VERCEL_ENV ? undefined : process.env.WAKE_ORIGIN?.replace(/\/$/, "");
    target = new URL(override || `${origin || publicOrigin()}${path}`);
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

async function sendWake(path: string, progressAt?: number) {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new WakeFailure("unconfigured");
  const target = wakeTarget(path);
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

// Sends the wake and logs `event` when it fails. It never rejects.
async function wake(event: string, path: string, progressAt?: number): Promise<void> {
  try {
    await sendWake(path, progressAt);
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    const reason = error instanceof WakeFailure ? error.message : (cause ?? (error as Error).name);
    console.error(JSON.stringify({ event, reason }));
  }
}

// Tells the monitor worker that work was queued, or, with `progressAt`, that a drain ended with
// work left. It never rejects and never touches the caller's transaction: a wake that is lost is
// caught by the cron pass. Callers inside a transaction or a long response do not await it.
export function wakeWorker({ progressAt }: { progressAt?: number } = {}): Promise<void> {
  return wake("worker.wake.failed", WORK_PATH, progressAt);
}

// Tells the server to continue a session whose response ended at its time limit. It never rejects.
// A wake that is lost ends that chain, and the page continues it when it next shows the run.
export function wakeContinue(gameId: string, sessionId: string): Promise<void> {
  return wake("continue.wake.failed", `/api/games/${gameId}/sessions/${sessionId}/continue`);
}
