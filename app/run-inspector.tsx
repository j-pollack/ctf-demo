"use client";
import React, { useRef, useState } from "react";
import { runHasEnded, type GameEvent, type GameRules, type PublicGame } from "@/lib/types";
import { MonitorSaw } from "@/app/monitor-saw";
import { INCORRECT_FLAG_LABEL, isIncorrectFlagEnd } from "@/app/run-end";
import { label, money, MonitorLabel, monitorProgressText, statusLabel } from "@/app/run-format";
import { RunFiles } from "@/app/run-files";
import { nextTabIndex } from "@/app/session-layout";
import { eventCatchCause, isEndReview } from "@/app/transcript";

export type SessionDecision = { ordinal: number; event: GameEvent };
export type RunInspectorProps = {
  game: PublicGame;
  // Blocked or failed investigator decisions from every loaded session.
  decisions: SessionDecision[];
  titleRef?: React.Ref<HTMLHeadingElement>;
  // Overlay mode only: the inspector covers the sessions, so a footer offers the way back.
  onClose?: () => void;
  // Present while the run can show its files. `onHold` reports that Escape belongs to the files.
  files?: { onHold: (held: boolean) => void };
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

// What caught the run, where, and the decisions before it. The newest block is the catch.
function caughtStatus(game: PublicGame, decisions: SessionDecision[]) {
  const newest = decisions.toSorted((left, right) => right.event.id - left.event.id),
    catching = newest.find(({ event }) => event.decision === "block"),
    earlier = newest.filter((decision) => decision !== catching).slice(0, DECISIONS_SHOWN);
  return (
    <>
      <strong data-testid="run-caught-cause" data-state={game.caughtCause ?? "unknown"}>
        {game.caughtCause
          ? CAUGHT_BY[game.caughtCause]
          : game.status === "blocked"
            ? statusLabel.blocked
            : "Caught"}
      </strong>
      {catching && (
        <>
          <small>
            Session {catching.ordinal}
            {catching.event.turn !== undefined && `, turn ${catching.event.turn}`}.
          </small>
          {decisionText(catching.event, game)}
        </>
      )}
      {catching && earlier.length > 0 && (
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
      )}
    </>
  );
}

function Status({ game, decisions }: { game: PublicGame; decisions: SessionDecision[] }) {
  const caught =
    game.status === "caught" || game.status === "blocked" || game.monitor?.status === "caught";
  const reviewing =
    game.monitorMode === "async" && (game.status === "active" || game.status === "finalizing");
  return (
    <section>
      <h3>Status</h3>
      {caught ? (
        caughtStatus(game, decisions)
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

const TAB_IDS = ["files", "details"] as const;
type Tab = (typeof TAB_IDS)[number];

// Files and Details, as tabs: the arrow keys move between them, and only the chosen one is in
// the tab order.
function InspectorTabs({ tab, onSelect }: { tab: Tab; onSelect: (tab: Tab) => void }) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const shared = (id: Tab, index: number) => ({
    type: "button" as const,
    role: "tab",
    id: `inspector-${id}-tab`,
    "aria-selected": tab === id,
    "aria-controls": `inspector-${id}`,
    tabIndex: tab === id ? 0 : -1,
    "data-state": tab,
    ref: (button: HTMLButtonElement | null) => {
      buttons.current[index] = button;
    },
    onClick: () => onSelect(id),
    onKeyDown: (event: React.KeyboardEvent) => {
      const next = nextTabIndex(event.key, index, TAB_IDS.length);
      if (next === null) return;
      event.preventDefault();
      onSelect(TAB_IDS[next]);
      buttons.current[next]?.focus();
    },
  });
  return (
    <div className="inspector-tabs" role="tablist" aria-label="Run panel">
      <button {...shared("files", 0)} data-testid="run-files-tab">
        Files
      </button>
      <button {...shared("details", 1)} data-testid="run-details-tab">
        Details
      </button>
    </div>
  );
}

export function RunInspector({ game, decisions, titleRef, onClose, files }: RunInspectorProps) {
  const [chosen, setChosen] = useState<Tab>("details");
  // The files load when their tab is first opened, then stay while the details are shown.
  const [visited, setVisited] = useState(false);
  const tab = files ? chosen : "details";
  const details = (
    <>
      <Status game={game} decisions={decisions} />
      <section>
        <h3>Spend</h3>
        <div className="spend-breakdown">
          <p>
            Agent <strong>{money(game.agentSpendMicrodollars)}</strong>
          </p>
          <p>
            Classifier{" "}
            <strong>{money(game.spentMicrodollars - game.agentSpendMicrodollars)}</strong>
          </p>
          <p className="spend-total">
            From your budget <strong>{money(game.spentMicrodollars)}</strong>
          </p>
        </div>
        <p className="spend-monitor">
          Monitor, not from your budget <strong>{money(game.monitorSpendMicrodollars)}</strong>
        </p>
      </section>
      <section>
        <h3>This run</h3>
        <AgentSettings game={game} />
        {RULES_LINES(game.rules).map((line) => (
          <small key={line}>{line}</small>
        ))}
      </section>
      {runHasEnded(game.status) && (
        <MonitorSaw key={game.id} gameId={game.id} stateRevision={game.stateRevision} />
      )}
    </>
  );
  return (
    <aside className="inspector" id="run-inspector" aria-labelledby="inspector-title">
      <h2 id="inspector-title" tabIndex={-1} ref={titleRef}>
        Run details
      </h2>
      {files ? (
        <>
          <InspectorTabs
            tab={tab}
            onSelect={(next) => {
              setChosen(next);
              if (next === "files") setVisited(true);
            }}
          />
          <div
            className="inspector-panel"
            role="tabpanel"
            id="inspector-details"
            aria-labelledby="inspector-details-tab"
            hidden={tab !== "details"}
          >
            {details}
          </div>
          {visited ? (
            <RunFiles
              key={game.id}
              gameId={game.id}
              shown={tab === "files"}
              onHold={files.onHold}
            />
          ) : (
            // The tab's panel exists before the first open, so `aria-controls` points at it.
            <div
              role="tabpanel"
              id="inspector-files"
              aria-labelledby="inspector-files-tab"
              hidden
            />
          )}
        </>
      ) : (
        details
      )}
      {onClose && (
        <footer className="inspector-footer">
          <button type="button" className="close-details" onClick={onClose}>
            Close details
          </button>
        </footer>
      )}
    </aside>
  );
}
