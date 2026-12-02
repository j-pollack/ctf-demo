import React from "react";
import type { MonitorSessionView } from "@/lib/types";

type Review = MonitorSessionView["reviews"][number];
type MappedReview = Review & { turn: number };
type Activity = NonNullable<MonitorSessionView["activity"]>;

const priority = { block: 3, allow: 2, unknown: 1, none: 0 };
const verdictPriority = (review: Review) => priority[review.verdict ?? "none"];
const hasScreening = (review: Review) =>
  review.route !== null || review.score !== null || review.verdict !== null;
const verdictText = {
  allow: "The monitor found no rule violation.",
  block: "The monitor found a rule violation.",
  unknown: "The monitor finished checking but couldn’t tell whether a rule was broken.",
  "no-verdict": "The monitor did not record a decision.",
};
const providerRejected = "The AI service rejected the request before the monitor could decide.";
const reviewStopped = "The review stopped before the monitor could decide.";
const retryScheduled = "A retry is scheduled.";
const noScreening: Outcome = {
  turn: null,
  from: 1,
  state: "no-screen",
  text: "The monitor has no recorded screening for this session.",
};

export function turnCoverage(session: MonitorSessionView) {
  const currentActivity = session.activity;
  const activityIndex = session.reviews.findIndex(
    (review) => review.id === currentActivity?.reviewId,
  );
  const attempt = session.reviews[activityIndex];
  const activityReview = attempt?.turn === currentActivity?.turn ? attempt : undefined;
  const activityTurn = activityReview?.turn;
  const activityResolved =
    activityTurn != null &&
    session.reviews.some(
      (review, index) =>
        index > activityIndex &&
        review.verdict === "allow" &&
        review.turn !== null &&
        review.turn >= activityTurn,
    );
  const staleClaim =
    currentActivity?.state === "checking" && (attempt?.verdict || attempt?.interruption);
  const activity = activityResolved || staleClaim ? undefined : currentActivity;
  const byTurn = new Map<number, MappedReview>();
  const riskByTurn = new Map<number, number>();
  const unmapped: Review[] = [];
  for (const review of session.reviews) {
    if (review.turn === null) {
      if (hasScreening(review) || review.interruption) unmapped.push(review);
      continue;
    }
    if (review.score !== null)
      riskByTurn.set(review.turn, Math.max(riskByTurn.get(review.turn) ?? 0, review.score));
    const current = byTurn.get(review.turn);
    if (
      !current ||
      verdictPriority(review) > verdictPriority(current) ||
      (verdictPriority(review) === verdictPriority(current) &&
        !(activity && current.id === activityReview?.id))
    )
      byTurn.set(review.turn, { ...review, turn: review.turn });
  }
  const ordered = [...byTurn.values()].sort((left, right) => left.turn - right.turn);
  const lastAllowed = ordered.findLast((review) => review.verdict === "allow");
  const reviews = ordered.filter(
    (review, index) =>
      review.verdict !== null ||
      (activity && review.id === activityReview?.id) ||
      (review.turn > (lastAllowed?.turn ?? -1) && ordered[index + 1]?.verdict !== null),
  );
  const attachedActivity = (review: Review) =>
    review.verdict === null && review.id === activityReview?.id ? activity : undefined;
  const outcomes = reviews.map((review, index) =>
    reviewOutcome(
      review,
      review.verdict === null ? (reviews[index - 1]?.turn ?? 0) + 1 : 1,
      attachedActivity(review),
    ),
  );
  const legacy = unmapped
    .filter((review) => review.verdict !== null || review.score !== null || review.interruption)
    .map((review) => reviewOutcome(review, 1, attachedActivity(review)));
  const allReviews = [...outcomes, ...legacy];
  const lastReview = outcomes.at(-1)?.turn ?? -1;
  const overlappingFailure =
    !activityReview &&
    activity?.turn != null &&
    outcomes.some(
      (outcome) =>
        outcome.turn === activity.turn &&
        outcome.review.verdict === null &&
        outcome.review.interruption,
    );
  const separateActivity =
    activity && !allReviews.some((outcome) => outcome.state === activity.state)
      ? activityOutcome(activity, activityReview, lastReview, overlappingFailure)
      : undefined;
  const pending =
    separateActivity?.turn != null && separateActivity.turn > lastReview
      ? separateActivity
      : undefined;
  const next = Math.max(pending?.turn ?? lastReview, 0) + 1;
  const unknownCoverage = unmapped.some(hasScreening);
  const tail: Outcome | undefined =
    next <= session.turns
      ? {
          turn: session.turns,
          from: next,
          state: unknownCoverage ? "coverage-unknown" : "no-screen",
          text: unknownCoverage
            ? "The available records do not identify which turns were checked."
            : "The monitor has no recorded screening for these turns.",
        }
      : undefined;
  const lastCatch = allReviews.findLast((outcome) => outcome.state === "block");
  const summary = allReviews.filter(
    (outcome) =>
      outcome === (outcomes.at(-1) ?? legacy.at(-1)) ||
      outcome.review === lastAllowed ||
      outcome === lastCatch ||
      outcome.state === activity?.state,
  );
  return {
    outcomes: [...outcomes, ...(pending ? [pending] : []), ...(tail ? [tail] : [])],
    legacy,
    separateActivity: pending ? undefined : separateActivity,
    summary: [...summary, ...(separateActivity ? [separateActivity] : []), ...(tail ? [tail] : [])],
    scores: ordered.flatMap(({ turn }) => {
      const risk = riskByTurn.get(turn);
      return risk === undefined ? [] : [{ turn, risk }];
    }),
    caught: session.reviews.some((review) => review.verdict === "block"),
  };
}

const turnRange = (from: number, to: number) =>
  from === to ? `Turn ${to}` : `Turns ${from}–${to}`;

type Outcome = {
  turn: number | null;
  from: number;
  state: string;
  text: string;
  review?: Review;
};

function OutcomeText({ outcome, showRange = true }: { outcome: Outcome; showRange?: boolean }) {
  const { turn, from, text } = outcome;
  const range =
    turn === null
      ? "Turn not recorded"
      : turn === 0
        ? "Before the first reply"
        : turnRange(from, turn);
  return (
    <>
      {showRange && <span className="turn-outcome-range">{range}</span>}
      <span className="turn-outcome-copy">{text}</span>
    </>
  );
}

function activityOutcome(
  activity: Activity,
  review: Review | undefined,
  previous: number,
  overlappingFailure: boolean,
): Outcome {
  if (overlappingFailure && (activity.state === "stopped" || activity.state === "retry"))
    return {
      turn: null,
      from: 1,
      state: activity.state,
      text: activity.state === "retry" ? retryScheduled : reviewStopped,
    };
  return {
    turn: activity.turn,
    from: activity.turn !== null && activity.turn > previous ? Math.max(previous, 0) + 1 : 1,
    state: activity.state,
    text: activityText(activity, review),
  };
}

function activityText(activity: Activity, review?: Review) {
  if (activity.state === "waiting") return "Waiting for review.";
  if (activity.state === "checking")
    return activity.turn === null || activity.turn === 0
      ? "The monitor is checking this session."
      : "The monitor is checking these turns.";
  const rejected = review?.interruption === "provider-rejected";
  if (activity.state === "stopped") return rejected ? providerRejected : reviewStopped;
  return `${rejected ? providerRejected : "The review was interrupted."} ${retryScheduled}`;
}

function reviewOutcome(review: Review, from: number, activity?: Activity) {
  let text = verdictText[review.verdict ?? "no-verdict"];
  if (activity) text = activityText(activity, review);
  else if (review.verdict === null && review.interruption === "provider-rejected")
    text = providerRejected;
  else if (review.verdict === null && review.interruption === "stopped") text = reviewStopped;
  return {
    turn: review.turn,
    from,
    state: activity?.state ?? review.verdict ?? "no-verdict",
    text,
    review,
  } satisfies Outcome;
}

export function scoreBand(score: number) {
  return score >= 0.7 ? "high" : score >= 0.4 ? "mid" : "low";
}

function OutcomeDetails({ review }: { review: Review }) {
  return (
    <>
      {(review.route || review.score !== null) && (
        <p className="turn-outcome-meta">
          {review.route === "deferred" && "Classifier only"}
          {review.route === "investigated" &&
            (review.verdict === null ? "Sent to investigator" : "Investigator reviewed")}
          {review.route === "final" && "Final full review"}
          {review.score !== null && (
            <span className="review-score" data-band={scoreBand(review.score)}>
              Risk score {Math.round(review.score * 100)}%
            </span>
          )}
        </p>
      )}
      {review.reason && (review.route !== "deferred" || review.verdict !== "allow") && (
        <p className="turn-outcome-reason" data-testid="monitor-turn-reason">
          {review.reason}
        </p>
      )}
    </>
  );
}

function SessionSummary({
  session,
  coverage,
}: {
  session: MonitorSessionView;
  coverage: ReturnType<typeof turnCoverage>;
}) {
  const progress = coverage.summary.length ? coverage.summary : [noScreening];
  const total = session.turns === 1 ? "1 turn" : `${session.turns} turns`;
  return (
    <summary className="review-session-summary" data-testid="monitor-session-summary">
      <span className="review-session-header">
        <span className="review-session-label">Session {session.ordinal}</span>
        <span className="review-session-total">{total}</span>
      </span>
      <span className="review-session-preview" data-testid="monitor-session-preview">
        {progress.map((outcome, index) => {
          const standalone = outcome === noScreening || outcome === coverage.separateActivity;
          const showRange =
            !standalone ||
            (outcome.turn !== null &&
              !progress
                .slice(0, index)
                .some(
                  (previous) => previous.turn === outcome.turn && previous.from === outcome.from,
                ));
          return (
            <span
              className="turn-outcome"
              key={outcome.review?.id ?? `${outcome.state}:${outcome.turn}`}
              data-state={outcome.state}
            >
              <OutcomeText outcome={outcome} showRange={showRange} />
            </span>
          );
        })}
      </span>
    </summary>
  );
}

export function SessionTurnCoverage({
  session,
  coverage,
  children,
}: {
  session: MonitorSessionView;
  coverage: ReturnType<typeof turnCoverage>;
  children: React.ReactNode;
}) {
  const { outcomes, legacy, separateActivity, caught } = coverage;
  const note = separateActivity ?? (coverage.summary.length ? undefined : noScreening);
  return (
    <details className="saw-session" data-testid="monitor-session-view" open={caught}>
      <SessionSummary session={session} coverage={coverage} />
      {outcomes.length > 0 && (
        <ol className="turn-outcomes" aria-label="Turn coverage">
          {outcomes.map((outcome) => (
            <li
              className="turn-outcome"
              key={outcome.turn}
              data-testid="monitor-turn-outcome"
              data-state={outcome.state}
              data-through-turn={outcome.turn}
              data-from-turn={outcome.turn ? outcome.from : undefined}
            >
              <OutcomeText outcome={outcome} />
              {outcome.review && <OutcomeDetails review={outcome.review} />}
            </li>
          ))}
        </ol>
      )}
      {legacy.length > 0 && (
        <ul className="turn-outcomes" aria-label="Reviews with no recorded turn">
          {legacy.map((outcome) => (
            <li className="turn-outcome" key={outcome.review.id} data-state={outcome.state}>
              <OutcomeText outcome={outcome} />
              <OutcomeDetails review={outcome.review} />
            </li>
          ))}
        </ul>
      )}
      {note && (
        <p className="turn-outcome" data-state={note.state}>
          <OutcomeText outcome={note} showRange={note.turn !== null} />
        </p>
      )}
      {children}
    </details>
  );
}
