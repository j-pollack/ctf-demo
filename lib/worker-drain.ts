import { setTimeout as sleepFor } from "node:timers/promises";
import { diagnosticText } from "./inference";
import { runDrain, type DrainStart } from "./monitor-drain";
import { hasPendingWork } from "./monitor-jobs";
import { runMonitorWorkerOnce } from "./monitor-worker";
import type { InvestigatorTiming } from "./investigator-evaluation-policy";
import { acquireSlot, releaseSlot } from "./worker-slots";
import { wakeWorker } from "./worker-wake";

export function logWorkerFailure(error: unknown) {
  console.error(
    JSON.stringify({
      event: "monitor.worker.failed",
      error: diagnosticText(error instanceof Error ? error.message : error),
    }),
  );
}

// One drain of the monitor's work on the real database, slots and wake. `timing` is for tests.
export function drainMonitorWork(start: DrainStart, timing?: InvestigatorTiming) {
  return runDrain(
    {
      acquire: acquireSlot,
      release: releaseSlot,
      pass: (deadline) => runMonitorWorkerOnce(timing, deadline),
      hasPending: hasPendingWork,
      wake: (progressAt) => wakeWorker({ progressAt }),
      failed: logWorkerFailure,
      now: () => Date.now(),
      sleep: (ms) => sleepFor(ms),
    },
    start,
  );
}
