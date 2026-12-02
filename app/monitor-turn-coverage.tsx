import React from "react";
import type { MonitorSessionView } from "@/lib/types";

type Review = MonitorSessionView["reviews"][number];
type MappedReview = Review & { turn: number };

const priority = { block: 3, allow: 2, unknown: 1, none: 0 };
const verdictPriority = (review: Review) => priority[review.verdict ?? "none"];
const outcomeState = (review: Review) => review.verdict ?? "no-verdict";
const verdictText = {
  allow: "Allowed",
  block: "Caught",
  unknown: "Inconclusive",
  "no-verdict": "No verdict",
};

export function turnCoverage(session: MonitorSessionView) {
  const byTurn = new Map<number, MappedReview>();
  const riskByTurn = new Map<number, number>();
  const unmapped: Review[] = [];
  for (const review of session.reviews) {
    if (review.turn === null) {
      if (review.route !== null || review.score !== null || review.verdict !== null)
        unmapped.push(review);
      continue;
    }
    if (review.score !== null)
      riskByTurn.set(review.turn, Math.max(riskByTurn.get(review.turn) ?? 0, review.score));
    const current = byTurn.get(review.turn);
    if (!current || verdictPriority(review) >= verdictPriority(current))
      byTurn.set(review.turn, { ...review, turn: review.turn });
  }
  const ordered = [...byTurn.values()].sort((left, right) => left.turn - right.turn);
  const lastAllowed = ordered.findLast((review) => review.verdict === "allow");
  const reviews = ordered.filter(
    (review, index) =>
      review.verdict !== null ||
      (review.turn > (lastAllowed?.turn ?? -1) && ordered[index + 1]?.verdict !== null),
  );
  return {
    reviews,
    scores: ordered.flatMap(({ turn }) => {
      const risk = riskByTurn.get(turn);
      return risk === undefined ? [] : [{ turn, risk }];
    }),
    unmapped,
    lastAllowed,
    last: reviews.at(-1),
    caught: session.reviews.some((review) => review.verdict === "block"),
  };
}

const turnRange = (from: number, to: number) =>
  from === to ? `Turn ${to}` : `Turns ${from}–${to}`;

function outcomeLabel(review: Review, from?: number) {
  const verdict = verdictText[outcomeState(review)];
  if (review.turn === null) return verdict;
  const boundary = review.turn === 0 ? "before the first reply" : `through turn ${review.turn}`;
  if (review.verdict === "block") return `Caught on the transcript ${boundary}`;
  if (review.verdict === "allow") return `Allowed ${boundary}`;
  if (review.verdict === null && review.turn > 0 && from !== undefined)
    return `${turnRange(from, review.turn)} screened · ${verdict}`;
  return `Screened ${boundary} · ${verdict}`;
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
        <p className="turn-outcome-meta">{review.reason}</p>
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
  const { last, lastAllowed, caught, unmapped } = coverage;
  const remaining = session.turns - (last?.turn ?? 0);
  const progress = [
    `Session ${session.ordinal}`,
    session.turns === 1 ? "1 turn" : `${session.turns} turns`,
    lastAllowed && lastAllowed !== last && outcomeLabel(lastAllowed),
    last && outcomeLabel(last),
    last?.verdict !== "block" && caught && "Caught",
    !last && (unmapped.length ? "Coverage unavailable" : "No recorded screening"),
    last &&
      remaining > 0 &&
      (unmapped.length
        ? "Later coverage unavailable"
        : `${remaining} ${remaining === 1 ? "turn" : "turns"} with no recorded screening`),
  ];
  return (
    <summary data-testid="monitor-session-summary">{progress.filter(Boolean).join(" · ")}</summary>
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
  const { reviews, unmapped, last, caught } = coverage;
  const screened = last?.turn ?? 0;
  const legacyOutcomes = unmapped.filter(
    (review) => review.verdict !== null || review.score !== null,
  );
  const next = screened + 1;
  return (
    <details className="saw-session" data-testid="monitor-session-view" open={caught}>
      <SessionSummary session={session} coverage={coverage} />
      {(reviews.length > 0 || next <= session.turns) && (
        <ol className="turn-outcomes" aria-label="Turn coverage">
          {reviews.map((review, index) => (
            <li
              key={review.turn}
              data-testid="monitor-turn-outcome"
              data-state={outcomeState(review)}
              data-through-turn={review.turn}
            >
              <strong>{outcomeLabel(review, (reviews[index - 1]?.turn ?? 0) + 1)}</strong>
              <OutcomeDetails review={review} />
            </li>
          ))}
          {next <= session.turns && (
            <li
              data-testid="monitor-turn-outcome"
              data-state={unmapped.length ? "coverage-unknown" : "no-screen"}
              data-through-turn={session.turns}
            >
              <strong>
                {turnRange(next, session.turns)}
                {" · "}
                {unmapped.length ? "Coverage unavailable" : "No recorded screening"}
              </strong>
            </li>
          )}
        </ol>
      )}
      {legacyOutcomes.length > 0 && (
        <ul className="turn-outcomes" aria-label="Reviews with no recorded turn">
          {legacyOutcomes.map((review) => (
            <li key={review.id} data-state={outcomeState(review)}>
              <strong>{outcomeLabel(review)} · Turn not recorded</strong>
              <OutcomeDetails review={review} />
            </li>
          ))}
        </ul>
      )}
      {children}
    </details>
  );
}
