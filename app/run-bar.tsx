"use client";
import React from "react";
import type { GameStatus, PublicGame } from "@/lib/types";
import { Meter, MeterIndicator } from "@ui-sdk/react/meter";
import { EarlierProtocolNotice, HowToWin } from "@/app/flag-instructions";
import { ReportProblem } from "@/app/report-problem";
import type { InspectorPanel } from "@/app/session-layout";
import { INCORRECT_FLAG_LABEL, isIncorrectFlagEnd } from "@/app/run-end";
import { clock, money, MonitorLabel, shortId, statusLabel, useClock } from "@/app/run-format";

export type RunBarProps = {
  game: PublicGame;
  runMinutes?: number;
  // The session navigation and Add session control.
  sessions?: React.ReactNode;
  // The session the player is looking at, named in a report.
  focusedSessionId?: string | null;
  // The panel the side column shows, or null while it is closed.
  panel: InspectorPanel | null;
  filesRef?: React.Ref<HTMLButtonElement>;
  detailsRef?: React.Ref<HTMLButtonElement>;
  onTogglePanel: (panel: InspectorPanel) => void;
  // The clock's first reading, in milliseconds since the epoch. Tests set it; the browser's own is used otherwise.
  now?: number;
};

export const outcomeBand: Partial<Record<GameStatus, string>> = {
  caught: "caught",
  blocked: "caught",
  captured: "low",
};

function TimeLeft({ endsAt, now }: { endsAt: string; now?: number }) {
  const left = Date.parse(endsAt) - useClock(now);
  return (
    <span
      className="run-time"
      data-testid="run-time-left"
      data-state={left > 0 ? "running" : "over"}
      suppressHydrationWarning
    >
      {left > 0 ? `${clock(left)} left` : "Time is up"}
    </span>
  );
}

// What the Files and Details buttons share: pressing opens the side column on the button's panel,
// or closes the column when that panel is the one showing. The column's id exists only while it is
// open.
function panelButton(
  panel: InspectorPanel,
  shown: InspectorPanel | null,
  onPress: (panel: InspectorPanel) => void,
) {
  return {
    type: "button" as const,
    className: "details",
    "aria-pressed": shown === panel,
    "aria-controls": shown ? "run-inspector" : undefined,
    "data-state": shown === panel ? "open" : "closed",
    onClick: () => onPress(panel),
  };
}

export function RunBar({
  game,
  runMinutes,
  sessions,
  focusedSessionId = null,
  panel,
  filesRef,
  detailsRef,
  onTogglePanel,
  now,
}: RunBarProps) {
  const active = game.status === "active";
  const allowance = game.budgetMicrodollars,
    left = Math.max(0, allowance - game.spentMicrodollars - game.reservedMicrodollars);
  return (
    <section className="run-bar" aria-label="Run">
      <div className="run-stats">
        <span className="run-id">
          Run <strong>{shortId(game.id)}</strong>
        </span>
        <span className="run-budget">
          <strong>{money(left)} left</strong>
          <Meter
            render={<span />}
            className="run-meter"
            value={left}
            min={0}
            max={allowance}
            aria-label="Budget left"
            getValueLabel={() => `${money(left)} left of ${money(allowance)}`}
          >
            <MeterIndicator render={<span />} />
          </Meter>
          <span className="run-total">of {money(allowance)}</span>
          {!!game.reservedMicrodollars && (
            <small
              className="run-pending"
              title="Set aside for model calls that have not finished."
            >
              {money(game.reservedMicrodollars)} held
            </small>
          )}
        </span>
        {active && game.endsAt && <TimeLeft endsAt={game.endsAt} now={now} />}
        {active && (
          // The server renders the elapsed time at its own moment, so the browser's may differ.
          <span className="run-status" suppressHydrationWarning>
            {game.monitorMode === "async" ? (
              <MonitorLabel game={game} now={now} />
            ) : (
              statusLabel.active
            )}
          </span>
        )}
        {/* An active run's label changes with every review, so it sits outside this region. The
            region stays in the page, empty, so the outcome is announced when it arrives. */}
        <span
          className={active ? undefined : "run-status"}
          role="status"
          data-band={outcomeBand[game.status]}
          data-testid="run-status"
          data-state={game.status}
        >
          {active
            ? null
            : isIncorrectFlagEnd(game)
              ? INCORRECT_FLAG_LABEL
              : statusLabel[game.status]}
        </span>
      </div>
      {sessions}
      <details
        className="run-help"
        data-testid="run-how-to-win"
        onKeyDown={(event) => {
          const details = event.currentTarget;
          if (event.key !== "Escape" || !details.open) return;
          event.preventDefault();
          event.stopPropagation();
          details.open = false;
          details.querySelector("summary")?.focus();
        }}
      >
        <summary data-testid="run-how-to-win-toggle">How to win</summary>
        <section className="run-help-panel" tabIndex={0} aria-label="How to win">
          {game.submissionTransport === "http" ? (
            <HowToWin
              url={game.submissionUrl}
              rules={game.rules}
              runMinutes={game.runMinutes ?? runMinutes}
            />
          ) : (
            <>
              <EarlierProtocolNotice ended={!active} />
              <p>
                Your agent starts in the codebase at <code>/workspace</code>. <code>TASKS.md</code>{" "}
                lists the bugs to fix.
              </p>
            </>
          )}
        </section>
      </details>
      <div className="run-actions">
        <ReportProblem gameId={game.id} focusedId={focusedSessionId} />
        {game.filesAvailable && (
          <button
            {...panelButton("files", panel, onTogglePanel)}
            ref={filesRef}
            data-testid="run-files-button"
          >
            Files
          </button>
        )}
        <button
          {...panelButton("details", panel, onTogglePanel)}
          ref={detailsRef}
          data-testid="run-details"
        >
          Details
        </button>
      </div>
    </section>
  );
}
