import { db } from "../lib/db";
import { runMonitorWorkerOnce } from "../lib/monitor-worker";

// One pass of the monitor worker. The work route does the polling in production.
try {
  await runMonitorWorkerOnce();
} catch (error) {
  console.error(
    JSON.stringify({
      event: "monitor.worker.failed",
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  await db.end();
}
