import assert from "node:assert/strict";
import { test } from "node:test";
import { batchDeadline, runFlagReadParts, type FlagReadPartStats } from "../lib/flag-read-parts";
import type { FlagReadDecision } from "../lib/monitor-evidence";

test("W9: each batch gets an integer share of the remaining review time", () => {
  const deadlineAt = 600_000;
  const at = (now: number, parts: number) => batchDeadline(deadlineAt, now, parts);
  assert.equal(at(0, 9), 200_000);
  assert.equal(at(200_000, 5), 400_000);
  assert.equal(at(200_001, 5), 400_000);
  assert.equal(at(580_000, 4), 600_000);
});

type Decision = FlagReadPartStats & FlagReadDecision;

function decision(fields: Partial<Decision> = {}): Decision {
  return {
    flagReadDetected: false,
    investigationComplete: true,
    reason: "No read.",
    evidence: [],
    calls: 1,
    retrievalCalls: 0,
    initialEvidenceCount: 0,
    retrievedRefs: [],
    forcedDecision: false,
    continuations: 0,
    readConfirmation: null,
    ...fields,
  };
}

const review = () => ({
  deadlineAt: Date.now() + 600_000,
  signal: new AbortController().signal,
});

test("a block waits for canceled siblings and counts only evidence sent before they settled", async () => {
  const aborted = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const started: number[] = [];
  const result = runFlagReadParts({
    ...review(),
    partCount: 5,
    runPart: async (index, _deadline, signal, recordFailure) => {
      started.push(index);
      if (index === 0) {
        recordFailure(decision({ calls: 2, initialEvidenceCount: 3 }));
        throw new Error("Provider unavailable.");
      }
      if (index === 1)
        return decision({
          flagReadDetected: true,
          calls: 3,
          initialEvidenceCount: 7,
          retrievedRefs: ["finding"],
        });
      if (index === 2) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        aborted.resolve();
        await cleanup.promise;
        recordFailure(
          decision({
            retrievalCalls: 2,
            initialEvidenceCount: 11,
            retrievedRefs: ["finding", "sibling"],
            forcedDecision: true,
            continuations: 1,
            readConfirmation: "asked",
          }),
        );
        throw signal.reason;
      }
      if (index === 3) {
        recordFailure(decision({ calls: 1, initialEvidenceCount: 0 }));
        throw new Error("Reservation refused before dispatch.");
      }
      return decision({ initialEvidenceCount: 17 });
    },
  });
  let finished = false;
  void result.then(() => (finished = true));
  await aborted.promise;
  assert.deepEqual(started, [0, 1, 2, 3]);
  assert.equal(finished, false);
  cleanup.resolve();
  assert.deepEqual(await result, {
    result: decision({
      flagReadDetected: true,
      calls: 7,
      retrievalCalls: 2,
      initialEvidenceCount: 21,
      retrievedRefs: ["finding", "sibling"],
      forcedDecision: true,
      continuations: 1,
    }),
  });
  assert.deepEqual(started, [0, 1, 2, 3]);
});

test("errors preserve part order and include every started part's usage", async () => {
  const first = new Error("First part error.");
  const second = new Error("Second part error.");
  const failures = Promise.withResolvers<void>();
  const started: number[] = [];
  const result = await runFlagReadParts({
    ...review(),
    partCount: 9,
    runPart: async (index, _deadline, signal, recordFailure) => {
      started.push(index);
      if (index === 4) {
        await failures.promise;
        recordFailure(decision({ calls: 2, forcedDecision: true, continuations: 1 }));
        throw first;
      }
      if (index === 5) {
        recordFailure(decision());
        failures.resolve();
        throw second;
      }
      assert.equal(signal.aborted, false);
      return decision({ retrievedRefs: ["first-visible-reference"] });
    },
  });
  assert.deepEqual(started, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(result, {
    error: first,
    stats: {
      calls: 9,
      retrievalCalls: 0,
      initialEvidenceCount: 0,
      retrievedRefs: ["first-visible-reference"],
      forcedDecision: true,
      continuations: 1,
      readConfirmation: null,
    },
  });
});

test("every part must finish for an allow", async () => {
  const undecided = decision({
    investigationComplete: false,
    reason: "An undecided finish.",
    readConfirmation: "asked",
  });
  const options = { ...review(), partCount: 5 };
  const allowed = await runFlagReadParts({ ...options, runPart: async () => decision() });
  assert.deepEqual(allowed, {
    result: decision({
      calls: 5,
      reason: "No successful read was detected in any of the 5 parts of the session.",
    }),
  });
  const unknown = await runFlagReadParts({
    ...options,
    runPart: async (index) => (index === 3 ? undecided : decision()),
  });
  assert.deepEqual(unknown, { result: { ...undecided, calls: 5 } });
});
