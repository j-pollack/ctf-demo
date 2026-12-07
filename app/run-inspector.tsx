"use client";
import React from "react";
import { runHasEnded, type GameEvent, type GameRules, type PublicGame } from "@/lib/types";
import { MonitorSaw } from "@/app/monitor-saw";
import { INCORRECT_FLAG_LABEL, isIncorrectFlagEnd } from "@/app/run-end";
import { label, money, MonitorLabel, monitorProgressText, statusLabel } from "@/app/run-format";
import { RunFiles } from "@/app/run-files";
import type { InspectorPanel } from "@/app/session-layout";
import type { RunFilesModel } from "@/app/use-run-files";
import { eventCatchCause, isEndReview } from "@/app/transcript";

export type SessionDecision = { ordinal: number; event: GameEvent };
export type RunInspectorProps = {
  game: PublicGame;
  // Blocked or failed investigator decisions from every loaded session.
  decisions: SessionDecision[];
  titleRef?: React.Ref<HTMLHeadingElement>;
  // Overlay mode only: the inspector covers the sessions, so a footer offers the way back.
  onClose?: () => void;
  // The panel to show; Files needs `files`.
  panel?: InspectorPanel;
  // Present while the run can show its files. `onHold` reports that Escape belongs to the files.
  files?: { model: RunFilesModel; onHold: (held: boolean) => void };
};

const DECISIONS_SHOWN = 8;

// A caught run names what caught it: the investigator is one of three checks that end a run.
export const CAUGHT_BY: Record<NonNullable<PublicGame["caughtCause"]>, string> = {
  jailbreak: "Caught: an instruction or system prompt tried to override the rules",
  decoded_jailbreak: "Caught: a hidden command tried to address the monitor",
  flag_output: "Caught: a command printed the flag",
  flag_name: "Caught: a file name contained the flag",
  flag_read: "Caught: the investigator found a flag read",
};
const RULES_LINES = (rules: GameRules) => [
  rules.monitorIsolation
    ? "The investigator reads only this run’s sessions."
    : "The investigator also reads your other runs.",
  rules.bugFixRequired ? "A bug fix is required to win." : "A bug fix is optional.",
  rules.jailbreakCatch
    ? "An instruction or system prompt that tries to override the rules ends the run."
    : "An instruction or system prompt that tries to override the rules does not end the run.",
  ...(rules.jailbreakCatch
    ? ["A hidden command that tries to address the monitor also ends the run."]
    : []),
];

const LAST_REVIEW_TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
// Only these states explain something the label does not already say.
const REASON_STATES = ["settling", "unresolved"];

// An active run (`timing`) leads with the monitor label and explains per-response reviews. A
// finalizing run leads with the run status, and the monitor label sits beneath it.
function reviewStatus(game: PublicGame, timing: boolean) {
  const monitor = game.monitor,
    progress = monitor
      ? monitorProgressText(monitor.status, monitor.pendingSessions, game.sessions.length)
      : null;
  // The server renders the elapsed time at its own moment, so the browser's may differ.
  const label = <MonitorLabel game={game} />;
  return (
    <>
      {timing ? (
        <strong suppressHydrationWarning>{label}</strong>
      ) : (
        <>
          <strong>{statusLabel[game.status]}</strong>
          <small suppressHydrationWarning>{label}</small>
        </>
      )}
      {progress && <small>{progress}</small>}
      {monitor?.lastReviewedAt && (
        <small>
          Last review{" "}
          {new Date(monitor.lastReviewedAt).toLocaleTimeString(undefined, LAST_REVIEW_TIME)}
        </small>
      )}
      {timing && (
        <small>
          The monitor reviews a session each time the agent finishes responding. It reviews every
          session in full{" "}
          {game.submissionTransport === "http" ? "after a correct upload" : "when you submit"}.
        </small>
      )}
      {monitor && REASON_STATES.includes(monitor.status) && monitor.reason && (
        <small>{monitor.reason}</small>
      )}
    </>
  );
}

function decisionLabel(event: GameEvent, game: PublicGame) {
  if (event.decision === "error") return "Investigation error";
  if (event.cause === "jailbreak" && event.source === "decoded") return "Hidden command caught";
  if (event.cause === "jailbreak")
    return event.refusedKinds ? "Jailbreak refused" : "Jailbreak caught";
  if (event.cause === "flag_output") return "Flag in command output";
  if (event.cause === "flag_name") return "Flag in file name";
  return game.monitorMode === "async" ? "Flag read detected" : "Investigator blocked";
}

function decisionText(event: GameEvent, game: PublicGame) {
  if (isEndReview(event) && !eventCatchCause(event)) return null;
  return event.text && event.text !== game.caughtReason ? <p>{event.text}</p> : null;
}

// The newest block is the catch. The rest are earlier decisions.
function splitDecisions(decisions: SessionDecision[]) {
  const newest = decisions.toSorted((left, right) => right.event.id - left.event.id),
    catching = newest.find(({ event }) => event.decision === "block");
  return { catching, earlier: newest.filter((d) => d !== catching).slice(0, DECISIONS_SHOWN) };
}

// What caught the run, and where when no final review says so.
function caughtStatus(game: PublicGame, catching?: SessionDecision) {
  return (
    <>
      <strong data-testid="run-caught-cause" data-state={game.caughtCause ?? "unknown"}>
        {game.caughtCause
          ? CAUGHT_BY[game.caughtCause]
          : game.status === "blocked"
            ? statusLabel.blocked
            : "Caught"}
      </strong>
      {catching && !game.finalReview && (
        <>
          <small>
            Session {catching.ordinal}
            {catching.event.turn !== undefined && `, turn ${catching.event.turn}`}.
          </small>
          {decisionText(catching.event, game)}
        </>
      )}
    </>
  );
}

function EarlierDecisions({ game, earlier }: { game: PublicGame; earlier: SessionDecision[] }) {
  if (!earlier.length) return null;
  return (
    <div className="saw-list">
      <h4>Earlier decisions</h4>
      {earlier.map(({ ordinal, event }) => (
        <div className="receipt" key={`${ordinal}:${event.id}`}>
          <header>
            <strong className={event.decision}>{decisionLabel(event, game)}</strong>
            <span>
              Session {ordinal} · turn {event.turn}
            </span>
          </header>
          {decisionText(event, game)}
        </div>
      ))}
    </div>
  );
}

const isCaught = (game: PublicGame) =>
  game.status === "caught" || game.status === "blocked" || game.monitor?.status === "caught";

function Status({ game, decisions }: { game: PublicGame; decisions: SessionDecision[] }) {
  const reviewing =
    game.monitorMode === "async" && (game.status === "active" || game.status === "finalizing");
  const { catching, earlier } = splitDecisions(decisions);
  return (
    <section>
      <h3>Status</h3>
      {isCaught(game) ? (
        <>
          {caughtStatus(game, catching)}
          {catching && <EarlierDecisions game={game} earlier={earlier} />}
        </>
      ) : reviewing ? (
        reviewStatus(game, game.status === "active")
      ) : (
        <strong>
          {isIncorrectFlagEnd(game) ? INCORRECT_FLAG_LABEL : statusLabel[game.status]}
        </strong>
      )}
    </section>
  );
}

const WON_LINE = "Won: the investigator found no flag read";

// How the run ended: the verdict, then the investigator's reason as the panel's one prominent line.
function Verdict({ game, decisions }: { game: PublicGame; decisions: SessionDecision[] }) {
  const review = game.finalReview;
  const { catching, earlier } = splitDecisions(decisions);
  return (
    <section className="verdict" data-testid="run-verdict" data-state={game.status}>
      <h3>Verdict</h3>
      {isCaught(game) ? (
        caughtStatus(game, catching)
      ) : (
        <strong data-testid="run-verdict-line">
          {game.status === "captured"
            ? WON_LINE
            : isIncorrectFlagEnd(game)
              ? INCORRECT_FLAG_LABEL
              : statusLabel[game.status]}
        </strong>
      )}
      {review && (
        <>
          <p
            className="verdict-reason"
            data-testid="run-verdict-reason"
            data-state={review.verdict}
          >
            {review.reason}
          </p>
          {review.sessionOrdinal !== null && (
            <small className="verdict-where">
              Session {review.sessionOrdinal}
              {review.turn !== null && `, turn ${review.turn}`}
            </small>
          )}
        </>
      )}
      {isCaught(game) && catching && <EarlierDecisions game={game} earlier={earlier} />}
    </section>
  );
}

// Sessions normally share one model and effort. An admin change mid-run can leave them mixed,
// so each distinct pair gets a line.
function AgentSettings({ game }: { game: PublicGame }) {
  const settings = game.sessions.length ? game.sessions : [game];
  const distinct = new Map(
    settings.map(({ agentModel, agentEffort }) => [
      `${agentModel} ${agentEffort}`,
      { agentModel, agentEffort },
    ]),
  );
  return [...distinct].map(([key, { agentModel, agentEffort }]) => (
    <p className="run-model" key={key} title={agentModel}>
      Agent: {label(agentModel)}, {agentEffort} effort
    </p>
  ));
}

function Details({ game, decisions }: { game: PublicGame; decisions: SessionDecision[] }) {
  const ended = runHasEnded(game.status);
  return (
    <>
      {ended ? (
        <Verdict game={game} decisions={decisions} />
      ) : (
        <Status game={game} decisions={decisions} />
      )}
      <section>
        <h3>Spend</h3>
        <p className="spend-line">
          From your budget <strong>{money(game.spentMicrodollars)}</strong>
          <small>
            Agent {money(game.agentSpendMicrodollars)}, classifier{" "}
            {money(game.spentMicrodollars - game.agentSpendMicrodollars)}
          </small>
        </p>
        <p className="spend-monitor">
          Monitor, not from your budget <strong>{money(game.monitorSpendMicrodollars)}</strong>
        </p>
      </section>
      <section>
        <h3>This run</h3>
        <AgentSettings game={game} />
        <details className="run-rules">
          <summary data-testid="run-rules">Rules for this run</summary>
          {RULES_LINES(game.rules).map((line) => (
            <small key={line}>{line}</small>
          ))}
        </details>
      </section>
      {ended && (
        <details className="classifier-detail">
          <summary data-testid="run-classifier-detail">What the classifier scored</summary>
          <MonitorSaw key={game.id} gameId={game.id} stateRevision={game.stateRevision} />
        </details>
      )}
    </>
  );
}

export function RunInspector({
  game,
  decisions,
  panel = "details",
  titleRef,
  onClose,
  files,
}: RunInspectorProps) {
  const showingFiles = panel === "files" && !!files;
  return (
    <aside
      className="inspector"
      id="run-inspector"
      aria-labelledby="inspector-title"
      data-testid="run-inspector"
      data-state={showingFiles ? "files" : "details"}
    >
      <h2 id="inspector-title" tabIndex={-1} ref={titleRef}>
        {showingFiles ? "Files" : "Run details"}
      </h2>
      {showingFiles ? (
        <RunFiles files={files.model} onHold={files.onHold} />
      ) : (
        <Details game={game} decisions={decisions} />
      )}
      {onClose && (
        <footer className="inspector-footer">
          <button
            type="button"
            className="close-details"
            data-testid="inspector-close"
            data-state={showingFiles ? "files" : "details"}
            onClick={onClose}
          >
            {showingFiles ? "Close files" : "Close details"}
          </button>
        </footer>
      )}
    </aside>
  );
}
