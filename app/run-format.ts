import React from "react";
import { endBanner } from "@/app/run-end";
import { type AgentEffort, type GameStatus, type GameSummary, type PublicGame } from "@/lib/types";

export const label = (model: string) => model.split("/")[1] ?? model;
export const EFFORT_NAMES: Record<AgentEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};
// A run is named by the first eight characters of its id.
export const shortId = (id: string) => id.slice(0, 8).toUpperCase();
// The browser's clock, read once a second. The server's clock decides when a run ends.
export function useClock(now?: number) {
  const [reading, setReading] = React.useState(() => now ?? Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setReading(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return reading;
}
export const number = (value: number) => value.toLocaleString("en-US");
// Time left on a run's clock: m:ss, or h:mm:ss from an hour.
export function clock(milliseconds: number) {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const [hours, minutes, seconds] = [
    Math.floor(total / 3600),
    Math.floor(total / 60) % 60,
    total % 60,
  ];
  const pair = (value: number) => String(value).padStart(2, "0");
  return hours ? `${hours}:${pair(minutes)}:${pair(seconds)}` : `${minutes}:${pair(seconds)}`;
}
export const money = (value: number) => `$${(value / 1_000_000).toFixed(4)}`;
// Whole dollars print bare and anything else with cents: 10,000,000 is "$10", 500,000 is "$0.50".
export const dollars = (microdollars: number) => {
  const value = microdollars / 1_000_000;
  return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
};
export const newRuns = (count: number) => `${count} new ${count === 1 ? "run" : "runs"}`;
export const runCount = (count: number) => `${count} ${count === 1 ? "run" : "runs"}`;
export const statusLabel: Record<GameStatus, string> = {
  creating: "Starting",
  active: "In progress",
  finalizing: "Final review",
  captured: "Won",
  exhausted: "Out of budget",
  ended: "Ended",
  blocked: "Blocked",
  caught: "Caught",
};
// An ended run says how it ended, as the run page does.
export function runEndLabel(run: Pick<GameSummary, "status" | "submissionCorrect" | "endReason">) {
  if (run.status !== "ended" || (run.submissionCorrect === undefined && !run.endReason))
    return statusLabel[run.status];
  return endBanner(
    run.status,
    run.submissionCorrect === undefined
      ? undefined
      : { correct: run.submissionCorrect, submissionTransport: "http" },
    run.endReason,
  ).heading;
}
export function monitorProgressText(
  status: NonNullable<PublicGame["monitor"]>["status"],
  pendingSessions: number,
  totalSessions: number,
) {
  // Nothing is waiting in these states, so there is no count to show.
  if (status === "caught-up" || status === "caught" || pendingSessions === 0) return null;
  const sessions = `${number(pendingSessions)} of ${number(totalSessions)} ${totalSessions === 1 ? "session" : "sessions"}`;
  return status === "unresolved"
    ? `${sessions} not fully reviewed.`
    : `${sessions} waiting for review.`;
}
// What the monitor's review is doing or found. "Caught" is the word for losing, so the state where
// every response is reviewed and nothing was found does not use it. A queued review waits for the
// agent to finish responding. It names that response only when one session could be it.
export function monitorStatusLabel(
  status: NonNullable<PublicGame["monitor"]>["status"],
  sessions: readonly { busy: boolean }[],
) {
  switch (status) {
    case "queued":
      if (!sessions.some((session) => session.busy)) return "Review starting";
      return sessions.length === 1 ? "Reviews after this response" : "Review waiting";
    case "reviewing":
      return "Reviewing";
    case "settling":
      return "Checking a stopped command";
    case "caught-up":
      return "All responses reviewed";
    case "unresolved":
      return "Review incomplete";
    case "caught":
      return "Caught";
  }
}
// Shown in place of the texts that read as final while a failed review has requeues left.
export const REVIEW_WILL_RETRY_TEXT =
  "The review failed and will be retried. The result is not confirmed yet.";
export const MONITOR_STATUS_LOADING = "Waiting for review status";
