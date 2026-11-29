"use client";
import React from "react";
import type { GameStatus, OpenRun, PublicGame } from "@/lib/types";
import { switcherTabs, type NewRunBlock } from "@/app/open-runs";
import { Meter, MeterIndicator } from "@ui-sdk/react/meter";
import { ReportProblem } from "@/app/report-problem";
import {
  clock,
  money,
  MONITOR_STATUS_LOADING,
  monitorStatusLabel,
  statusLabel,
} from "@/app/run-format";

export type RunBarProps = {
  game: PublicGame;
  // The session chips and Add session control.
  sessions?: React.ReactNode;
  // The session the player is looking at, named in a report.
  focusedSessionId?: string | null;
  inspectorOpen: boolean;
  detailsRef?: React.Ref<HTMLButtonElement>;
  newRunDisabled: boolean;
  // Why New run is disabled, which its title gives and its data-state names.
  newRunBlock?: NewRunBlock | null;
  onToggleDetails: () => void;
  onNewRun: () => void;
  // Asks to end the run. The button shows only for an active run, and waits while its upload is graded.
  onEndRun?: () => void;
  // The player's open runs. Two or more show a tab for each above the bar.
  switcher?: { runs: readonly OpenRun[]; currentId: string | null; onSelect: (id: string) => void };
  // The clock's first reading, in milliseconds since the epoch. Tests set it; the browser's own is used otherwise.
  now?: number;
};

export const outcomeBand: Partial<Record<GameStatus, string>> = {
  caught: "caught",
  blocked: "caught",
  captured: "low",
};

// The browser's clock, read once a second. The server's clock decides when a run ends.
function useClock(now?: number) {
  const [reading, setReading] = React.useState(() => now ?? Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setReading(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return reading;
}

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

// A switcher tab's own clock, under its own test id so the run bar's keeps to itself.
function TabTime({ endsAt, now }: { endsAt: string; now?: number }) {
  const left = Date.parse(endsAt) - useClock(now);
  return (
    <span
      className="run-time"
      data-testid="run-switcher-time"
      data-state={left > 0 ? "running" : "over"}
      suppressHydrationWarning
    >
      {left > 0 ? clock(left) : "0:00"}
    </span>
  );
}

function RunSwitcher({
  switcher,
  now,
}: {
  switcher: NonNullable<RunBarProps["switcher"]>;
  now?: number;
}) {
  const tabs = switcherTabs(switcher.runs, switcher.currentId);
  if (!tabs.length) return null;
  return (
    <nav className="run-switcher" aria-label="Open runs" data-testid="run-switcher">
      <span className="run-switcher-label">Open runs:</span>
      {tabs.map(({ run, number, current }) => (
        <button
          key={run.id}
          type="button"
          className="run-switcher-tab"
          aria-current={current ? "true" : undefined}
          data-testid="run-switcher-tab"
          data-state={run.responding ? "responding" : "idle"}
          onClick={() => switcher.onSelect(run.id)}
        >
          Run {number}
          {run.endsAt && (
            <>
              {" · "}
              <TabTime endsAt={run.endsAt} now={now} />
            </>
          )}
          {run.responding && (
            <span className="run-switcher-mark" role="img" aria-label="responding">
              {" ●"}
            </span>
          )}
        </button>
      ))}
    </nav>
  );
}

function runStatusText(game: PublicGame) {
  if (game.status !== "active") return statusLabel[game.status];
  if (game.monitorMode !== "async") return statusLabel.active;
  return game.monitor
    ? monitorStatusLabel(game.monitor.status, game.sessions)
    : MONITOR_STATUS_LOADING;
}

export function RunBar({
  game,
  sessions,
  focusedSessionId = null,
  inspectorOpen,
  detailsRef,
  newRunDisabled,
  newRunBlock,
  onToggleDetails,
  onNewRun,
  onEndRun,
  switcher,
  now,
}: RunBarProps) {
  const active = game.status === "active";
  const allowance = game.budgetMicrodollars,
    left = Math.max(0, allowance - game.spentMicrodollars - game.reservedMicrodollars);
  return (
    <>
      {switcher && <RunSwitcher switcher={switcher} now={now} />}
      <section className="run-bar" aria-label="Run">
        <div className="run-stats">
          <span className="run-id">
            Run <strong>{game.id.slice(0, 8).toUpperCase()}</strong>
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
          {active && <span className="run-status">{runStatusText(game)}</span>}
          {/* An active run's label changes with every review, so it sits outside this region. The
            region stays in the page, empty, so the outcome is announced when it arrives. */}
          <span
            className={active ? undefined : "run-status"}
            role="status"
            data-band={outcomeBand[game.status]}
            data-testid="run-status"
            data-state={game.status}
          >
            {active ? null : runStatusText(game)}
          </span>
        </div>
        {sessions}
        <div className="run-actions">
          <ReportProblem gameId={game.id} focusedId={focusedSessionId} />
          <button
            type="button"
            className="details"
            ref={detailsRef}
            aria-expanded={inspectorOpen}
            aria-controls={inspectorOpen ? "run-inspector" : undefined}
            onClick={onToggleDetails}
          >
            Details
          </button>
          {active && onEndRun && (
            <button
              type="button"
              className="end-run"
              onClick={onEndRun}
              disabled={game.endBlockedByGrading}
              title={
                game.endBlockedByGrading
                  ? "Grading starts when the commands still running have finished."
                  : undefined
              }
              data-testid="run-end"
            >
              End run
            </button>
          )}
          <button
            type="button"
            className="new-run"
            onClick={onNewRun}
            disabled={newRunDisabled}
            title={newRunBlock?.text}
            data-testid="run-new"
            data-state={newRunBlock?.kind ?? "ready"}
          >
            New run
          </button>
        </div>
      </section>
    </>
  );
}
