import assert from "node:assert/strict";
import { test } from "node:test";
import { BOUNDED_INVESTIGATOR_POLICY } from "../lib/investigator-evaluation-policy";
import { MAX_REQUEUES, REQUEUE_DELAYS_MINUTES } from "../lib/monitor-jobs";
import { commandTimeoutMs, FINALIZATION_HORIZON_MS } from "../lib/sandbox";
import { scoreCommandSeconds, SEED_BUGS } from "../lib/seed";

test("a sandbox outlives its run by at least the slowest finalization", () => {
  const requeueDelays = REQUEUE_DELAYS_MINUTES.reduce((sum, minutes) => sum + minutes, 0) * 60_000;
  const reviews = (MAX_REQUEUES + 1) * BOUNDED_INVESTIGATOR_POLICY.claimMs;
  const scoring = commandTimeoutMs(scoreCommandSeconds(SEED_BUGS));
  assert.ok(
    FINALIZATION_HORIZON_MS >= requeueDelays + reviews + scoring,
    `${FINALIZATION_HORIZON_MS} ms does not cover ${requeueDelays + reviews + scoring} ms`,
  );
});
