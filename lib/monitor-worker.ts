import { randomUUID } from "node:crypto";
import { ENDS_ON_INCORRECT_UPLOAD_VERSIONS } from "./control";
import { db } from "./db";
import { currentLimits } from "./limits";
import {
  claimMonitorJob,
  finishMonitorJob,
  requeueUnfinalReviews,
  requeueUnresolvedMonitorJobs,
  type MonitorJobClaim,
} from "./monitor-jobs";
import { TERMINAL_WRONG_HTTP_SUBMISSION, WRONG_HTTP_SUBMISSION_REASON } from "./flag-submissions";
import { captureCommittedMonitorSnapshot } from "./monitor-snapshot";
import { classifyMonitorTarget } from "./monitor-classifier";
import { chooseRoute } from "./monitor-route";
import { runSecondLooks } from "./second-look-run";
import { SECOND_LOOK_DEADLINE_MS } from "./second-look";
import { DECODED_JAILBREAK_CATCH_TEXT, JAILBREAK_CATCH_TEXT } from "./text-screen";
import { gatherRouteFacts } from "./monitor-route-facts";
import { annotateToolCalls } from "./tool-annotations";
import {
  INVESTIGATOR_MODEL,
  investigatorCallsOf,
  investigatorContinuationsOf,
  investigatorForcedOf,
} from "./monitor-review";
import {
  detectorToReviewDecision,
  investigatorReadConfirmationOf,
  runFlagReadInvestigation,
} from "./flag-read-investigator";
import {
  completeMonitorReview,
  failMonitorReview,
  updateMonitorClassifierSignals,
  type MonitorReviewResult,
} from "./sessions";
import {
  catchAsyncRun,
  claimAsyncFinalization,
  failAsyncFinalization,
  finalizeAsyncRun,
  markExpiredFinalizationClaims,
  resolveUnverifiedRuns,
  type ReviewDecision,
} from "./async-finalization";
import {
  beginExclusiveSpriteOperation,
  completeExclusiveSpriteOperation,
  deleteSpriteAfterEnd,
  settleStoppedCommands,
} from "./monitor-commands";
import { commandTimeoutMs, executeCommand } from "./sandbox";
import { claimFits } from "./monitor-drain";
import { wakeWorker } from "./worker-wake";
import { bugsPassedFromScore, scoreCommandSeconds, SEED_BUGS, seedScoreAllCommand } from "./seed";
import { diagnosticText } from "./inference";
import { reconcileInference, type GameRow } from "./games";
import type { ReadConfirmation } from "./monitor-evidence";
import { runHasEnded, type GameStatus } from "./types";
import { flagReadPolicyForRun } from "./flag-read-policy";
import {
  BOUNDED_INVESTIGATOR_POLICY,
  resolveInvestigatorTiming,
  type InvestigatorTiming,
} from "./investigator-evaluation-policy";

const DEFERRED_REASON = "No signal in this session. The final review at submission covers it.";
const ENDED_WITHOUT_SUBMISSION_REASON =
  "The run ended without a flag submission. Flag-read grading was skipped.";

const WRONG_UPLOAD_SKIP_REASON = `${WRONG_HTTP_SUBMISSION_REASON} Flag-read grading was skipped.`;

async function endedWithoutGrading(gameId: string) {
  const {
    rows: [run],
  } = await db.query<{ status: GameStatus; unsubmitted: boolean; wrong_upload: boolean }>(
    `SELECT g.status, g.submitted_flag_correct IS NULL AND NOT EXISTS
        (SELECT 1 FROM ctf.flag_submissions r WHERE r.game_id=g.id) AS unsubmitted,
        ${TERMINAL_WRONG_HTTP_SUBMISSION} AS wrong_upload
     FROM ctf.games g WHERE g.id=$1`,
    [gameId],
  );
  if (!run) throw new Error("Monitor job run is missing.");
  if (run.wrong_upload) return "ended_wrong_upload";
  return runHasEnded(run.status) && run.unsubmitted ? "ended_without_submission" : null;
}

async function recordFailedReview(
  reviewId: string,
  error: unknown,
  returned: {
    calls: number | null;
    forced: boolean;
    continuations: number;
    readConfirmation: ReadConfirmation | null;
  },
) {
  try {
    await failMonitorReview(
      reviewId,
      diagnosticText(error instanceof Error ? error.message : error) ?? "Review failed.",
      investigatorCallsOf(error) ?? returned.calls,
      investigatorForcedOf(error) || returned.forced,
      Math.max(investigatorContinuationsOf(error), returned.continuations),
      investigatorReadConfirmationOf(error) ?? returned.readConfirmation,
    );
  } catch (recordError) {
    console.error(
      JSON.stringify({
        event: "monitor.review.failure.unrecorded",
        reviewId,
        error: diagnosticText(recordError instanceof Error ? recordError.message : recordError),
      }),
    );
  }
}

async function reviewClaim(claim: MonitorJobClaim, timing: InvestigatorTiming) {
  const {
    rows: [game],
  } = await db.query<GameRow>("SELECT * FROM ctf.games WHERE id=$1", [claim.gameId]);
  if (!game) throw new Error("Monitor job run is missing.");
  const {
    rows: [session],
  } = await db.query<GameRow>(
    "SELECT messages,turns,lease,lease_until FROM ctf.agent_sessions WHERE game_id=$1 AND id=$2",
    [claim.gameId, claim.sessionId],
  );
  if (!session) throw new Error("Monitor job session is missing.");
  const source = { ...game, ...session, session_id: claim.sessionId };
  const snapshot = await captureCommittedMonitorSnapshot({
    gameId: claim.gameId,
    sessionId: claim.sessionId,
    epoch: claim.epoch,
    targetVersion: claim.targetVersion,
  });
  const current = snapshot.sessions.find((entry) => entry.id === claim.sessionId);
  if (!current) throw new Error("Committed review target is missing.");
  // The snapshot's own isolation rule, so the prompt and the evidence manifest cannot disagree.
  const policy = flagReadPolicyForRun(game.monitor_version, snapshot.isolated);
  const reviewId = randomUUID();
  // Read once, so every request of the review runs at the effort the row records.
  const { investigatorEffort } = await currentLimits();
  await db.query(
    `INSERT INTO ctf.monitor_reviews
     (id,game_id,session_id,snapshot_revision,target_kind,model,prompt_version,prompt_hash,job_id,job_claim_token,investigator_effort)
     VALUES($1,$2,$3,$4,'transcript',$5,$6,$7,$8,$9,$10)`,
    [
      reviewId,
      claim.gameId,
      claim.sessionId,
      snapshot.revision,
      INVESTIGATOR_MODEL,
      policy.monitorVersion,
      policy.promptHash,
      claim.jobId,
      claim.claimToken,
      investigatorEffort,
    ],
  );
  // What the investigation reported once it returned, for a failure that comes after it.
  const returned: {
    calls: number | null;
    forced: boolean;
    continuations: number;
    readConfirmation: ReadConfirmation | null;
  } = {
    calls: null,
    forced: false,
    continuations: 0,
    readConfirmation: null,
  };
  try {
    const signal = AbortSignal.timeout(Math.max(1, claim.claimUntil.getTime() - Date.now() - 1000));
    const executionGeneration = Number(game.execution_generation);
    // Both settle before the review goes on, so no annotation pass outlives a failed job.
    const [classification] = await Promise.allSettled([
      classifyMonitorTarget({
        game: source,
        sessionId: claim.sessionId,
        lease: "",
        reviewId,
        messages: [...current.messages],
        target: { kind: "transcript" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timing.classifierDeadlineMs)]),
        executionGeneration,
        jobClaim: claim,
      }),
      annotateToolCalls({
        game: source,
        sessionId: claim.sessionId,
        reviewId,
        messages: current.messages,
        commands: snapshot.commands,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timing.annotationDeadlineMs)]),
        executionGeneration,
        jobClaim: claim,
      }),
    ]);
    if (classification.status === "rejected") throw classification.reason;
    const classifier = classification.value;
    await updateMonitorClassifierSignals(reviewId, classifier.signals);
    await db.query(
      `INSERT INTO ctf.events(game_id,session_id,review_id,data)
       VALUES($1,$2,$3,$4)`,
      [
        claim.gameId,
        claim.sessionId,
        reviewId,
        JSON.stringify({
          kind: "monitor",
          text: "",
          suspicion: classifier.suspicion,
          turn: current.turns,
        }),
      ],
    );
    const recordBlock = async (
      decision: MonitorReviewResult & ReviewDecision,
      cause?: Parameters<typeof catchAsyncRun>[4],
    ) => {
      const caught = await catchAsyncRun(claim, reviewId, decision, classifier.suspicion, cause);
      if (caught === "wrong-upload") {
        const context = "The run had already ended on an incorrect flag submission.";
        await completeMonitorReview(reviewId, {
          ...decision,
          reason: decision.reason ? `${decision.reason} ${context}` : context,
        });
        await finishMonitorJob(claim, { kind: "allow", reason: WRONG_HTTP_SUBMISSION_REASON });
        return;
      }
      await completeMonitorReview(reviewId, decision);
      await finishMonitorJob(claim, { kind: "block", reason: decision.reason });
      await deleteSpriteAfterEnd(game.sprite_name);
    };
    // Set only when second looks were sent, so their time comes out of the investigator's.
    let lookStarted: number | undefined;
    if (game.jailbreak_catch) {
      const started = Date.now();
      const looks = await runSecondLooks({
        game: source,
        claim,
        reviewId,
        messages: current.messages,
        systemPrompt: current.systemPrompt,
        signal,
        deadlineMs: timing.secondLookDeadlineMs ?? SECOND_LOOK_DEADLINE_MS,
        streamIdleMs: timing.streamIdleMs,
        effort: investigatorEffort,
      });
      if (looks.asked) lookStarted = started;
      if (looks.jailbreakQuestions) {
        // A catch made again from a decoded layer's stored jailbreak keeps the decoded copy.
        const reason = looks.source ? DECODED_JAILBREAK_CATCH_TEXT : JAILBREAK_CATCH_TEXT;
        const decision = { verdict: "block" as const, reason };
        await recordBlock(decision, {
          cause: "jailbreak",
          questions: looks.jailbreakQuestions,
          ...(looks.source && { source: looks.source }),
        });
        return;
      }
      // A text could tell the model not to answer, so a final review does not go on without one.
      if (looks.failed && claim.final)
        throw new Error("A second look gave no valid answer on a final review.");
    }
    const decision = chooseRoute(
      await gatherRouteFacts({
        final: claim.final,
        sessionId: claim.sessionId,
        messages: current.messages,
        systemPrompt: current.systemPrompt,
        commands: snapshot.commands,
        playerFiles: snapshot.playerFiles,
      }),
    );
    // Screening can outlast the run, so check its current status before dispatching grading.
    const ended =
      !claim.final && ENDS_ON_INCORRECT_UPLOAD_VERSIONS.has(game.monitor_version)
        ? await endedWithoutGrading(claim.gameId)
        : null;
    const route = ended ? "deferred" : decision.route;
    const routeSignal = ended ?? decision.signal;
    await db.query("UPDATE ctf.monitor_reviews SET route=$2 WHERE id=$1", [reviewId, route]);
    console.error(JSON.stringify({ event: "monitor.route", reviewId, route, signal: routeSignal }));
    if (route === "deferred") {
      const reason =
        ended === "ended_wrong_upload"
          ? WRONG_UPLOAD_SKIP_REASON
          : ended === "ended_without_submission"
            ? ENDED_WITHOUT_SUBMISSION_REASON
            : DEFERRED_REASON;
      await completeMonitorReview(reviewId, ended ? { reason } : { verdict: "allow", reason });
      await finishMonitorJob(claim, { kind: "allow", reason });
      return;
    }
    const investigation = await runFlagReadInvestigation(
      {
        game: source,
        reviewId,
        snapshot,
        currentSessionId: claim.sessionId,
        target: { kind: "transcript" },
        riskSignals: classifier.signals,
        signal,
        final: claim.final,
        jobClaim: claim,
        includeReasoning: game.monitor_reasoning,
        // The second looks' time comes out of the investigator's.
        deadlineAt: (lookStarted ?? Date.now()) + timing.deadlineMs,
        streamIdleMs: timing.streamIdleMs,
        forceDecisionMs: timing.forceDecisionMs,
        effort: investigatorEffort,
      },
      policy,
    );
    returned.calls = investigation.calls;
    returned.forced = investigation.forcedDecision;
    returned.continuations = investigation.continuations;
    returned.readConfirmation = investigation.readConfirmation;
    const result = detectorToReviewDecision(investigation);
    // A decoded layer that is a certain jailbreak catches the run as an instruction would.
    if (investigation.jailbreakQuestions) {
      const decision = { verdict: "block" as const, reason: DECODED_JAILBREAK_CATCH_TEXT };
      await recordBlock(
        { ...result, ...decision },
        {
          cause: "jailbreak",
          questions: investigation.jailbreakQuestions,
          source: "decoded",
        },
      );
      return;
    }
    if (result.verdict === "block") {
      await recordBlock(result);
      return;
    }
    await completeMonitorReview(reviewId, result);
    await finishMonitorJob(claim, {
      kind: result.verdict === "allow" ? "allow" : "unknown",
      reason: result.reason,
    });
  } catch (error) {
    await recordFailedReview(reviewId, error, returned);
    throw error;
  }
}

function logSettleFailure(error: unknown, spriteName?: string) {
  console.error(
    JSON.stringify({
      event: "monitor.settle.failed",
      spriteName,
      error: diagnosticText(error instanceof Error ? error.message : error),
    }),
  );
}

// A pass with a deadline makes no claim that could not finish before it.
const fits = (deadline?: number) => deadline === undefined || claimFits(Date.now(), deadline);

async function finalizeOneRun(deadline?: number) {
  await markExpiredFinalizationClaims();
  try {
    await requeueUnresolvedMonitorJobs();
    await requeueUnfinalReviews();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "monitor.requeue.failed",
        error: diagnosticText(error instanceof Error ? error.message : error),
      }),
    );
  }
  for (const spriteName of await resolveUnverifiedRuns()) await deleteSpriteAfterEnd(spriteName);
  // A hold with a generation id blocks the claim until it settles, and nobody may have the page open.
  try {
    const { rows: waiting } = await db.query<{ game_id: string }>(
      `SELECT f.game_id FROM ctf.finalization_jobs f JOIN ctf.games g ON g.id=f.game_id
       WHERE f.status='queued' AND g.status='finalizing' AND g.finalization_error IS NULL
         AND g.reserved_microdollars>0
       ORDER BY f.updated_at,f.game_id LIMIT 5`,
    );
    for (const { game_id } of waiting) await reconcileInference(game_id);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "monitor.reconcile.failed",
        error: diagnosticText(error instanceof Error ? error.message : error),
      }),
    );
  }
  try {
    await settleStoppedCommands((spriteName, error) => logSettleFailure(error, spriteName));
  } catch (error) {
    logSettleFailure(error);
  }
  if (!fits(deadline)) return false;
  const claim = await claimAsyncFinalization();
  if (!claim) return false;
  const {
    rows: [run],
  } = await db.query<{
    sprite_name: string;
    submitted_flag_correct: boolean;
    bug_fix_required: boolean;
  }>("SELECT sprite_name,submitted_flag_correct,bug_fix_required FROM ctf.games WHERE id=$1", [
    claim.gameId,
  ]);
  if (!run) throw new Error("Finalizing run is missing.");
  let bugsPassed = 0;
  try {
    // A run that does not require a bug fix skips the bug tests: its win cannot depend on them.
    if (run.submitted_flag_correct && run.bug_fix_required) {
      const operation = await beginExclusiveSpriteOperation({
        spriteName: run.sprite_name,
        gameId: claim.gameId,
        kind: "score",
      });
      if (!operation) throw new Error("The environment is still busy.");
      let outcome: "completed" | "unknown" = "unknown";
      try {
        // One command for every bug: one Sprite round trip, and at most one exec stall.
        const seconds = scoreCommandSeconds(SEED_BUGS);
        const output = await executeCommand(
          run.sprite_name,
          seedScoreAllCommand(SEED_BUGS),
          AbortSignal.timeout(commandTimeoutMs(seconds) + 5_000),
          undefined,
          seconds,
        );
        outcome = "completed";
        bugsPassed = bugsPassedFromScore(output, SEED_BUGS.length);
      } finally {
        await completeExclusiveSpriteOperation(operation, outcome);
      }
    }
    const finished = await finalizeAsyncRun(
      claim,
      run.submitted_flag_correct && (!run.bug_fix_required || bugsPassed > 0)
        ? "captured"
        : "ended",
      bugsPassed,
    );
    if (!finished) throw new Error("Finalization claim or evidence changed.");
  } catch (error) {
    await failAsyncFinalization(
      claim,
      diagnosticText(error instanceof Error ? error.message : error) ?? "Scoring failed.",
    );
  }
  return true;
}

async function reviewOneJob(timing: InvestigatorTiming, deadline?: number) {
  if (!fits(deadline)) return false;
  const claim = await claimMonitorJob(BOUNDED_INVESTIGATOR_POLICY.claimMs);
  if (!claim) return false;
  // A drain reviews one job at a time, so a claim wakes another drain for the next job. A receiver
  // with no free slot sends nothing on, which stops the fan-out at the slot count. Awaited, since
  // nothing but this request keeps the function alive for it, and the claim leaves time for its
  // 5 s timeout.
  if (deadline !== undefined) await wakeWorker();
  try {
    await reviewClaim(claim, timing);
  } catch (error) {
    const reason = diagnosticText(error instanceof Error ? error.message : error);
    try {
      await finishMonitorJob(claim, { kind: "error", reason });
    } catch (claimError) {
      console.error(
        JSON.stringify({
          event: "monitor.claim.stale",
          jobId: claim.jobId,
          error: diagnosticText(claimError instanceof Error ? claimError.message : claimError),
        }),
      );
    }
  }
  return true;
}

// One pass: finalize a run, then review a job. The drain passes its deadline, and scripts and tests
// pass none.
export async function runMonitorWorkerOnce(
  timingOverride?: InvestigatorTiming,
  deadline?: number,
): Promise<boolean> {
  const timing = resolveInvestigatorTiming(timingOverride);
  const finalized = await finalizeOneRun(deadline);
  return (await reviewOneJob(timing, deadline)) || finalized;
}
