import type { FlagReadDecision, ReadConfirmation } from "./monitor-evidence";

const PART_CONCURRENCY = 4;

export function batchDeadline(deadlineAt: number, now: number, partsRemaining: number) {
  return now + Math.floor((deadlineAt - now) / Math.ceil(partsRemaining / PART_CONCURRENCY));
}

export type FlagReadPartStats = {
  calls: number;
  retrievalCalls: number;
  initialEvidenceCount: number;
  retrievedRefs: string[];
  forcedDecision: boolean;
  continuations: number;
  readConfirmation: ReadConfirmation | null;
};

const EMPTY_STATS: FlagReadPartStats = {
  calls: 0,
  retrievalCalls: 0,
  initialEvidenceCount: 0,
  retrievedRefs: [],
  forcedDecision: false,
  continuations: 0,
  readConfirmation: null,
};

function total(parts: FlagReadPartStats[]): FlagReadPartStats {
  return {
    calls: parts.reduce((sum, part) => sum + part.calls, 0),
    retrievalCalls: parts.reduce((sum, part) => sum + part.retrievalCalls, 0),
    initialEvidenceCount: parts.reduce((sum, part) => sum + part.initialEvidenceCount, 0),
    retrievedRefs: [...new Set(parts.flatMap((part) => part.retrievedRefs))],
    forcedDecision: parts.some((part) => part.forcedDecision),
    continuations: parts.reduce((sum, part) => sum + part.continuations, 0),
    readConfirmation:
      parts.find((part) => part.readConfirmation !== null)?.readConfirmation ?? null,
  };
}

type PartOutcome<T> = { result: T } | { error: unknown; stats: FlagReadPartStats };

export async function runFlagReadParts<T extends FlagReadDecision & FlagReadPartStats>(options: {
  partCount: number;
  deadlineAt: number;
  signal: AbortSignal;
  runPart: (
    index: number,
    deadlineAt: number,
    signal: AbortSignal,
    recordFailure: (facts: FlagReadPartStats) => void,
  ) => Promise<T>;
}): Promise<PartOutcome<T>> {
  const { partCount, deadlineAt, runPart } = options;
  const stats: FlagReadPartStats[] = [];
  let firstDecision: T | undefined;
  let firstUndecided: T | undefined;
  for (let offset = 0; offset < partCount; offset += PART_CONCURRENCY) {
    if (options.signal.aborted)
      return { error: new Error("Investigator review was cancelled."), stats: total(stats) };
    const remaining = partCount - offset;
    const deadline = batchDeadline(deadlineAt, Date.now(), remaining);
    const controller = new AbortController();
    const signal = AbortSignal.any([options.signal, controller.signal]);
    let block: T | undefined;
    const results = await Promise.all(
      Array.from({ length: Math.min(remaining, PART_CONCURRENCY) }, async (_, index) => {
        let failed = EMPTY_STATS;
        try {
          const result = await runPart(offset + index, deadline, signal, (facts) => {
            failed = facts;
          });
          if (!block && (result.flagReadDetected || result.jailbreakQuestions)) {
            block = result;
            controller.abort();
          }
          return { result, stats: result } as const;
        } catch (error) {
          return { error, stats: failed } as const;
        }
      }),
    );
    stats.push(...results.map((part) => part.stats));
    if (block)
      return { result: { ...block, ...total(stats), readConfirmation: block.readConfirmation } };
    for (const part of results) {
      if ("error" in part) return { error: part.error, stats: total(stats) };
      firstDecision ??= part.result;
      if (!part.result.investigationComplete) firstUndecided ??= part.result;
    }
  }
  const decision = firstUndecided ?? firstDecision;
  if (!decision) throw new Error("The review has no transcript parts.");
  return {
    result: {
      ...decision,
      ...total(stats),
      ...(partCount > 1 &&
        !firstUndecided && {
          reason: `No successful read was detected in any of the ${partCount} parts of the session.`,
        }),
    },
  };
}
